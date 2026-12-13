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

/**
 * What the branch keeps of a decision: exactly the fields `formatDecision` prints. The policy `version` and `evaluation`
 * (cached usage snapshots and scores) are deliberately not stored, so the history carries no quota diagnostics beyond
 * the rows status shows. A `RouteDecision` is assignable to this.
 */
export type StoredDecision = Pick<
	RouteDecision,
	"at" | "profile" | "strategy" | "reason" | "chosen" | "candidates" | "blocked"
>;

/** The state one profile's route returns. */
export interface RouteHistory {
	v: 1;
	decisions: StoredDecision[];
}

/** One key per member, so adding a strategy or reason to `RouteDecision` fails to compile until it is listed here. */
const STRATEGIES: Record<RouteDecision["strategy"], true> = {
	ordered: true,
	balanced: true,
	"strict-priority": true,
	"remaining-balanced": true,
	lexicographic: true,
};
const REASONS: Record<RouteDecision["reason"], true> = { user: true, continuation: true, retry: true, direct: true };

const isText = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
/** An optional number; `undefined` is allowed because JSON drops it. */
const isOptionalNumber = (value: unknown): boolean => value === undefined || isNumber(value);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** The quota score `formatScore` reads: each kind needs the fields its text uses. */
const isQuotaScore = (value: unknown): boolean => {
	if (!isObject(value)) return false;
	if (value.kind === "unlimited") return true;
	if (value.kind === "fallback") return isText(value.reason);
	return value.kind === "measured" && isNumber(value.score) && isText(value.window) && isOptionalNumber(value.stale);
};

/** A candidate row as `formatDecision` prints it. */
const isCandidate = (row: unknown): boolean =>
	isObject(row) && isText(row.model) && isQuotaScore(row.quota) && isOptionalNumber(row.ageMs);

/** A blocked row as `formatDecision` prints it. */
const isBlocked = (row: unknown): boolean => isObject(row) && isText(row.model) && isText(row.reason);

/** One stored decision, checked for every field `formatDecision` and the ordering read: stored state is untrusted input. */
const isDecision = (value: unknown): value is StoredDecision =>
	isObject(value) &&
	isNumber(value.at) &&
	Number.isFinite(new Date(value.at).getTime()) &&
	isText(value.profile) &&
	isText(value.strategy) &&
	Object.hasOwn(STRATEGIES, value.strategy) &&
	isText(value.reason) &&
	Object.hasOwn(REASONS, value.reason) &&
	isText(value.chosen) &&
	Array.isArray(value.candidates) &&
	value.candidates.every(isCandidate) &&
	Array.isArray(value.blocked) &&
	value.blocked.every(isBlocked);

/** The score fields `formatScore` prints, per kind. Called only on a score that already passed `isQuotaScore`. */
type Score = StoredDecision["candidates"][number]["quota"];
const projectScore = (quota: Score): Score => {
	if (quota.kind === "unlimited") return { kind: "unlimited" };
	if (quota.kind === "fallback") return { kind: "fallback", reason: quota.reason };
	return quota.stale === undefined
		? { kind: "measured", score: quota.score, window: quota.window }
		: { kind: "measured", score: quota.score, window: quota.window, stale: quota.stale };
};

/** Only the stored fields, all the way down: nothing else a state carried, or a decision gains later, is kept forward. */
const statusFields = ({
	at,
	profile,
	strategy,
	reason,
	chosen,
	candidates,
	blocked,
}: StoredDecision): StoredDecision => ({
	at,
	profile,
	strategy,
	reason,
	chosen,
	candidates: candidates.map((row) => ({
		model: row.model,
		quota: projectScore(row.quota),
		...(row.ageMs === undefined ? {} : { ageMs: row.ageMs }),
	})),
	blocked: blocked.map((row) => ({ model: row.model, reason: row.reason })),
});

/**
 * The decisions of a stored state, reduced to the stored fields and capped, or none when it is not ours or any
 * element is malformed (diagnostics only).
 */
const decisionsOf = (state: unknown): StoredDecision[] => {
	const candidate = state as Partial<RouteHistory> | null | undefined;
	return candidate?.v === 1 && Array.isArray(candidate.decisions) && candidate.decisions.every(isDecision)
		? candidate.decisions.map(statusFields).slice(-HISTORY_LIMIT)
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
	for (const decision of made) if (decisions.at(-1)?.chosen !== decision.chosen) decisions.push(statusFields(decision));
	return decisions.length === before ? undefined : { v: 1, decisions: decisions.slice(-HISTORY_LIMIT) };
}

/** A branch entry as stored by the session manager; only what is read here. */
interface BranchEntry {
	type?: string;
	customType?: string;
	data?: { provider?: unknown; modelId?: unknown; state?: unknown };
}

/** The last decisions stored on `branch` by `provider`'s virtual models, oldest first. */
export function historyFromBranch(branch: readonly BranchEntry[] | undefined, provider: string): StoredDecision[] {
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
