/**
 * Per-branch routing history carried in stock's virtual-model state (#1720): the state a route returns is stored
 * on the requesting session branch and handed back as `request.state`, so the history survives reload and resume
 * and belongs to that branch alone. Plain module with no runtime import from the Pi host.
 *
 * Stock declarations this relies on (`virtual-models.d.ts`, pinned 1.9.0): `ModelRoute.state` is stored on the
 * branch unless it is `request.state` itself, must be JSON-serializable and is ignored for `direct` requests;
 * `request.state` is the state last returned on the branch; the stored entry is a custom entry of type
 * `pi.virtual-model-state` with data `{ provider, modelId, state }`. Whether the runtime does exactly this is not
 * measured: the tests here build branch entries by hand and exercise only these functions.
 */

import type { RouteDecision } from "./router.ts";

/** Stock's custom entry type for router state (`VIRTUAL_MODEL_STATE_ENTRY`). */
export const ROUTE_STATE_ENTRY = "pi.virtual-model-state";
/** Decisions kept per profile and shown by `/router status`. */
export const HISTORY_LIMIT = 5;

/** The state one profile's route returns. */
export interface RouteHistory {
	v: 1;
	decisions: RouteDecision[];
}

/** One stored decision, checked for every field status and ordering read: stored state is untrusted input. */
const isDecision = (value: unknown): value is RouteDecision => {
	const d = value as Partial<RouteDecision> | null;
	return (
		typeof d === "object" &&
		d !== null &&
		Number.isFinite(d.at) &&
		typeof d.profile === "string" &&
		typeof d.strategy === "string" &&
		typeof d.reason === "string" &&
		typeof d.chosen === "string" &&
		Array.isArray(d.candidates) &&
		d.candidates.every(isModelRow) &&
		Array.isArray(d.blocked) &&
		d.blocked.every(isModelRow)
	);
};

/** A candidate or blocked row: an object naming its model, which is all status formats from it. */
const isModelRow = (row: unknown): boolean =>
	typeof row === "object" && row !== null && typeof (row as { model?: unknown }).model === "string";

/** The decisions of a stored state, or none when it is not ours or any element is malformed (diagnostics only). */
const decisionsOf = (state: unknown): RouteDecision[] => {
	const candidate = state as Partial<RouteHistory> | null | undefined;
	return candidate?.v === 1 && Array.isArray(candidate.decisions) && candidate.decisions.every(isDecision)
		? candidate.decisions
		: [];
};

/**
 * The state to return after a route that made `made`, or undefined to leave the stored state alone.
 * Like the session log it replaces, only a profile's first decision and each change of chosen model are kept;
 * unreadable prior state starts over (it is diagnostics, never authority).
 */
export function nextHistory(prior: unknown, made: readonly RouteDecision[]): RouteHistory | undefined {
	const decisions = [...decisionsOf(prior)];
	const before = decisions.length;
	for (const decision of made) if (decisions.at(-1)?.chosen !== decision.chosen) decisions.push(decision);
	return decisions.length === before ? undefined : { v: 1, decisions: decisions.slice(-HISTORY_LIMIT) };
}

/** A branch entry as stored by the session manager; only what is read here. */
interface BranchEntry {
	type?: string;
	customType?: string;
	data?: { provider?: unknown; modelId?: unknown; state?: unknown };
}

/** The last decisions stored on `branch` by `provider`'s virtual models, oldest first. */
export function historyFromBranch(branch: readonly BranchEntry[] | undefined, provider: string): RouteDecision[] {
	const latest = new Map<string, unknown>();
	for (const entry of branch ?? []) {
		if (entry.type !== "custom" || entry.customType !== ROUTE_STATE_ENTRY) continue;
		const { data } = entry;
		if (data?.provider === provider && typeof data.modelId === "string") latest.set(data.modelId, data.state);
	}
	return [...latest.values()]
		.flatMap(decisionsOf)
		.sort((a, b) => a.at - b.at)
		.slice(-HISTORY_LIMIT);
}
