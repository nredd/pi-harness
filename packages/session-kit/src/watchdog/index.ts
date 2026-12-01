/** Session-local watchdog for an explicitly invoked root orchestrator. */
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isChildSession, registerChildIdentity, registerParentTool } from "../child.ts";
import { type Clock, realClock, type TimerHandle } from "../clock.ts";
import { coordination, planModeActive, watchQuota, watchStops } from "../shared.ts";
import {
	acknowledge,
	decide,
	eventId,
	humanInput,
	materialEvent,
	RECONCILIATIONS,
	type Reconciliation,
	reconcile,
	recordDecision,
	startAssignment,
	stop,
	suspend,
	type WatchdogState,
} from "./state.ts";

const TOOL = "orchestrator_checkpoint";
const WAKE_MS = 4_000;

export function register(pi: ExtensionAPI, clock: Clock = realClock): void {
	registerChildIdentity(pi);
	let state: WatchdogState | undefined;
	let timer: TimerHandle | undefined;
	let context: ExtensionContext | undefined;
	let detach: (() => void)[] = [];
	let pendingInvocation: string | undefined;
	let inputSeq = 0;
	const clear = (): void => {
		timer?.cancel();
		timer = undefined;
	};
	/** Cancel wakes and hold the assignment until the owner explicitly resumes. */
	const suspendWakes = (): void => {
		clear();
		if (state) state = suspend(state);
	};
	const disarm = (): void => {
		clear();
		state = undefined;
		pendingInvocation = undefined;
		for (const off of detach) off();
		detach = [];
	};
	const eligible = (ctx: ExtensionContext): boolean =>
		!isChildSession(pi) && !planModeActive(ctx) && coordination(pi).quotaParked.size === 0;
	const prompt = (): string =>
		`Orchestrator watchdog: reconcile the current assignment and queue, respecting authority, capacity and dependencies. Call ${TOOL} status then reconcile with its assignment and epoch. Do not infer readiness.`;
	const stall = (ctx: ExtensionContext, current: WatchdogState): void => {
		state = recordDecision(current, "stall");
		ctx.ui.notify(
			"orchestrator watchdog stalled: reconciliation was not completed; /orchestrator-watchdog resume or stop",
			"warning",
		);
	};
	const wake = (): void => {
		if (timer || !state || state.status !== "active" || state.stalled) return;
		timer = clock.setTimeout(() => {
			timer = undefined;
			const ctx = context;
			if (!state || !ctx || !eligible(ctx) || !ctx.isIdle() || ctx.hasPendingMessages()) return;
			const decision = decide(state);
			if (decision !== "nudge") return;
			state = recordDecision(state, decision);
			pi.sendMessage(
				{ customType: "session-kit:orchestrator-watchdog", content: prompt(), display: false },
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		}, WAKE_MS);
	};
	const noteMaterialEvent = (id: string): void => {
		if (!state) return;
		const next = materialEvent(state, id);
		if (next !== state) {
			state = next;
			wake();
		}
	};
	const attach = (): void => {
		for (const kind of ["subagents:completed", "subagents:failed"]) {
			detach.push(
				pi.events.on(kind, (raw) => {
					const data = raw as { id?: unknown; settleSeq?: unknown; wakesParent?: unknown } | null;
					if (typeof data?.id !== "string" || data.wakesParent !== true || typeof data.settleSeq !== "number") return;
					noteMaterialEvent(eventId.agent(data.id, data.settleSeq));
				}),
			);
		}
		// A parked quota only defers wakes (see `eligible`); re-arm once the park may have cleared.
		detach.push(pi.events.on("subagents:scheduled", () => wake()));
		detach.push(
			pi.events.on("session-kit:monitor:stopped", (raw) => {
				const data = raw as { id?: unknown; sessionId?: unknown } | null;
				if (typeof data?.id !== "string" || data.sessionId !== context?.sessionManager.getSessionId()) return;
				noteMaterialEvent(eventId.monitorStop(data.id));
			}),
		);
	};
	pi.on("session_start", (_event, ctx) => {
		disarm();
		context = ctx;
		if (!isChildSession(pi)) attach();
	});
	pi.on("session_tree", (_event, ctx) => {
		disarm();
		context = ctx;
		if (!isChildSession(pi)) attach();
	});
	pi.on("session_shutdown", () => {
		disarm();
		context = undefined;
	});
	pi.on("input", (input, ctx) => {
		if (isChildSession(pi) || input.source === "extension") return;
		context = ctx;
		clear();
		if (state) state = humanInput(state, eventId.input(++inputSeq));
		pendingInvocation =
			(ctx.mode === "tui" || ctx.mode === "rpc") &&
			/^\/orchestrator(?:\s|$)/.test(input.text) &&
			pi.getCommands().some((command) => command.name === "orchestrator" && command.source === "prompt")
				? input.text
				: undefined;
	});
	pi.on("agent_start", () => clear());
	const confirmInvocation = (text: string): void => {
		if (!pendingInvocation || text === pendingInvocation || text.startsWith("/orchestrator")) return;
		pendingInvocation = undefined;
		state = startAssignment(randomUUID());
	};
	pi.on("before_agent_start", (event, ctx) => {
		context = ctx;
		if (event.messageType === "user") confirmInvocation(event.prompt);
	});
	pi.on("message_start", ({ message }) => {
		if (message.role !== "user") return;
		const text =
			typeof message.content === "string"
				? message.content
				: message.content
						.filter((block) => block.type === "text")
						.map((block) => block.text)
						.join("\n");
		confirmInvocation(text);
	});
	pi.on("agent_before_settle", (settle, ctx) => {
		context = ctx;
		if (
			!state ||
			!eligible(ctx) ||
			settle.continue ||
			settle.outcome !== "completed" ||
			settle.context.pendingMessages.length ||
			ctx.hasPendingMessages()
		)
			return;
		const decision = decide(state);
		if (decision === "stall") {
			stall(ctx, state);
			return;
		}
		if (decision !== "nudge") return;
		state = recordDecision(state, decision);
		return {
			entries: [
				...settle.entries,
				{ type: "custom_message", customType: "session-kit:orchestrator-watchdog", content: prompt(), display: false },
			],
			continue: true,
		};
	});
	pi.on("message_end", ({ message }) => {
		const msg = message as {
			customType?: string;
			details?: { id?: unknown; firstLine?: unknown; lastLine?: unknown; status?: unknown };
		};
		if (msg.customType === "session-kit:monitor" && msg.details && typeof msg.details.id === "string") {
			if (msg.details.status === "running")
				noteMaterialEvent(eventId.monitorMatch(msg.details.id, msg.details.firstLine, msg.details.lastLine));
			else noteMaterialEvent(eventId.monitorStop(msg.details.id));
		}
	});
	// Quota parking only cancels the pending wake: `eligible` blocks nudges while parked and the
	// assignment stays active, so it recovers without an explicit resume.
	watchQuota(pi, clear);
	watchStops(pi, suspendWakes);
	registerParentTool(pi, {
		name: TOOL,
		label: "Orchestrator Checkpoint",
		description:
			"Get the active orchestrator assignment and epoch, or record the root's reconciliation of that exact epoch.",
		parameters: Type.Union([
			Type.Object({ action: Type.Literal("status") }),
			Type.Object({
				action: Type.Literal("reconcile"),
				assignment: Type.String(),
				epoch: Type.Integer({ minimum: 0 }),
				result: Type.Unsafe<Reconciliation>({ type: "string", enum: [...RECONCILIATIONS] }),
			}),
		]),
		async execute(_id, params) {
			if (!state || state.status === "stopped") throw new Error("No active orchestrator assignment");
			if (params.action === "reconcile") {
				const next = reconcile(state, params);
				if (next === state) throw new Error("Stale checkpoint or suspended assignment; request explicit resume");
				state = next;
				if (state.status === "stopped") clear();
			}
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify({
							assignment: state.assignment,
							epoch: state.epoch,
							status: state.status,
							receipt: state.receipt,
						}),
					},
				],
				details: { assignment: state.assignment, epoch: state.epoch, status: state.status },
			};
		},
	});
	pi.registerCommand("orchestrator-watchdog", {
		description: "Inspect, resume or stop the active orchestrator watchdog",
		handler: async (args, ctx) => {
			if (isChildSession(pi)) return;
			context = ctx;
			if (!state) return ctx.ui.notify("no orchestrator assignment", "info");
			if (args.trim() === "stop") {
				state = stop(state);
				clear();
				return ctx.ui.notify("orchestrator watchdog stopped", "info");
			}
			if (args.trim() === "resume") {
				if (!eligible(ctx) || state.status === "stopped") return ctx.ui.notify("cannot resume watchdog", "error");
				state = acknowledge(state);
				wake();
				return ctx.ui.notify("orchestrator watchdog resumed", "info");
			}
			ctx.ui.notify(
				`orchestrator watchdog: ${state.status}, epoch ${state.epoch}${state.stalled ? ", stalled" : ""}`,
				"info",
			);
		},
	});
}
