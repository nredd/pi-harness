/** One root UI decision per explicit dispatch. Never persist the capability or forward it to a child. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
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

function refusal(request: OverrideRequest, reason: string): Error {
	const fields = [request.model && "model", request.thinking !== undefined && "thinking"].filter(Boolean).join(" and ");
	return new Error(
		`Agent ${fields} override refused: ${reason}. Request fresh owner confirmation or start a new agent without model or thinking if normal routing is allowed. Otherwise keep the slot PENDING.`,
	);
}

function currentRoute(selection: ModelSelection, expected: string): boolean {
	const inputs = selectionInputs(selection);
	const fresh = inputs ? selectModel(inputs) : selection;
	return typeof fresh !== "string" && route(fresh) === expected && route(selection) === expected;
}

interface Dispatch {
	root: ExtensionContext;
	session: string;
	caller: string;
	type: string;
	prompt: string;
	route: string;
	signal?: AbortSignal;
}

/** One instance per manager. Only the activation binds the UI, never an RPC or child context. */
export class OverridePolicy {
	private root?: ExtensionContext;
	private pending?: AbortController;
	private claims = new WeakMap<OverrideClaim, Dispatch>();
	private readonly history: string[] = [];

	readonly enabled: boolean;
	constructor(enabled = false) {
		this.enabled = enabled;
	}

	/** A session change invalidates outstanding prompts and delayed claims. */
	bind(ctx?: ExtensionContext): void {
		this.pending?.abort();
		this.claims = new WeakMap();
		this.root = ctx;
	}

	/** Bounded local audit, without assignments, grants or model objects. */
	decisions(): readonly string[] {
		return this.history.slice();
	}

	/** Request confirmation after selection but before any admission or scheduling side effects. */
	async approve(
		caller: string,
		type: string,
		prompt: string,
		params: OverrideRequest,
		selection: ModelSelection,
		signal?: AbortSignal,
	): Promise<OverrideClaim | undefined> {
		const model = params.model?.trim() ? params.model : undefined;
		const thinking = params.thinking ?? undefined;
		if (!this.enabled || (model === undefined && thinking === undefined)) return undefined;
		const request = Object.freeze({ model, thinking });
		const root = this.root;
		const selected = selection.model;
		const effective = selected && `${selected.provider}/${selected.id}`;
		const record = (outcome: string) => {
			this.history.push(
				JSON.stringify({
					caller: safeRef(caller),
					target: safeRef(type),
					source: selection.source,
					model: safeRef(model),
					thinking: safeRef(thinking),
					effective: safeRef(effective),
					outcome,
				}),
			);
			if (this.history.length > 64) this.history.shift();
		};
		const deny = (reason: string) => {
			record(reason);
			return refusal(request, reason);
		};
		if (!root?.hasUI || root.mode === "print" || root.mode === "json") throw deny("no trusted root UI");
		if (this.pending) throw deny("another confirmation is pending");
		const dispatch = {
			root,
			session: root.sessionManager.getSessionId(),
			caller,
			type,
			prompt,
			route: route(selection),
			signal,
		};
		const controller = new AbortController();
		this.pending = controller;
		const cancel = () => controller.abort();
		const timer = setTimeout(cancel, 60_000);
		signal?.addEventListener("abort", cancel, { once: true });
		try {
			if (signal?.aborted) throw deny("cancelled");
			const title = `Agent override (one dispatch)\n${JSON.stringify({ caller, target: type, model: model ?? null, thinking: thinking ?? null, route: selection.tierBinding ?? effective, assignment: prompt })}`;
			const answer = await Promise.race([
				new Promise<undefined>((resolve) =>
					controller.signal.addEventListener("abort", () => resolve(undefined), { once: true }),
				),
				root.ui.select(title, ["Deny", "Approve once"], { signal: controller.signal }).catch(() => undefined),
			]);
			if (answer !== "Approve once" || controller.signal.aborted) throw deny("denied, cancelled or timed out");
			const claim = Object.freeze({ request });
			this.claims.set(claim, dispatch);
			this.validate(claim, type, prompt, selection);
			record("approved once");
			return claim;
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", cancel);
			this.pending = undefined;
		}
	}

	/** Validate again before a deferred admission. A tier covers its binding, not a particular member. */
	validate(claim: OverrideClaim, type: string, prompt: string, selection: ModelSelection): Dispatch {
		const dispatch = this.claims.get(claim);
		if (
			!dispatch ||
			dispatch.root !== this.root ||
			dispatch.session !== dispatch.root.sessionManager.getSessionId() ||
			dispatch.signal?.aborted ||
			dispatch.type !== type ||
			dispatch.prompt !== prompt ||
			!currentRoute(selection, dispatch.route)
		) {
			throw refusal(claim.request, "missing, spent or stale confirmation");
		}
		return dispatch;
	}

	/** Consume synchronously before queueing. Keep only a recheck for this exact run. */
	consume(
		claim: OverrideClaim,
		type: string,
		prompt: string,
		selection: ModelSelection,
		thinking?: string,
		parent?: string,
	): () => void {
		const dispatch = this.validate(claim, type, prompt, selection);
		this.claims.delete(claim);
		if (
			(claim.request.thinking !== undefined && claim.request.thinking !== thinking) ||
			(parent ?? "root") !== (dispatch.caller === "rpc" ? "root" : dispatch.caller)
		)
			throw refusal(claim.request, "changed dispatch");
		return () => {
			if (
				dispatch.root !== this.root ||
				dispatch.session !== dispatch.root.sessionManager.getSessionId() ||
				!currentRoute(selection, dispatch.route)
			)
				throw refusal(claim.request, "stale queued dispatch");
		};
	}

	/** Completed sessions keep their route but never the previous confirmation. */
	async confirmResume(
		record: Pick<AgentRecord, "type" | "overrideRequest" | "modelSelection">,
		prompt: string,
		caller: string,
		signal?: AbortSignal,
	): Promise<void> {
		if (!this.enabled || !record.overrideRequest) return;
		if (!record.modelSelection) throw refusal(record.overrideRequest, "saved route unavailable");
		const claim = await this.approve(
			caller,
			record.type,
			prompt,
			record.overrideRequest,
			record.modelSelection,
			signal,
		);
		if (!claim) throw refusal({ model: "unknown", thinking: "unknown" }, "damaged saved request");
		this.claims.delete(claim);
	}
}
