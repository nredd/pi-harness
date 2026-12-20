/**
 * Test-only entry points for members and scores a test states by hand. Routing has one evaluator
 * (`evaluateObservation`), one `score` and one comparator (`keepsIncumbent`), and every function here calls them:
 * none carries a rule of its own. Production code imports nothing from this file.
 */
import type { AffinitySpec } from "../../src/affinity.ts";
import type { Strategy } from "../../src/config.ts";
import { DEFAULTS } from "../../src/defaults.ts";
import type { ModelRef } from "../../src/model-ref.ts";
import { type SafetyFilter, toKnowledge } from "../../src/observation.ts";
import {
	type CompiledPolicy,
	evaluateObservation,
	type Metric,
	type PolicyContext,
	type PolicySpec,
} from "../../src/policy.ts";
import {
	compareScores,
	keepsIncumbent,
	PACE,
	type QuotaScore,
	type RankMetric,
	type Score,
	type WindowSelector,
} from "../../src/selection.ts";
import type { UsageSnapshot } from "../../src/usage.ts";

/** A chain member as a test states it: a raw snapshot and a freshness verdict. */
export interface PolicyMember {
	ref: ModelRef;
	index: number;
	filters: SafetyFilter[];
	snapshot?: UsageSnapshot;
	/** Freshness of `snapshot`, as the caller observed it (`isFreshReading`, or `wallFresh` for a bare snapshot). */
	fresh: boolean;
	/** Canonical quota group for diversity weighting; defaults to `ref.provider`. */
	quotaGroup?: string;
}

const CHAIN: RankMetric = { kind: "chain" };
/** Chain order with no affinity: a spec whose evaluation still carries every member's diagnostic pace score. */
const UNRANKED: PolicySpec = { rank: CHAIN, affinity: { keep: [], margin: 0 } };
const KEEP = {
	none: [],
	continuation: ["continuation"],
	session: ["continuation", "user"],
	"legacy-balanced": ["continuation", "direct"],
} as const satisfies Record<CompiledPolicy["stickiness"], AffinitySpec["keep"]>;

/**
 * The `PolicySpec` a serialized policy expansion stands for: the inverse of `toCompiledV1`. A persisted expansion
 * never recorded the headroom cap, the margin floor or the warm span, so those are filled with today's `DEFAULTS`.
 * That is why this is a fixture: a replay of an old record under changed defaults is a test's statement, not
 * something production may do silently.
 */
export function fromCompiledV1(policy: CompiledPolicy): PolicySpec {
	const { legacy, stickiness, switchMargin: margin, halfLifeMs = DEFAULTS.halfLifeMs } = policy;
	const lead = policy.by[0];
	const spread = lead?.metric === "diversity-headroom";
	let rank = CHAIN;
	if (spread) rank = { kind: "pace", cap: DEFAULTS.headroomCap, spread: { halfLifeMs } };
	else if (lead?.metric === "legacy-reset-headroom") rank = PACE;
	else if (lead?.metric === "remaining") rank = { kind: "remaining", window: lead.window };
	return {
		...(legacy ? { legacy } : {}),
		rank,
		affinity: {
			keep: KEEP[stickiness],
			margin,
			// Only a positive v1 margin has a floor.
			...(!legacy && margin > 0 ? { floor: DEFAULTS.marginFloor } : {}),
			...(spread ? { warmMs: DEFAULTS.warmSessionMs } : {}),
		},
	};
}

/** `evaluateObservation` of hand-stated members, each projected by `toKnowledge` at `now`. */
export function evaluateDecision(
	spec: PolicySpec,
	members: readonly PolicyMember[],
	now: number,
	context: PolicyContext,
) {
	const observed = members.map(({ snapshot, fresh, ...member }) => ({
		...member,
		knowledge: toKnowledge(snapshot, member.ref.id, now, fresh),
	}));
	return evaluateObservation(spec, { at: now, members: observed }, context);
}

/** The serialized v1 evaluation of hand-stated members alone. */
export function evaluatePolicy(
	spec: PolicySpec,
	members: readonly PolicyMember[],
	now: number,
	context: PolicyContext,
) {
	return evaluateDecision(spec, members, now, context).evaluation;
}

/** The one evaluation row of one hand-stated member under `spec`. */
function rowOf(spec: PolicySpec, member: PolicyMember, now: number) {
	const [row] = evaluatePolicy(spec, [member], now, { reason: "user" }).members;
	return row as NonNullable<typeof row>;
}

/** The serialized `remaining` metric an evaluation gives one hand-stated member. */
export function remainingMetric(member: PolicyMember, selector: WindowSelector, now: number): Metric {
	// A `remaining` rank always serializes its metric.
	return rowOf({ ...UNRANKED, rank: { kind: "remaining", window: selector } }, member, now).metric as Metric;
}

/**
 * The legacy score an evaluation gives one snapshot: the uncapped `pace`, fresh or stale within
 * `DEFAULTS.staleGraceMs`. `fresh` is the caller's freshness verdict.
 */
export function scoreQuota(
	model: ModelRef,
	snapshot: UsageSnapshot | undefined,
	now: number,
	fresh: boolean,
): QuotaScore {
	return rowOf(UNRANKED, { ref: model, index: 0, filters: [], snapshot, fresh }, now).legacyScore;
}

/**
 * Legacy index selection over serialized scores: the first-ranked index, or `incumbent` while it holds the legacy
 * margin under the one comparator. The frozen differential property compares it with the oracle's selection.
 */
export function selectCandidate(
	scores: readonly QuotaScore[],
	strategy: Strategy = "ordered",
	incumbent?: number,
): number {
	if (!scores.length) return -1;
	if (strategy === "ordered") return 0;
	const parsed = scores.map(
		(quota): Score =>
			quota.kind === "fallback"
				? { kind: "unknown", reason: quota.reason }
				: {
						kind: "measured",
						value: quota.score,
						base: quota.score,
						limiter: [quota.window],
						measurement: "reported",
						spread: 1,
						roundoff: quota.roundoff ?? 0,
					},
	);
	let best = 0;
	for (const [index, candidate] of parsed.entries())
		if (compareScores(candidate, parsed[best] as Score) < 0) best = index;
	const current = incumbent === undefined ? undefined : parsed[incumbent];
	return current && keepsIncumbent(current, parsed[best] as Score, DEFAULTS.legacyMargin)
		? (incumbent as number)
		: best;
}
