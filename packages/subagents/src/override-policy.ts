/** One root UI decision per explicit dispatch. Never persist the capability or forward it to a child. */

import { createHash } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { AgentRoster } from "./agent-roster.ts";
import { type Clock, realClock, type TimerHandle } from "./clock.ts";
import { type ModelSelection, type ModelSource, modelInputs, selectionInputs, selectModel } from "./model-selection.ts";
import { THINKING_LEVELS } from "./model-tiers.ts";
import type { AgentRecord } from "./types.ts";

/** Original input, not the effective configuration or evidence of authorization. */
export interface OverrideRequest {
	model?: string;
	thinking?: string;
}

/** Identity only. A copy, including a deserialized copy, has no entry in the issuing policy. */
export type OverrideClaim = Readonly<{ request: Readonly<OverrideRequest> }>;

function route(selection: ModelSelection): string {
	const model = selection.model;
	return JSON.stringify([
		selection.source,
		selection.requested,
		selection.tierBinding ?? selection.inheritedBinding ?? (model && [model.provider, model.id]),
	]);
}

/** Explicit inputs only: blank values are unset; even thinking "off" is a request. */
export function overrideFields(params: OverrideRequest) {
	return (["model", "thinking"] as const).filter((field) => params[field]?.trim());
}

type ResumeRecord = Pick<
	AgentRecord,
	"id" | "handle" | "rosterRootId" | "type" | "overrideRequest" | "modelSelection" | "session"
>;

function routeUnchanged(selection: ModelSelection, { route: expected, live, liveThinking }: Dispatch): boolean {
	const inputs = selectionInputs(selection);
	if (!inputs) return false;
	// A live conversation runs on its existing session, not today's configured default.
	if (live) {
		const model = live.session?.model;
		return (
			live.modelSelection === selection &&
			route(selection) === expected &&
			model?.provider === selection.model?.provider &&
			model?.id === selection.model?.id &&
			live.session?.thinkingLevel === liveThinking
		);
	}
	const fresh = selectModel(inputs);
	return typeof fresh !== "string" && route(fresh) === expected && route(selection) === expected;
}

interface Assignment {
	type: string;
	prompt: string;
	selection: ModelSelection;
}

