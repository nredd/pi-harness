/** Version 1's bounded, pure policy calculus. No I/O, clocks, randomness or observation mutation. */
import type { Profile, Strategy } from "./config.ts";
import {
	DEFAULT_HALF_LIFE_MS,
	type DiversityState,
	dampedHeadroom,
	diversityScore,
	WARM_SESSION_MS,
} from "./diversity.ts";
import { type ModelRef, refKey } from "./model-ref.ts";
import { type QuotaScore, quotaKindRank, STALE_GRACE_MS, scoreQuota, selectCandidate } from "./selection.ts";
import { modelMatchesFamily, type UsageSnapshot } from "./usage.ts";

export type WindowSelector = "binding" | { name: string };
export type OrderKey =
	| { metric: "remaining"; window: WindowSelector; direction: "desc" }
	| { metric: "chain-index"; direction: "asc" };
export type PolicyV1 =
	| { version: 1; kind: "strict-priority" }
	| { version: 1; kind: "remaining-balanced"; switchMargin?: number; stickiness?: "none" | "continuation" }
	| {
			version: 1;
			kind: "diversity-balanced";
			switchMargin?: number;
			stickiness?: "none" | "continuation" | "session";
			halfLifeMinutes?: number;
	  }
	| { version: 1; kind: "lexicographic"; by: OrderKey[]; switchMargin?: number; stickiness?: "none" | "continuation" };

/** Unknown is explicit, never coerced to eligibility by truthiness. */
export type FilterResult =
	| { outcome: "pass" }
	| { outcome: "reject"; reason: string; recheckAt?: number }
	| { outcome: "unknown"; reason: string; rule: "pass" | "reject" };
export interface SafetyFilter {
	name: "registered-authenticated" | "provider-denied" | "confirmed-quota" | "cached-exhaustion";
	result: FilterResult;
}
export interface PolicyMember {
	ref: ModelRef;
	index: number;
	filters: SafetyFilter[];
	snapshot?: UsageSnapshot;
	/** Freshness of `snapshot`, observed once by the caller (`isFreshReading`); no member is judged by wall expiry here. */
	fresh: boolean;
	/** Canonical quota group for diversity weighting; defaults to `ref.provider`. */
	quotaGroup?: string;
}
export interface PolicyContext {
	reason: "user" | "direct" | "continuation" | "retry";
	previous?: string;
	caller?: "interactive" | "subagent" | "background" | "unknown";
	/** Read-only snapshot of decaying dispatch heat per `quotaGroup` for `diversity-balanced`. */
	diversity?: ReadonlyMap<string, DiversityState>;
	/** A transport retry is not a fresh allocation; confirmation is outside evaluation. */
}
export interface CompiledPolicy {
	version: 1;
	legacy?: Strategy;
	by: readonly (
		| OrderKey
		| { metric: "legacy-reset-headroom"; direction: "desc" }
		| { metric: "diversity-headroom"; direction: "desc" }
	)[];
	stickiness: "none" | "continuation" | "session" | "legacy-balanced";
	switchMargin: number;
	halfLifeMs?: number;
}
export type Metric =
	| { kind: "measured"; value: number; limiters: string[]; basis?: "observed" | "inferred" }
	| { kind: "unknown"; reason: string };
/**
 * Why a decision chose its model. `kept` by `margin` carries the incumbent's and the best challenger's scores and,
 * when both are measured, the `threshold` the challenger had to exceed. JSON-safe.
 */
export type DecisionCause =
	| { kind: "ranked-first" }
	| { kind: "kept"; by: "continuation" | "direct" | "session" }
	| { kind: "kept"; by: "margin"; incumbent: QuotaScore; best: QuotaScore; threshold?: number }
	| { kind: "switched" }
	| { kind: "exhausted" };
type MarginBasis = Omit<Extract<DecisionCause, { by: "margin" }>, "kind" | "by">;

