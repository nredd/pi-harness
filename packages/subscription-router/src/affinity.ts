/** Where one request lands among its open members: the one place that keeps, moves or places a session. Pure. */
import { compareScores, keepsIncumbent, type Score } from "./selection.ts";

/** Why a request is being routed, as the host states it. */
export type RequestReason = "user" | "direct" | "continuation" | "retry";

/** When a request stays on its eligible previous model, and how far from the best a member may be chosen. */
export interface AffinitySpec {
	/** Request reasons that keep it without comparing scores. */
	keep: readonly RequestReason[];
	/**
	 * The substitution factor less one, used twice on unspread `base` scores. Members the best does not beat by more
	 * than it form the band a placement chooses from, and a warm `user` request keeps its previous model while that
	 * model is in the band. Zero keeps nothing: every request is placed, among the members tied with the best.
	 */
	margin: number;
	/** Added to a positive margin's threshold, so the band does not close as scores approach zero. Absent is none. */
	floor?: number;
	/**
	 * How long a session may go without a response before a `user` request is cold (`isWarm`). Absent, every one is
	 * warm: without spread a placement is the best member, so only the margin can tell the two apart.
	 * A request's known `cacheTtlMs` replaces the span's length.
	 */
	warmMs?: number;
}

/** What `settle` reads of a request: its reason, the evaluation instant and the session's response clocks. */
export interface SettleRequest {
	reason: RequestReason;
	at: number;
	/** When the previous model's last response ended. Unknown counts as warm: no session moves on a missing clock. */
	answeredAt?: number;
	/** When each attempt since that got no answer (refused, failed or aborted) ended, oldest first. */
	failedAt?: readonly number[];
	/** Lifetime of the prompt cache the previous model wrote. Unknown keeps `warmMs`. */
	cacheTtlMs?: number;
}

/**
 * Where a request landed. `kept` names the rule that held the previous model; `placed` chose the band's
 * first-ranked member by spread `value`. `best` is the first-ranked member by `base`, which the band is measured
 * against: a placement on another member was reordered by heat.
 */
export interface Settlement<T> {
	chosen: T;
	best: T;
	by: "kept-by-rule" | "kept-in-band" | "placed";
}

/** The first of `members` in rank order by one reading; the earlier member wins a tie. */
function first<T extends { scored: Score }>(members: readonly T[], by: "value" | "base"): T | undefined {
	return members.reduce<T | undefined>(
		(top, member) => (top !== undefined && compareScores(member.scored, top.scored, by) >= 0 ? top : member),
		undefined,
	);
}

/**
 * Whether a session is still warm: no whole `warmMs` has passed without a response, from its last answer through
 * every failed attempt since to the request. A failed attempt therefore carries on the warmth the session had and
 * starts none: a session already cold when it was refused stays cold, and so does one that then falls silent.
 */
export function isWarm({ at, answeredAt, failedAt = [] }: SettleRequest, warmMs: number | undefined): boolean {
	if (warmMs === undefined || answeredAt === undefined) return true;
	return [...failedAt, at].every((clock, index) => clock - (failedAt[index - 1] ?? answeredAt) < warmMs);
}

/**
 * Settle one request on one of `open`, its eligible members in chain order (`previous` among them when the
 * request's previous model is eligible). `chain` ranks by chain order alone, where the first member is the best
 * and no band forms. Undefined when nothing is open.
 */
export function settle<T extends { scored: Score }>(
	affinity: AffinitySpec,
	open: readonly T[],
	previous: T | undefined,
	request: SettleRequest,
	{ chain = false }: { chain?: boolean } = {},
): Settlement<T> | undefined {
	const best = chain ? open[0] : first(open, "base");
	if (!best) return undefined;
	const { keep, margin, floor, warmMs } = affinity;
	const inBand = (member: T): boolean => keepsIncumbent(member.scored, best.scored, margin, floor);
	if (previous) {
		if (keep.includes(request.reason)) return { chosen: previous, best, by: "kept-by-rule" };
		if (
			request.reason === "user" &&
			isWarm(request, warmMs && (request.cacheTtlMs || warmMs)) &&
			margin > 0 &&
			inBand(previous)
		)
			return { chosen: previous, best, by: "kept-in-band" };
	}
	if (chain) return { chosen: best, best, by: "placed" };
	// The best is always in its own band, so the band is never empty.
	const band = open.filter((member) => member === best || inBand(member));
	return { chosen: first(band, "value") as T, best, by: "placed" };
}