// Even syntactically valid model IDs, agent names and caller IDs can be bearer tokens.
function fingerprint(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function auditThinking(value?: string): string | undefined {
	return value === undefined ? undefined : (THINKING_LEVELS.find((level) => level === value) ?? "[redacted]");
}

const outcomes = new Set([
	"selection failed",
	"approved once",
	"started",
	"missing, changed or spent confirmation",
	"no trusted root UI",
	"caller belongs to a different root session",
	"cancelled",
	"cancelled while waiting",
	"denied, cancelled or timed out",
	"missing, spent or stale confirmation",
	"scheduled job changed during quota admission",
	"unverified selection",
	"unverified effort",
	"changed dispatch",
	"stale queued dispatch",
	"saved route unavailable",
	"damaged saved request",
	"no safe parent fallback",
	"recurring schedule requires configured routing",
	"a recurring schedule cannot carry a one-off override",
	"no approval for this scheduled call",
	"no configured model to replace its override",
	"scheduled approval spent, changed or lost on restart; recreate older jobs with saved model or thinking values",
	"this synchronous spawn can't ask for the owner's approval; spawn over `subagents:rpc:spawn` instead",
]);

interface DecisionTarget {
	session?: string;
	caller: string;
	type: string;
	selection?: ModelSelection;
	source?: ModelSource;
}

interface Dispatch extends Assignment {
	scheduledFor?: string;
	root: ExtensionContext;
	session: string;
	caller: string;
	route: string;
	live?: ResumeRecord;
	/** The live session's effort, as disclosed to the owner. */
	liveThinking?: string;
	signal?: AbortSignal;
}

// Pi's selector doesn't scroll its title. Reserve space for its borders, controls and choices.
async function askOwner(root: ExtensionContext, title: string, signal: AbortSignal) {
	if (root.mode !== "tui") return root.ui.select(title, ["Deny", "Approve once"], { signal });
	const { columns = 80, rows: height = 24 } = process.stdout;
	if (columns < 32 || height < 16) return undefined;
	const lines = wrapTextWithAnsi(title, columns - 4);
	const rows = height - 14;
	// Fill from the end so the route and requested fields stay together.
	const pages = Math.ceil(lines.length / rows);
	let page = 1;
	while (!signal.aborted) {
		const end = lines.length - (pages - page) * rows;
		const body = lines.slice(Math.max(0, end - rows), end).join("\n");
		const choices = ["Deny", page === pages ? "Approve once" : "Next page"];
		if (page > 1) choices.push("Previous page");
		const heading = pages === 1 ? title : `Agent override (${page}/${pages})\n${body}`;
		const answer = await root.ui.select(heading, choices, { signal });
		if (process.stdout.columns < columns || process.stdout.rows < height) return undefined;
		if (answer === "Next page" && page < pages) page++;
		else if (answer === "Previous page" && page > 1) page--;
		else return page === pages ? answer : undefined;
	}
	return undefined;
}

/** One instance per manager. Only the activation binds the UI, never an RPC or child context. */
export class OverridePolicy {
	private root?: ExtensionContext;
	private readonly pending = new Set<AbortController>();
	private dialogs = Promise.resolve();
	private readonly clock: Clock;
	private claims = new WeakMap<OverrideClaim, Dispatch>();
	private readonly roster?: AgentRoster;

	readonly enabled: boolean;
	constructor(enabled = false, clock = realClock, roster?: AgentRoster) {
		this.roster = roster;
		this.clock = clock;
		this.enabled = enabled;
	}

	/** A session change invalidates outstanding prompts and delayed claims. */
	bind(ctx?: ExtensionContext): void {
		for (const controller of this.pending) controller.abort();
		this.claims = new WeakMap();
		this.root = ctx;
	}

	/** Record what the session reports after tier admission and effort normalization. */
	started(
		record: Pick<AgentRecord, "overrideRequest" | "parentAgentId" | "type" | "modelSelection" | "rosterRootId">,
		model: ModelSelection["model"],
		thinking: string,
		rpcCaller?: string,
	): void {
		if (record.overrideRequest)
			this.record(
				record.overrideRequest,
				"started",
				{
					caller: record.parentAgentId ?? rpcCaller ?? "root",
					type: record.type,
					selection: record.modelSelection,
					session: record.rosterRootId,
				},
				model,
				thinking,
			);
	}

	private record(
		request: OverrideRequest,
		outcome: string,
		{
			caller,
			type,
			selection,
			source = selection?.source,
			session = this.root?.sessionManager?.getSessionId?.(),
		}: DecisionTarget,
		selected = selection?.model,
		thinking?: string,
		reason?: string,
	) {
		if (!this.roster) return;
		const identity = ["root", "registry", "schedule", "unknown"].includes(caller)
			? caller
			: `${caller.startsWith("rpc/") ? "rpc" : "agent"}/${fingerprint(caller)}`;
		const run = this.roster.runOf(caller);
		this.roster.overrideDecision(session, identity, run ? fingerprint(run) : identity, {
			target: fingerprint(type),
			source:
				source && ["param", "agentModels:type", "agentModels:*", "definition", "parent"].includes(source)
					? source
					: undefined,
			model: request.model === undefined ? undefined : fingerprint(request.model),
			thinking: auditThinking(request.thinking),
			effective: selected
				? fingerprint(`${selected.provider}/${selected.id}`)
				: outcome === "selection failed"
					? "unknown"
					: "session default",
			effectiveThinking: auditThinking(thinking),
			outcome: outcomes.has(outcome) ? outcome : "[redacted]",
			reason,
		});
	}

	/** Record a failed launch selection without retaining its untrusted diagnostic. */
	selectionFailed(
		request: OverrideRequest,
		target: Pick<DecisionTarget, "caller" | "type"> & { definitionModel?: string },
		error: string,
	): void {
		if (!overrideFields(request).length) return;
		const reason = error.startsWith("Model not in scope:")
			? "model not in scope"
			: error.startsWith("Model not found:")
				? "model not found"
				: error.startsWith("Model tier @")
					? "tier unavailable"
					: error === "registry unavailable"
						? "registry unavailable"
						: "selection error";
		const source = modelInputs(target.type, target.definitionModel, request.model)[0]!.source;
		this.record(request, "selection failed", { ...target, source }, undefined, undefined, reason);
	}

	/** Record fixed refusal reasons only, never an assignment, arbitrary exception or credential. */
	refuse(request: OverrideRequest, reason: string, target: DecisionTarget): Error {
		this.record(request, reason, target);
		const fields = overrideFields(request).join(" and ") || "model or thinking";
		return new Error(
			`Agent ${fields} override refused: ${reason}. Request fresh owner confirmation or start a new agent without model or thinking if normal routing is allowed. Otherwise keep the slot PENDING.`,
		);
	}

	/** Persisted jobs are no longer owned by the initiating tool call's abort signal. */
	defer(claim: OverrideClaim, prompt: string, request: OverrideRequest, scheduledFor?: string): OverrideClaim {
		const dispatch = this.claims.get(claim);
		if (
			!dispatch ||
			dispatch.prompt !== prompt ||
			dispatch.scheduledFor !== scheduledFor ||
			request.model !== claim.request.model ||
			request.thinking !== claim.request.thinking
		)
			throw this.refuse(request, "missing, changed or spent confirmation", { caller: "schedule", type: "unknown" });
		this.validate(claim, dispatch);
		this.claims.delete(claim);
		delete dispatch.signal;
		const held = Object.freeze({ request: claim.request });
		this.claims.set(held, dispatch);
		return held;
	}

	/** Request confirmation after selection but before any admission or scheduling side effects. */
	async approve(
		{
			caller,
			type,
			prompt,
			selection,
			conversation,
			callerRoot,
			scheduledFor,
		}: Assignment & {
			scheduledFor?: string;
			caller: string;
			callerRoot?: string;
			conversation?: Pick<AgentRecord, "id" | "handle">;
		},
		params: OverrideRequest,
		signal?: AbortSignal,
		action: "launch" | "resume" | "reopen" = "launch",
		live?: ResumeRecord,
	): Promise<OverrideClaim | undefined> {
		const fields = overrideFields(params);
		if (!this.enabled || !fields.length) return undefined;
		const request = Object.freeze({
			model: fields.includes("model") ? params.model : undefined,
			thinking: fields.includes("thinking") ? params.thinking : undefined,
		});
		const root = this.root;
		const session = root?.sessionManager?.getSessionId?.();
		const deny = (reason: string) => this.refuse(request, reason, { caller, type, selection, session });
		if (!root?.hasUI) throw deny("no trusted root UI");
		if (callerRoot !== undefined && callerRoot !== session) throw deny("caller belongs to a different root session");
		if (signal?.aborted) throw deny("cancelled");
		const dispatch = {
			root,
			session: root.sessionManager.getSessionId(),
			caller,
			type,
			prompt,
			selection,
			route: route(selection),
			live,
			scheduledFor,
			liveThinking: live?.session?.thinkingLevel,
			signal,
		};
		const controller = new AbortController();
		this.pending.add(controller);
		const cancel = () => controller.abort();
		let timer: TimerHandle | undefined;
		signal?.addEventListener("abort", cancel, { once: true });
		const aborted = new Promise<undefined>((resolve) =>
			controller.signal.addEventListener("abort", () => resolve(undefined), { once: true }),
		);
		// Serialize dialogs, not launches. A cancelled waiter must not let its
		// successor overtake a dialog still on screen.
		const ahead = this.dialogs;
		let release!: () => void;
		const done = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.dialogs = ahead.then(() => done);
		try {
			await Promise.race([ahead, aborted]);
			if (controller.signal.aborted) throw deny("cancelled while waiting");
			timer = this.clock.setTimeout(cancel, 60_000);
			const selected = selection.model;
			// Keep the decision fields beside the choices even when the assignment fills the viewport.
			const title = `Agent override (one ${action})\n${JSON.stringify({
				assignment: prompt,
				route:
					selection.tierBinding ??
					selection.inheritedBinding ??
					(selected && `${selected.provider}/${selected.id}`) ??
					"session default",
				caller,
				target: type,
				scheduledFor,
				// Two conversations of one type and route differ only by these.
				conversation: conversation && { handle: conversation.handle, id: conversation.id },
				...(action === "reopen"
					? { previousOverride: request, reopen: "configured route, not the previous override" }
					: { model: request.model ?? null, thinking: request.thinking ?? null }),
				effectiveThinking: dispatch.liveThinking,
			})}`;
			const answer = await Promise.race([
				aborted,
				Promise.resolve()
					.then(() => askOwner(root, title, controller.signal))
					.catch(() => undefined),
			]);
			if (answer !== "Approve once" || controller.signal.aborted) throw deny("denied, cancelled or timed out");
			const claim = Object.freeze({ request });
			this.claims.set(claim, dispatch);
			this.validate(claim, { type, prompt, selection });
			const target = { caller, type, selection, session: dispatch.session };
			// A live resume opens no session, so `started` never reports its effort.
			this.record(request, "approved once", target, undefined, dispatch.liveThinking);
			return claim;
		} finally {
			timer?.cancel();
			signal?.removeEventListener("abort", cancel);
			this.pending.delete(controller);
			release();
		}
	}

	/** Validate again before a deferred admission. A tier covers its binding, not a particular member. */
	validate(claim: OverrideClaim, { type, prompt, selection }: Assignment): Dispatch {
		const dispatch = this.claims.get(claim);
		if (
			!dispatch ||
			dispatch.root !== this.root ||
			dispatch.session !== dispatch.root.sessionManager.getSessionId() ||
			dispatch.signal?.aborted ||
			dispatch.type !== type ||
			dispatch.prompt !== prompt ||
			!routeUnchanged(selection, dispatch)
		) {
			throw this.refuse(claim.request, "missing, spent or stale confirmation", {
				caller: dispatch?.caller ?? "unknown",
				session: dispatch?.session ?? "",
				type,
				selection,
			});
		}
		return dispatch;
	}

	/** Spend before contacting the router. Only a still-matching result can continue this run. */
	async admit<T>(claim: OverrideClaim, assignment: Assignment, probe: (recheck: () => void) => Promise<T>) {
		const dispatch = this.validate(claim, assignment);
		const claims = this.claims;
		claims.delete(claim);
		const next = Object.freeze({ request: claim.request });
		// A rebind replaces the map, even if it binds the same root and session again.
		claims.set(next, { ...dispatch, selection: assignment.selection });
		// The successor stays private until every probe has completed.
		const recheck = () => this.validate(next, assignment);
		const result = await probe(recheck);
		recheck();
		return { result, next };
	}

	/** Verify explicit inputs and preserve the configured fallback before the manager queues a run. */
	prepareSpawn(claim: OverrideClaim | undefined, assignment: Assignment & { thinking?: string; parent?: string }) {
		const { selection, type, parent, thinking } = assignment;
		const inputs = selectionInputs(selection);
		if (this.enabled) {
			if (!inputs || inputs.agentType !== type || (!claim && selection.source === "param")) {
				throw this.refuse({ model: selection.requested ?? "unknown" }, "unverified selection", {
					caller: parent ?? "root",
					type,
					selection,
				});
			}
			if (claim?.request.thinking === undefined && thinking != null && thinking !== inputs.definitionThinking) {
				throw this.refuse({ thinking }, "unverified effort", {
					caller: parent ?? "root",
					type,
					selection,
				});
			}
		}
		const recheck = claim && this.consume(claim, assignment);
		const baseline = claim?.request.model ? selectModel({ ...inputs!, paramModel: undefined }) : undefined;
		return { baseline, recheck };
	}

	/** Consume synchronously before queueing. Keep only a recheck for this exact run. */
	consume(
		claim: OverrideClaim,
		{ type, prompt, selection, thinking, parent }: Assignment & { thinking?: string; parent?: string },
	): () => void {
		const dispatch = this.validate(claim, { type, prompt, selection });
		// `bind` replaces the map, even when it keeps the root and session.
		const claims = this.claims;
		claims.delete(claim);
		if (
			(claim.request.thinking !== undefined && claim.request.thinking !== thinking) ||
			(parent ?? "root") !== dispatch.caller
		)
			throw this.refuse(claim.request, "changed dispatch", { caller: dispatch.caller, type, selection });
		return () => {
			if (
				claims !== this.claims ||
				dispatch.session !== dispatch.root.sessionManager.getSessionId() ||
				!routeUnchanged(selection, dispatch)
			)
				throw this.refuse(claim.request, "stale queued dispatch", {
					caller: dispatch.caller,
					type,
					selection,
					session: dispatch.session,
				});
		};
	}

	/**
	 * Completed sessions keep their route but never the previous confirmation. Spends the new one
	 * and returns the recheck a delayed start must run first.
	 */
	async confirmResume(
		record: ResumeRecord,
		{ prompt, caller }: { prompt: string; caller: string },
		signal?: AbortSignal,
		action: "resume" | "reopen" = "resume",
	): Promise<(() => void) | undefined> {
		if (!this.enabled || !record.overrideRequest) return;
		if (!record.modelSelection)
			throw this.refuse(record.overrideRequest, "saved route unavailable", { caller, type: record.type });
		const claim = await this.approve(
			{
				caller,
				callerRoot: record.rosterRootId,
				type: record.type,
				prompt,
				selection: record.modelSelection,
				conversation: record,
			},
			record.overrideRequest,
			signal,
			action,
			action === "resume" && record.session ? record : undefined,
		);
		if (!claim) throw this.refuse(record.overrideRequest, "damaged saved request", { caller, type: record.type });
		return this.consume(claim, {
			type: record.type,
			prompt,
			selection: record.modelSelection,
			thinking: claim.request.thinking,
			parent: caller,
		});
	}
}