/** Strict object validation is confined to new syntax; legacy outer keys remain permissive. */
function object(raw: unknown, path: string, keys: readonly string[]): Record<string, unknown> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${path}: expected an object`);
	for (const key of Object.keys(raw))
		if (!keys.includes(key)) throw new Error(`${path}.${key}: unsupported in policy v1`);
	return raw as Record<string, unknown>;
}

/** Parse a closed, nonrecursive v1 expression with path-qualified errors. */
export function parsePolicy(raw: unknown, path: string): PolicyV1 {
	const node = object(raw, path, ["version", "kind", "by", "switchMargin", "stickiness", "halfLifeMinutes"]);
	if (node.version !== 1) throw new Error(`${path}.version: expected 1`);
	if (node.kind === "strict-priority") {
		object(raw, path, ["version", "kind"]);
		return { version: 1, kind: node.kind };
	}
	if (node.kind !== "remaining-balanced" && node.kind !== "lexicographic" && node.kind !== "diversity-balanced")
		throw new Error(`${path}.kind: unsupported in policy v1`);
	if (node.kind === "remaining-balanced") object(raw, path, ["version", "kind", "switchMargin", "stickiness"]);
	if (node.kind === "diversity-balanced")
		object(raw, path, ["version", "kind", "switchMargin", "stickiness", "halfLifeMinutes"]);
	const by: OrderKey[] = [];
	if (node.kind === "lexicographic") {
		object(raw, path, ["version", "kind", "by", "switchMargin", "stickiness"]);
		if (!Array.isArray(node.by) || node.by.length === 0) throw new Error(`${path}.by: expected a non-empty array`);
		for (const [index, rawKey] of node.by.entries()) {
			const where = `${path}.by[${index}]`;
			const key = object(rawKey, where, ["metric", "direction", "window"]);
			if (key.metric === "chain-index") {
				object(rawKey, where, ["metric", "direction"]);
				if (key.direction !== "asc") throw new Error(`${where}.direction: expected asc`);
				if (index !== node.by.length - 1) throw new Error(`${path}.by: chain-index must be last`);
				by.push({ metric: "chain-index", direction: "asc" });
			} else if (key.metric === "remaining") {
				if (index !== 0) throw new Error(`${path}.by: remaining must be first and unique`);
				if (key.direction !== "desc") throw new Error(`${where}.direction: expected desc`);
				let window: WindowSelector = "binding";
				if (key.window !== "binding") {
					const selected = object(key.window, `${where}.window`, ["name"]);
					if (typeof selected.name !== "string" || selected.name.length === 0)
						throw new Error(`${where}.window.name: expected a non-empty string`);
					window = { name: selected.name };
				}
				by.push({ metric: "remaining", window, direction: "desc" });
			} else throw new Error(`${where}.metric: unsupported in policy v1`);
		}
	}
	const { switchMargin, stickiness, halfLifeMinutes } = node;
	if (switchMargin !== undefined) {
		if (typeof switchMargin !== "number" || !Number.isFinite(switchMargin) || switchMargin < 0 || switchMargin > 1)
			throw new Error(`${path}.switchMargin: expected finite number in [0,1]`);
		if (node.kind === "lexicographic" && by[0]?.metric !== "remaining")
			throw new Error(`${path}.switchMargin: requires a leading remaining metric`);
	}
	if (node.kind === "diversity-balanced") {
		if (stickiness !== undefined && stickiness !== "none" && stickiness !== "continuation" && stickiness !== "session")
			throw new Error(`${path}.stickiness: expected none, continuation or session`);
		if (
			halfLifeMinutes !== undefined &&
			(typeof halfLifeMinutes !== "number" || !Number.isFinite(halfLifeMinutes) || halfLifeMinutes <= 0)
		)
			throw new Error(`${path}.halfLifeMinutes: expected a finite positive number`);
	} else if (stickiness !== undefined && stickiness !== "none" && stickiness !== "continuation") {
		throw new Error(`${path}.stickiness: expected none or continuation`);
	}
	return {
		version: 1,
		kind: node.kind,
		...(node.kind === "lexicographic" ? { by } : {}),
		...(switchMargin === undefined ? {} : { switchMargin }),
		...(stickiness === undefined ? {} : { stickiness }),
		...(halfLifeMinutes === undefined ? {} : { halfLifeMinutes }),
	} as PolicyV1;
}

const CHAIN: OrderKey = { metric: "chain-index", direction: "asc" };
const REMAINING: OrderKey = { metric: "remaining", window: "binding", direction: "desc" };
const DIVERSITY = { metric: "diversity-headroom", direction: "desc" } as const;
const compiled = new WeakMap<Profile, CompiledPolicy>();

/** Compile once per immutable loaded profile; preserve legacy profile serialization. */
export function compilePolicy(profile: Profile): CompiledPolicy {
	const cached = compiled.get(profile);
	if (cached) return cached;
	const policy = profile.policy;
	let result: CompiledPolicy;
	if (!policy) {
		const legacy = profile.strategy ?? "ordered";
		result = {
			version: 1,
			legacy,
			by: legacy === "balanced" ? [{ metric: "legacy-reset-headroom", direction: "desc" }, CHAIN] : [CHAIN],
			stickiness: legacy === "balanced" ? "legacy-balanced" : "continuation",
			switchMargin: legacy === "balanced" ? 0.2 : 0,
		};
	} else if (policy.kind === "diversity-balanced") {
		result = {
			version: 1,
			by: [DIVERSITY, CHAIN],
			stickiness: policy.stickiness ?? "continuation",
			switchMargin: policy.switchMargin ?? 0.2,
			halfLifeMs: policy.halfLifeMinutes !== undefined ? policy.halfLifeMinutes * 60_000 : DEFAULT_HALF_LIFE_MS,
		};
	} else {
		const by =
			policy.kind === "strict-priority"
				? [CHAIN]
				: policy.kind === "remaining-balanced"
					? [REMAINING, CHAIN]
					: [...policy.by];
		if (by[by.length - 1]?.metric !== "chain-index") by.push(CHAIN);
		result = {
			version: 1,
			by,
			stickiness:
				policy.kind === "strict-priority"
					? "none"
					: (policy.stickiness ?? (by[0]?.metric === "remaining" ? "continuation" : "none")),
			switchMargin: policy.kind === "strict-priority" ? 0 : (policy.switchMargin ?? 0),
		};
	}
	compiled.set(profile, result);
	return result;
}

/** Every applicable window, including inactive and invalid evidence, with no sensitive snapshot fields. */
function windows(member: PolicyMember, now: number) {
	return (member.snapshot?.windows ?? [])
		.filter(
			(window) =>
				window.scope !== "model" || window.families?.some((family) => modelMatchesFamily(member.ref.id, family)),
		)
		.map((window) => ({
			name: window.name,
			scope: window.scope,
			usedPercent: Number.isFinite(window.usedPercent) && window.usedPercent >= 0 ? window.usedPercent : null,
			remaining:
				Number.isFinite(window.usedPercent) && window.usedPercent >= 0
					? 1 - Math.min(window.usedPercent, 100) / 100
					: null,
			resetAt: window.resetAt !== undefined && Number.isFinite(window.resetAt) ? window.resetAt : null,
			durationMs: window.durationMs !== undefined && Number.isFinite(window.durationMs) ? window.durationMs : null,
			active: !(window.resetAt !== undefined && Number.isFinite(window.resetAt) && window.resetAt <= now),
		}));
}

/** Raw remaining, deliberately independent of reset duration or time left until expiry. */
export function remainingMetric(member: PolicyMember, selector: WindowSelector, now: number): Metric {
	const snapshot = member.snapshot;
	if (!snapshot) return { kind: "unknown", reason: "usage missing" };
	if (snapshot.status !== "available" && snapshot.status !== "stale")
		return { kind: "unknown", reason: `usage ${snapshot.status}` };
	const expired = !member.fresh;
	if (expired && Math.max(0, now - snapshot.retrievedAt) > STALE_GRACE_MS)
		return { kind: "unknown", reason: "usage stale" };
	const selected = windows(member, now).filter(
		(window) => window.active && window.remaining !== null && (selector === "binding" || window.name === selector.name),
	);
	if (!selected.length) {
		if (!expired && snapshot.credits?.unlimited) {
			return { kind: "measured", value: 1, limiters: ["unlimited"] };
		}
		return { kind: "unknown", reason: "no applicable active windows" };
	}
	const value = Math.min(...selected.map((window) => window.remaining as number));
	const limiting = selected.filter((window) => window.remaining === value);
	const bases = limiting.map((w) => snapshot.windows.find((rw) => rw.name === w.name)?.basis);
	const basis = bases.includes("inferred") ? "inferred" : bases.includes("observed") ? "observed" : undefined;
	return {
		kind: "measured",
		value,
		limiters: limiting.map((window) => window.name),
		...(basis ? { basis } : {}),
	};
}

/** Damped reset-aware headroom and diversity-weighted metric for `diversity-balanced`. */
function diversityMetrics(
	member: PolicyMember,
	now: number,
	diversity: ReadonlyMap<string, DiversityState> | undefined,
	halfLifeMs: number,
): { metric: Metric; unpenalized: Metric; lastRoutedAt?: number } {
	const group = member.quotaGroup ?? member.ref.provider;
	const state = diversity?.get(group);
	const snapshot = member.snapshot;
	if (!snapshot) {
		const unknown: Metric = { kind: "unknown", reason: "usage missing" };
		return { metric: unknown, unpenalized: unknown, lastRoutedAt: state?.lastRoutedAt };
	}
	if (snapshot.status !== "available" && snapshot.status !== "stale") {
		const unknown: Metric = { kind: "unknown", reason: `usage ${snapshot.status}` };
		return { metric: unknown, unpenalized: unknown, lastRoutedAt: state?.lastRoutedAt };
	}
	const expired = !member.fresh;
	if (expired && Math.max(0, now - snapshot.retrievedAt) > STALE_GRACE_MS) {
		const unknown: Metric = { kind: "unknown", reason: "usage stale" };
		return { metric: unknown, unpenalized: unknown, lastRoutedAt: state?.lastRoutedAt };
	}
	let bestHeadroom: number | undefined;
	let limiter: string | undefined;
	let basis: "observed" | "inferred" | undefined;
	for (const w of snapshot.windows) {
		if (w.scope === "model" && !w.families?.some((family) => modelMatchesFamily(member.ref.id, family))) continue;
		if (w.resetAt !== undefined && Number.isFinite(w.resetAt) && w.resetAt <= now) continue;
		if (!Number.isFinite(w.usedPercent) || w.usedPercent < 0) continue;
		const remaining = 1 - Math.min(w.usedPercent, 100) / 100;
		const duration = w.durationMs;
		const timeLeft =
			w.resetAt !== undefined &&
			Number.isFinite(w.resetAt) &&
			duration !== undefined &&
			Number.isFinite(duration) &&
			duration > 0
				? (w.resetAt - now) / duration
				: 1;
		const headroom = dampedHeadroom(remaining, timeLeft);
		if (bestHeadroom === undefined || headroom < bestHeadroom) {
			bestHeadroom = headroom;
			limiter = w.name;
			basis = w.basis === "observed" || w.basis === "inferred" ? w.basis : undefined;
		}
	}
	if (bestHeadroom === undefined) {
		if (!expired && snapshot.credits?.unlimited) {
			bestHeadroom = 1;
			limiter = "unlimited";
		} else {
			const unknown: Metric = { kind: "unknown", reason: "no applicable active windows" };
			return { metric: unknown, unpenalized: unknown, lastRoutedAt: state?.lastRoutedAt };
		}
	}
	const unpenalized: Metric = {
		kind: "measured",
		value: bestHeadroom,
		limiters: [limiter as string],
		...(basis ? { basis } : {}),
	};
	const metric: Metric = {
		kind: "measured",
		value: diversityScore(bestHeadroom, state, now, halfLifeMs),
		limiters: [limiter as string],
		...(basis ? { basis } : {}),
	};
	return { metric, unpenalized, lastRoutedAt: state?.lastRoutedAt };
}

/** Knowledge is ordered before numeric value: measured > unknown. */
function rank(metric: Metric): number {
	return quotaKindRank(metric.kind);
}

function compareMetric(a: Metric, b: Metric): number {
	return rank(b) - rank(a) || (a.kind === "measured" && b.kind === "measured" ? b.value - a.value : 0);
}

/** Positive-margin prompt hysteresis; exact zero disables even incumbent tie retention. */
function keepIncumbent(best: Metric, current: Metric, margin: number): boolean {
	if (rank(best) !== rank(current)) return rank(best) < rank(current);
	if (best.kind !== "measured" || current.kind !== "measured") return true;
	if (current.value === 0) return best.value === 0;
	const threshold = (1 + margin) * current.value;
	const d = 4 * Number.EPSILON;
	const error = d * (Math.abs(best.value) + Math.abs(threshold)) + d + (1 + margin) * d;
	return best.value - threshold <= error;
}

/** The scores a switch margin compared, with the threshold when both are measured. */
function marginBasis(best: QuotaScore, incumbent: QuotaScore, switchMargin: number): MarginBasis {
	const measured = best.kind === "measured" && incumbent.kind === "measured";
	return { incumbent, best, ...(measured ? { threshold: (1 + switchMargin) * incumbent.score } : {}) };
}

/**
 * Evaluate captured safety verdicts, sticky boundary, lex order and prompt hysteresis in that order. Returns the
 * serialized v1 `evaluation` plus what a `Decision` adds beside it: the `cause` and the chosen member's `score`
 * under the comparison that selected it (diagnostic only where chain order alone ranks). `cause` never says
 * `switched`: the caller knows the request's real previous model (`Router.decide`).
 */
export function evaluateDecision(
	policy: CompiledPolicy,
	members: readonly PolicyMember[],
	now: number,
	context: PolicyContext,
) {
	const isDiversity = policy.by[0]?.metric === "diversity-headroom";
	const halfLifeMs = policy.halfLifeMs ?? DEFAULT_HALF_LIFE_MS;
	const unpenalizedByModel = new Map<string, { metric: Metric; lastRoutedAt?: number }>();
	const rows = members.map((member) => {
		const snapshot = member.snapshot;
		const legacyScore = scoreQuota(member.ref, snapshot, now, member.fresh);
		let metric: Metric | undefined;
		if (policy.by[0]?.metric === "remaining") {
			metric = remainingMetric(member, policy.by[0].window, now);
		} else if (isDiversity) {
			const div = diversityMetrics(member, now, context.diversity, halfLifeMs);
			metric = div.metric;
			unpenalizedByModel.set(refKey(member.ref), { metric: div.unpenalized, lastRoutedAt: div.lastRoutedAt });
		}
		return {
			model: refKey(member.ref),
			index: member.index,
			filters: member.filters,
			eligible: member.filters.every(
				({ result }) => result.outcome === "pass" || (result.outcome === "unknown" && result.rule === "pass"),
			),
			snapshot: {
				status: snapshot?.status ?? "missing",
				ageMs: snapshot ? Math.max(0, now - snapshot.retrievedAt) : null,
				expiresAt: snapshot?.expiresAt ?? null,
				ttlMs: 300_000,
				graceMs: STALE_GRACE_MS,
				futureRetrieval: snapshot ? snapshot.retrievedAt > now : false,
			},
			windows: windows(member, now),
			legacyScore,
			tuple: metric
				? [metric, member.index]
				: policy.legacy === "balanced"
					? [legacyScore, member.index]
					: [member.index],
			metric,
		};
	});
	const eligible = rows.filter((row) => row.eligible);
	const incumbent = eligible.find((row) => row.model === context.previous);
	let selected: (typeof rows)[number] | undefined = eligible[0];
	let override = "none";
	let margin: MarginBasis | undefined;
	let ranking: Metric | undefined;
	if (policy.legacy) {
		const scores = eligible.map((row) => row.legacyScore);
		const held = context.reason === "user" && incumbent ? eligible.indexOf(incumbent) : undefined;
		const index = selectCandidate(scores, policy.legacy, held);
		selected = eligible[index];
		const best = selectCandidate(scores, policy.legacy);
		if (index === held && best !== held)
			margin = marginBasis(scores[best] as QuotaScore, scores[held] as QuotaScore, policy.switchMargin);
	} else if (policy.by[0]?.metric === "remaining" || isDiversity) {
		selected = [...eligible].sort(
			(a, b) => compareMetric(a.metric as Metric, b.metric as Metric) || a.index - b.index,
		)[0];
	}
	if (
		incumbent &&
		policy.stickiness !== "none" &&
		(context.reason === "continuation" ||
			(context.reason === "user" && policy.stickiness === "session") ||
			(context.reason === "direct" && policy.stickiness === "legacy-balanced"))
	) {
		selected = incumbent;
		override = "sticky";
	} else if (isDiversity && incumbent && context.reason === "user") {
		const incInfo = unpenalizedByModel.get(incumbent.model);
		const isWarm =
			policy.stickiness !== "none" &&
			incInfo?.lastRoutedAt !== undefined &&
			now - incInfo.lastRoutedAt < WARM_SESSION_MS;
		if (isWarm) {
			const bestUnpenalized = [...eligible].sort(
				(a, b) =>
					compareMetric(
						unpenalizedByModel.get(a.model)?.metric as Metric,
						unpenalizedByModel.get(b.model)?.metric as Metric,
					) || a.index - b.index,
			)[0] as (typeof eligible)[number];
			const bestMetric = unpenalizedByModel.get(bestUnpenalized.model)?.metric as Metric;
			if (policy.switchMargin > 0 && keepIncumbent(bestMetric, incInfo.metric, policy.switchMargin)) {
				if (bestUnpenalized !== incumbent)
					margin = marginBasis(metricScore(bestMetric), metricScore(incInfo.metric), policy.switchMargin);
				selected = incumbent;
				override = "hysteresis";
			} else {
				if (bestUnpenalized !== selected) override = "warm";
				selected = bestUnpenalized;
			}
			ranking = unpenalizedByModel.get(selected.model)?.metric;
		} else if (
			incumbent.metric &&
			selected?.metric &&
			policy.switchMargin > 0 &&
			keepIncumbent(selected.metric, incumbent.metric, policy.switchMargin)
		) {
			if (selected !== incumbent)
				margin = marginBasis(metricScore(selected.metric), metricScore(incumbent.metric), policy.switchMargin);
			selected = incumbent;
			override = "hysteresis";
		}
	} else if (
		!policy.legacy &&
		incumbent?.metric &&
		selected?.metric &&
		policy.switchMargin > 0 &&
		context.reason === "user" &&
		keepIncumbent(selected.metric, incumbent.metric, policy.switchMargin)
	) {
		if (selected !== incumbent)
			margin = marginBasis(metricScore(selected.metric), metricScore(incumbent.metric), policy.switchMargin);
		selected = incumbent;
		override = "hysteresis";
	}
	const rechecks = rows.flatMap((row) =>
		row.filters.flatMap(({ result }) =>
			result.outcome === "reject" && result.recheckAt !== undefined ? [result.recheckAt] : [],
		),
	);
	const evaluation = {
		version: 1 as const,
		policy,
		at: now,
		reason: context.reason,
		caller: context.caller ?? "unknown",
		forecast: false,
		previous: context.previous ?? null,
		override,
		tieBreak: "chain-index asc",
		members: rows,
		chosen: selected?.model ?? null,
		emptyReason: selected ? null : "no eligible members",
		recheckAt: rechecks.length ? Math.min(...rechecks) : null,
	};
	if (!selected) return { evaluation, cause: { kind: "exhausted" } as DecisionCause };
	const cause: DecisionCause =
		override === "sticky"
			? { kind: "kept", by: context.reason === "user" ? "session" : (context.reason as "continuation" | "direct") }
			: margin
				? { kind: "kept", by: "margin", ...margin }
				: { kind: "ranked-first" };
	const metric = ranking ?? selected.metric;
	return { evaluation, cause, score: metric ? metricScore(metric) : selected.legacyScore };
}

/** The serialized v1 evaluation alone: what `router:decision` entries and `/router explain` carry. */
export function evaluatePolicy(
	policy: CompiledPolicy,
	members: readonly PolicyMember[],
	now: number,
	context: PolicyContext,
) {
	return evaluateDecision(policy, members, now, context).evaluation;
}
export type PolicyEvaluation = ReturnType<typeof evaluatePolicy>;

/** Reuse the legacy display score shape without changing legacy serialized decisions. */
export function metricScore(metric: Metric): QuotaScore {
	if (metric.kind === "unknown") return { kind: "fallback", reason: metric.reason };
	return {
		kind: "measured",
		score: metric.value,
		window: metric.limiters.join(","),
		...(metric.basis ? { basis: metric.basis } : {}),
	};
}
