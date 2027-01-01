/** One root UI decision per explicit dispatch. Never persist the capability or forward it to a child. */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Clock, realClock, type TimerHandle } from "./clock.ts";
import { type ModelSelection, safeRef, selectionInputs, selectModel } from "./model-selection.ts";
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
		selection.tierBinding ?? (model && [model.provider, model.id]),
	]);
}

/** Explicit inputs only: blank values are unset; even thinking "off" is a request. */
export function overrideFields(params: OverrideRequest) {
	return (["model", "thinking"] as const).filter((field) => params[field]?.trim());
}

function routeUnchanged(selection: ModelSelection, expected: string): boolean {
	const inputs = selectionInputs(selection);
	if (!inputs) return false;
	const fresh = selectModel(inputs);
	return typeof fresh !== "string" && route(fresh) === expected && route(selection) === expected;
}

interface Assignment {
	type: string;
	prompt: string;
	selection: ModelSelection;
}

interface DecisionTarget {
	caller: string;
	type: string;
	selection?: ModelSelection;
}

interface Dispatch extends Assignment {
	root: ExtensionContext;
	session: string;
	caller: string;
	route: string;
	signal?: AbortSignal;
}

/** One instance per manager. Only the activation binds the UI, never an RPC or child context. */
export class OverridePolicy {
	private root?: ExtensionContext;
	private readonly pending = new Set<AbortController>();
	private dialogs = Promise.resolve();
	private readonly clock: Clock;
	private claims = new WeakMap<OverrideClaim, Dispatch>();
	private readonly history: string[] = [];

	readonly enabled: boolean;
	constructor(enabled = false, clock = realClock) {
		this.clock = clock;
		this.enabled = enabled;
	}

	/** A session change invalidates outstanding prompts and delayed claims. */
	bind(ctx?: ExtensionContext): void {
		for (const controller of this.pending) controller.abort();
		this.history.length = 0;
		this.claims = new WeakMap();
		this.root = ctx;
	}

	/** Bounded local audit, without assignments, grants or model objects. */
	decisions(): readonly string[] {
		return this.history.slice();
	}

	/** Record what the session reports after tier admission and effort normalization. */
	started(
		record: Pick<AgentRecord, "overrideRequest" | "parentAgentId" | "type" | "modelSelection">,
		model: ModelSelection["model"],
		thinking: string,
	): void {
		if (record.overrideRequest)
			this.record(
				record.overrideRequest,
				"started",
				{ caller: record.parentAgentId ?? "root", type: record.type, selection: record.modelSelection },
				model,
				thinking,
			);
	}

	private record(
		request: OverrideRequest,
		outcome: string,
		{ caller, type, selection }: DecisionTarget,
		selected = selection?.model,
		thinking?: string,
	) {
		this.history.push(
			JSON.stringify({
				caller: safeRef(caller),
				target: safeRef(type),
				source: selection?.source,
				model: request.model && safeRef(request.model),
				thinking: request.thinking && safeRef(request.thinking),
				effective: safeRef(selected && `${selected.provider}/${selected.id}`),
				effectiveThinking: thinking && safeRef(thinking),
				outcome,
			}),
		);
		if (this.history.length > 64) this.history.shift();
	}

	/** Record fixed refusal reasons only, never an assignment, arbitrary exception or credential. */
	refuse(request: OverrideRequest, reason: string, { caller, type, selection }: DecisionTarget): Error {
		this.record(request, reason, { caller, type, selection });
		const fields = overrideFields(request).join(" and ") || "model or thinking";
		return new Error(
			`Agent ${fields} override refused: ${reason}. Request fresh owner confirmation or start a new agent without model or thinking if normal routing is allowed. Otherwise keep the slot PENDING.`,
		);
	}

