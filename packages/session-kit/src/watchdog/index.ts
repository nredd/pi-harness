/** Session-local watchdog for an explicitly invoked root orchestrator. */
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isChildSession, registerChildIdentity, registerParentTool } from "../child.ts";
import { type Clock, realClock, type TimerHandle } from "../clock.ts";
import { report } from "../report.ts";
import { coordination, planModeActive, watchQuota, watchStops } from "../shared.ts";
import { SubagentTracker } from "../subagent-tracker.ts";
import {
	decide,
	defer,
	eventId,
	humanInput,
	materialEvent,
	pill,
	RECONCILIATIONS,
	type Reconciliation,
	reconcile,
	recordDecision,
	resume,
	shouldBeArmed,
	startAssignment,
	stop,
	suspend,
	unblock,
	type WatchdogState,
} from "./state.ts";

const TOOL = "orchestrator_checkpoint";
const STATUS_KEY = "session-kit-orchestrator";
/** How long an idle root with unreconciled events waits before it is woken. */
export const WAKE_MS = 4_000;
/** A wake that finds the root blocked (Plan mode has no exit signal) re-checks at this cadence. */
const BLOCKED_RECHECK_MS = 30_000;

export function register(pi: ExtensionAPI, clock: Clock = realClock): void {
	registerChildIdentity(pi);
	const shared = coordination(pi);
	let state: WatchdogState | undefined;
	const getWatchdog = () => state;
	shared.getWatchdog = getWatchdog;
	let timer: TimerHandle | undefined;
	let context: ExtensionContext | undefined;
	let detach: (() => void)[] = [];
	/** Agents this session saw start, and which of their completion notices are still due; it outlives an assignment. */
	const agents = new SubagentTracker();
	/** Whether the last wake already waited one re-check for an undelivered completion notice. */
	let noticeWaited = false;
	/**
	 * A finished background agent's notice starts the parent turn that reads its result, and that turn's
	 * own yield carries the nudge: a wake ahead of it would be a second turn for the same completion.
	 * So a wake waits one blocked re-check for the notice. One still undelivered then is not coming
	 * (its result was read some other way), and the wake proceeds.
	 */
	const holdForNotice = (): boolean => {
		noticeWaited = agents.awaitingNotice() > 0 && !noticeWaited;
		if (!noticeWaited) agents.announced();
		return noticeWaited;
	};
	let pendingInvocation: string | undefined;
	let inputSeq = 0;
	/** Whether the pending timer was created at the slow blocked cadence. */
	let timerSlow = false;
	/** Whether a quota park was in effect at the last schedule event. */
	let wasParked = false;
	const eligible = (ctx: ExtensionContext): boolean =>
		!isChildSession(pi) && !planModeActive(ctx) && coordination(pi).quotaParked.size === 0;
	/** Why `resume` cannot arm `current` now and what to do instead, or `undefined` when it can. */
	const resumeRefusal = (ctx: ExtensionContext, current: WatchdogState): string | undefined => {
		// Terminal either way; only a `complete` receipt stops an assignment without the command.
		if (current.status === "stopped")
			return `the assignment ${current.receipt?.result === "complete" ? "is complete" : "was stopped"}. Start a new /orchestrator to re-arm it`;
		if (planModeActive(ctx)) return "Plan mode is active. Leave Plan mode, then resume";
		if (coordination(pi).quotaParked.size > 0) return "quota is parked. It wakes without a resume when the park lifts";
		return undefined;
	};
	/** The ready-to-send `reconcile` arguments for the current assignment and epoch, without `result`. */
	const reconcileArguments = ({ assignment, epoch }: WatchdogState) => ({
		action: "reconcile" as const,
		assignment,
		epoch,
	});
	// The tool schema can be deferred, so the wake text carries the exact `reconcile` arguments. It names
	// the assignment and epoch it was raised for, so no `status` call is needed first; an epoch that has
	// moved since is answered as stale.
	const prompt = (current: WatchdogState): string =>
		`Orchestrator watchdog: reconcile the current assignment and queue, respecting authority, capacity and dependencies. Call ${TOOL} with ${JSON.stringify(reconcileArguments(current))} plus "result": ${RECONCILIATIONS.map((r) => `"${r}"`).join("|")}. Keep "epoch" an integer and send no other fields; every nudge requires a fresh reconcile, even at the same epoch. Use "actionable" only if you can act now, "owner_wait" or "external_wait" if blocked, or "complete" if done. Do not infer readiness.`;
	const stall = (ctx: ExtensionContext, current: WatchdogState): void => {
		state = recordDecision(current, "stall");
		const reason =
			state.stall === "cap"
				? "actionable retry limit reached with no material change"
				: "reconciliation was not completed";
		ctx.ui.notify(`orchestrator watchdog stalled: ${reason}; /orchestrator-watchdog resume or stop`, "warning");
	};
	/** The one nudge sequence: a stall is surfaced, a nudge is recorded and returned as the message to send. */
	const evaluate = (ctx: ExtensionContext, current: WatchdogState) => {
		const decision = decide(current);
		if (decision === "stall") stall(ctx, current);
		if (decision !== "nudge") return undefined;
		state = recordDecision(current, decision);
		return { customType: "session-kit:orchestrator-watchdog", content: prompt(current), display: false };
	};
	/** The status text last handed to Pi: `setStatus` always repaints, so only a change is sent. */
	let published: string | undefined;
	/** Only the TUI shows the pill. Children never hold an assignment, so theirs is always absent. */
	const publish = (): void => {
		if (context?.mode !== "tui") return;
		const { theme } = context.ui;
		const shown = pill(state);
		const text = shown && theme.inverse(theme.bold(theme.fg(shown.color, ` ${shown.label} `)));
		if (text === published) return;
		published = text;
		context.ui.setStatus(STATUS_KEY, text);
	};
	/**
	 * The only place the wake timer is created or cancelled (it otherwise only expires): after every
	 * event it is made to match `shouldBeArmed`, so nothing can drop a pending wake without re-evaluating.
	 */
	const reschedule = (): void => {
		publish();
		const current = state;
		if (!context || !current || !shouldBeArmed(current)) {
			timer?.cancel();
			timer = undefined;
			return;
		}
		// An unblocking event restarts a slow re-check at the prompt cadence.
		if (timer && timerSlow && !current.deferrals) {
			timer.cancel();
			timer = undefined;
		}
		if (timer) return;
		timerSlow = current.deferrals > 0;
		timer = clock.setTimeout(
			() => {
				timer = undefined;
				const ctx = context;
				if (state && ctx && eligible(ctx) && !holdForNotice()) {
					state = unblock(state);
					// A running turn evaluates at its own yield; a wake never interrupts it.
					const nudge = ctx.isIdle() && !ctx.hasPendingMessages() ? evaluate(ctx, state) : undefined;
					if (nudge) pi.sendMessage(nudge, { triggerTurn: true, deliverAs: "followUp" });
				} else state = state && defer(state);
				reschedule();
			},
			timerSlow ? BLOCKED_RECHECK_MS : WAKE_MS,
		);
	};
	/** Run an event handler, then re-evaluate the scheduler whatever path it took. */
	const scheduled =
		<Args extends unknown[], Result>(handler: (...args: Args) => Result) =>
		(...args: Args): Result => {
			try {
				return handler(...args);
			} finally {
				reschedule();
			}
		};
	const disarm = (): void => {
		state = undefined;
		wasParked = false;
		pendingInvocation = undefined;
		for (const off of detach) off();
		detach = [];
		reschedule();
	};
	const noteMaterialEvent = (id: string): void => {
		if (!state) return;
		const next = materialEvent(state, id);
		if (next !== state) {
			state = next;
			reschedule();
		}
	};
	const attach = (): void => {
		for (const kind of ["subagents:completed", "subagents:failed"]) {
			detach.push(
				pi.events.on(kind, (raw) => {
					const data = raw as { id?: unknown; settleSeq?: unknown; wakesParent?: unknown } | null;
					if (typeof data?.id !== "string" || data.wakesParent !== true || typeof data.settleSeq !== "number") return;
					// Each completion restarts the wait for its notice.
					noticeWaited = false;
					noteMaterialEvent(eventId.agent(data.id, data.settleSeq));
				}),
			);
		}
		// A quota park only defers wakes. The shared quota watcher updates the parked set after this
		// listener runs, so observe it a microtask later; only a real unpark grants a fresh budget.
		detach.push(
			pi.events.on("subagents:scheduled", () => {
				queueMicrotask(
					scheduled(() => {
						const parked = coordination(pi).quotaParked.size > 0;
						if (wasParked && !parked && state) state = unblock(state);
						wasParked = parked;
					}),
				);
			}),
		);
		detach.push(
			pi.events.on("session-kit:monitor:stopped", (raw) => {
				const data = raw as { id?: unknown; sessionId?: unknown } | null;
				if (typeof data?.id !== "string" || data.sessionId !== context?.sessionManager.getSessionId()) return;
				noteMaterialEvent(eventId.monitorStop(data.id));
			}),
		);
	};
	const rearm = scheduled((_event: unknown, ctx: ExtensionContext): void => {
		disarm();
		context = ctx;
		shared.getWatchdog = getWatchdog;
		if (!isChildSession(pi)) attach();
	});
	pi.on("session_start", (event, ctx) => {
		if (!isChildSession(pi)) agents.attach(pi);
		rearm(event, ctx);
	});
	pi.on("session_tree", rearm);
	pi.on("session_shutdown", (event, ctx) => {
		// A reload keeps the agents and drops the assignment: say so, once, or the wave looks still driven.
		const running = agents.runningCount();
		if (event.reason === "reload" && state && state.status !== "stopped" && running > 0)
			ctx.ui.notify(
				`orchestrator watchdog disarmed by reload; agents still running: ${running}. Start a new /orchestrator to re-arm it`,
				"warning",
			);
		agents.dispose();
		shared.getWatchdog = undefined;
		// While the context is still set, so this clears the pill and forgets what was published.
		disarm();
		context = undefined;
	});
	const hasOrchestratorEntry = (): boolean =>
		pi
			.getCommands()
			.some(
				(command) =>
					(command.name === "orchestrator" && command.source === "prompt") ||
					(command.name === "skill:orchestrator" && command.source === "skill"),
			);
	pi.on(
		"input",
		scheduled((input, ctx) => {
			if (isChildSession(pi) || input.source === "extension") return;
			context = ctx;
			if (state) state = humanInput(state, eventId.input(++inputSeq));
			const isPromptCmd = /^\/orchestrator(?:\s|$)/.test(input.text);
			const isSkillCmd = /^\/skill:orchestrator(?:\s|$)/.test(input.text);
			pendingInvocation =
				(ctx.mode === "tui" || ctx.mode === "rpc") && (isPromptCmd || isSkillCmd) && hasOrchestratorEntry()
					? input.text
					: undefined;
			if (
				isPromptCmd &&
				pi.getCommands().some((command) => command.name === "skill:orchestrator" && command.source === "skill")
			) {
				const args = input.text.slice("/orchestrator".length).trimStart();
				return {
					action: "transform" as const,
					text: args ? `/skill:orchestrator ${args}` : "/skill:orchestrator",
				};
			}
			return undefined;
		}),
	);
	const confirmInvocation = (text: string): void => {
		if (
			!pendingInvocation ||
			text === pendingInvocation ||
			text.startsWith("/orchestrator") ||
			text.startsWith("/skill:orchestrator")
		)
			return;
		pendingInvocation = undefined;
		state = startAssignment(randomUUID());
	};
	pi.on(
		"before_agent_start",
		scheduled((event, ctx) => {
			context = ctx;
			if (event.messageType === "user") confirmInvocation(event.prompt);
		}),
	);
	pi.on(
		"message_start",
		scheduled(({ message }) => {
			if (message.role !== "user") return;
			const text =
				typeof message.content === "string"
					? message.content
					: message.content
							.filter((block) => block.type === "text")
							.map((block) => block.text)
							.join("\n");
			confirmInvocation(text);
		}),
	);
	pi.on(
		"agent_before_settle",
		scheduled((settle, ctx) => {
			context = ctx;
			if (
				!state ||
				!eligible(ctx) ||
				settle.continue ||
				settle.outcome !== "completed" ||
				settle.context.pendingMessages.length ||
				ctx.hasPendingMessages() ||
				// The notice's own turn carries the nudge; the wake timer covers a notice that never comes.
				agents.awaitingNotice() > 0
			)
				return;
			const nudge = evaluate(ctx, state);
			if (!nudge) return;
			return {
				entries: [...settle.entries, { type: "custom_message", ...nudge }],
				continue: true,
			};
		}),
	);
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
	// Quota parking keeps the assignment active: wakes defer (see `reschedule`) and recover on unpark.
	watchQuota(pi, reschedule);
	watchStops(
		pi,
		scheduled(() => {
			if (state) state = suspend(state);
		}),
	);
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
			// Why nothing was recorded, when only the epoch moved since the nudge or `status` named it.
			let stale: string | undefined;
			if (params.action === "reconcile") {
				const next = reconcile(state, params);
				if (next !== state) {
					state = next;
					reschedule();
				} else if (state.status === "suspended") {
					throw new Error("Suspended assignment; request explicit resume");
				} else if (params.assignment !== state.assignment || params.epoch > state.epoch) {
					// Epochs only rise, so one above the current epoch never existed: wrong input, not a race.
					throw new Error(
						"Stale checkpoint; re-read status and reconcile the current assignment and epoch in the same turn",
					);
				} else {
					// A material event between the nudge or `status` and `reconcile` is routine, not a failed call: the
					// root retries with the arguments returned here, and an unrecorded receipt is nudged again.
					stale = `Stale checkpoint: epoch ${params.epoch} is no longer current, so nothing was recorded. Send the returned reconcile object with result added.`;
				}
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
							...(stale && { stale: true, note: stale }),
							// Ready-to-send follow-up arguments: the caller only adds one `result` from `results`.
							...((stale || params.action === "status") && {
								reconcile: reconcileArguments(state),
								results: RECONCILIATIONS,
							}),
						}),
					},
				],
				details: {
					assignment: state.assignment,
					epoch: state.epoch,
					status: state.status,
					...(stale && { stale: true }),
				},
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
				reschedule();
				return ctx.ui.notify("orchestrator watchdog stopped", "info");
			}
			if (args.trim() === "resume") {
				const refusal = resumeRefusal(ctx, state);
				if (refusal) return ctx.ui.notify(`cannot resume watchdog: ${refusal}`, "error");
				state = unblock(resume(state));
				reschedule();
				return ctx.ui.notify("orchestrator watchdog resumed", "info");
			}
			report(
				pi,
				ctx,
				"Orchestrator watchdog",
				`orchestrator watchdog: ${state.status}, epoch ${state.epoch}${state.stall ? ", stalled" : ""}`,
			);
		},
	});
}
