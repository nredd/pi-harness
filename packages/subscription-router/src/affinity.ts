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
	 * How long after the session's last response a `user` request is warm. Absent, every one is: without spread a
	 * placement is the best member, so only the margin can tell the two apart.
	 */
	warmMs?: number;
}

/** What `settle` reads of a request: its reason, the evaluation instant and when the session last got a response. */
export interface SettleRequest {
	reason: RequestReason;
	at: number;
	/** When the previous model's last response ended. Unknown counts as warm: no session moves on a missing clock. */
	answeredAt?: number;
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
 * Settle one request on one of `open`, its eligible members in chain order (`previous` among them when the
 * request's previous model is eligible). `chain` ranks by chain order alone, where the first member is the best
 * and no band forms. Undefined when nothing is open.
 */
export function settle<T extends { scored: Score }>(
	affinity: AffinitySpec,
	open: readonly T[],
	previous: T | undefined,
	request: SettleRequest,
	chain = false,
): Settlement<T> | undefined {
	const best = chain ? open[0] : first(open, "base");
	if (!best) return undefined;
	const { keep, margin, floor, warmMs } = affinity;
	const inBand = (member: T): boolean => keepsIncumbent(member.scored, best.scored, margin, floor);
	if (previous) {
		if (keep.includes(request.reason)) return { chosen: previous, best, by: "kept-by-rule" };
		const warm = warmMs === undefined || request.answeredAt === undefined || request.at - request.answeredAt < warmMs;
		if (request.reason === "user" && warm && margin > 0 && inBand(previous))
			return { chosen: previous, best, by: "kept-in-band" };
	}
	if (chain) return { chosen: best, best, by: "placed" };
	// The best is always in its own band, so the band is never empty.
	const band = open.filter((member) => member === best || inBand(member));
	return { chosen: first(band, "value") as T, best, by: "placed" };
}