	/** Persisted jobs are no longer owned by the initiating tool call's abort signal. */
	defer(claim: OverrideClaim, prompt: string, request: OverrideRequest): OverrideClaim {
		const dispatch = this.claims.get(claim);
		if (
			!dispatch ||
			dispatch.prompt !== prompt ||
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
		{ caller, type, prompt, selection }: Assignment & { caller: string },
		params: OverrideRequest,
		signal?: AbortSignal,
		action: "launch" | "resume" | "reopen" = "launch",
	): Promise<OverrideClaim | undefined> {
		const fields = overrideFields(params);
		if (!this.enabled || !fields.length) return undefined;
		const request = Object.freeze({
			model: fields.includes("model") ? params.model : undefined,
			thinking: fields.includes("thinking") ? params.thinking : undefined,
		});
		const root = this.root;
		const deny = (reason: string) => this.refuse(request, reason, { caller, type, selection });
		if (!root?.hasUI) throw deny("no trusted root UI");
		if (signal?.aborted) throw deny("cancelled");
		const dispatch = {
			root,
			session: root.sessionManager.getSessionId(),
			caller,
			type,
			prompt,
			selection,
			route: route(selection),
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
					selection.parentBaseline?.tierBinding ??
					(selected && `${selected.provider}/${selected.id}`) ??
					"session default",
				caller,
				target: type,
				...(action === "reopen"
					? { previousOverride: request, reopen: "configured route, not the previous override" }
					: { model: request.model ?? null, thinking: request.thinking ?? null }),
			})}`;
			const answer = await Promise.race([
				aborted,
				Promise.resolve()
					.then(() => root.ui.select(title, ["Deny", "Approve once"], { signal: controller.signal }))
					.catch(() => undefined),
			]);
			if (answer !== "Approve once" || controller.signal.aborted) throw deny("denied, cancelled or timed out");
			const claim = Object.freeze({ request });
			this.claims.set(claim, dispatch);
			this.validate(claim, { type, prompt, selection });
			this.record(request, "approved once", { caller, type, selection });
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
			!routeUnchanged(selection, dispatch.route)
		) {
			throw this.refuse(claim.request, "missing, spent or stale confirmation", {
				caller: dispatch?.caller ?? "unknown",
				type,
				selection,
			});
		}
		return dispatch;
	}

	/** Spend before contacting the router. Only a still-matching result can continue this run. */
	async admit<T>(claim: OverrideClaim, assignment: Assignment, probe: () => Promise<T>) {
		const dispatch = this.validate(claim, assignment);
		const claims = this.claims;
		claims.delete(claim);
		const result = await probe();
		const next = Object.freeze({ request: claim.request });
		// A rebind replaces the map, even if it binds the same root and session again.
		claims.set(next, { ...dispatch, selection: assignment.selection });
		this.validate(next, assignment);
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
		this.claims.delete(claim);
		if (
			(claim.request.thinking !== undefined && claim.request.thinking !== thinking) ||
			(parent ?? "root") !== (dispatch.caller === "rpc" ? "root" : dispatch.caller)
		)
			throw this.refuse(claim.request, "changed dispatch", { caller: dispatch.caller, type, selection });
		return () => {
			if (
				dispatch.root !== this.root ||
				dispatch.session !== dispatch.root.sessionManager.getSessionId() ||
				!routeUnchanged(selection, dispatch.route)
			)
				throw this.refuse(claim.request, "stale queued dispatch", { caller: dispatch.caller, type, selection });
		};
	}

	/**
	 * Completed sessions keep their route but never the previous confirmation. Spends the new one
	 * and returns the recheck a delayed start must run first.
	 */
	async confirmResume(
		record: Pick<AgentRecord, "type" | "overrideRequest" | "modelSelection">,
		{ prompt, caller }: { prompt: string; caller: string },
		signal?: AbortSignal,
		action: "resume" | "reopen" = "resume",
	): Promise<(() => void) | undefined> {
		if (!this.enabled || !record.overrideRequest) return;
		if (!record.modelSelection)
			throw this.refuse(record.overrideRequest, "saved route unavailable", { caller, type: record.type });
		const claim = await this.approve(
			{ caller, type: record.type, prompt, selection: record.modelSelection },
			record.overrideRequest,
			signal,
			action,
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
