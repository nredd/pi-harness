/** Version 1's bounded, pure policy calculus. No I/O, clocks, randomness or observation mutation. */
import { type AffinitySpec, settle } from "./affinity.ts";
import type { Profile, Strategy } from "./config.ts";
import { DEFAULTS } from "./defaults.ts";
import type { DiversityState } from "./diversity.ts";
import { type ModelRef, refKey } from "./model-ref.ts";
import { type Observation, type SafetyFilter, toKnowledge } from "./observation.ts";
import {
	basisOf,
	PACE,
	type QuotaScore,
	type RankMetric,
	type Score,
	score,
	toQuotaScore,
	type WindowSelector,
} from "./selection.ts";
import { CACHE_TTL_MS, type UsageSnapshot } from "./usage.ts";
import { VIRTUAL_SNAPSHOT_TTL_MS } from "./virtual-usage.ts";

export type { AffinitySpec } from "./affinity.ts";
export type { FilterResult, SafetyFilter } from "./observation.ts";
export type { RankMetric, WindowSelector } from "./selection.ts";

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
type LexicographicPolicy = Extract<PolicyV1, { kind: "lexicographic" }>;

/** A chain member as a caller outside the router states it: a raw snapshot and a freshness verdict. */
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
	/** When `previous` last answered this session: what a warm span is measured from. Unknown counts as warm. */
	answeredAt?: number;
	/** When each attempt since that got no answer ended, oldest first: each carries the session's warmth on. */
	failedAt?: readonly number[];
	caller?: "interactive" | "subagent" | "background" | "unknown";
	/** Read-only snapshot of decaying dispatch heat per `quotaGroup`, for a spread metric. */
	diversity?: ReadonlyMap<string, DiversityState>;
	/** A transport retry is not a fresh allocation; confirmation is outside evaluation. */
}

/**
 * The one rule every `strategy` and `policy.kind` compiles to: what to rank by, and when to stay. `legacy` marks a
 * profile configured by `strategy`; only serialization reads it, never a choice.
 */
export interface PolicySpec {
	rank: RankMetric;
	affinity: AffinitySpec;
	legacy?: Strategy;
}

/** The policy expansion a v1 evaluation serializes (`toCompiledV1`): the shape persisted decisions already carry. */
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
/** The scores a margin compared: the best's and, when both are measured, the threshold. */
interface MarginBasis {
	best: QuotaScore;
	/** What `best` had to exceed to put the chosen member outside the band: `(1 + margin) * score + floor`. */
	threshold?: number;
}
/** A placement heat moved off the best: the chosen member's unspread score beside the best's. */
export type SpreadBasis = Required<MarginBasis> & { chosen: QuotaScore };

/**
 * Why a decision chose its model. Every score is the unspread `base`. `kept` by `margin` carries the incumbent's
 * and the best challenger's scores and, when both are measured, the `threshold` the challenger had to exceed.
 * `spread` is a placement inside the band that dispatch heat moved off the best, with both scores and the
 * threshold; `switched` carries the same when the model a session moved to was placed that way. JSON-safe.
 */
export type DecisionCause =
	| { kind: "ranked-first" }
	| ({ kind: "spread" } & SpreadBasis)
	| { kind: "kept"; by: "continuation" | "direct" | "session" }
	| ({ kind: "kept"; by: "margin"; incumbent: QuotaScore } & MarginBasis)
	| { kind: "switched"; spread?: SpreadBasis }
	| { kind: "exhausted" };

/** Both readings of one measured member under a spread metric: `value` is `base` times `factor`. */
export interface SpreadScore {
	value: number;
	base: number;
	factor: number;
}

/** What a decision publishes for one member: its unspread score, and both readings when its metric spreads. */
export interface PublishedScore {
	score: QuotaScore;
	spread?: SpreadScore;
}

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

const CHAIN: RankMetric = { kind: "chain" };
const KEEP = {
	none: [],
	continuation: ["continuation"],
	session: ["continuation", "user"],
	"legacy-balanced": ["continuation", "direct"],
} as const satisfies Record<CompiledPolicy["stickiness"], AffinitySpec["keep"]>;
const compiled = new WeakMap<Profile, PolicySpec>();
/** A v1 policy's margin, with the floor only a positive one has. */
const marginOf = (margin: number): Pick<AffinitySpec, "margin" | "floor"> =>
	margin > 0 ? { margin, floor: DEFAULTS.marginFloor } : { margin };
const isRemaining = (key: { metric: string }): key is Extract<OrderKey, { metric: "remaining" }> =>
	key.metric === "remaining";
const BY_CHAIN: OrderKey = { metric: "chain-index", direction: "asc" };
const BY_BINDING: OrderKey = { metric: "remaining", window: "binding", direction: "desc" };

/**
 * The `lexicographic` policy a `kind` stands for. `strict-priority` and `remaining-balanced` are aliases: other
 * names for `lexicographic` by chain index alone and by the binding `remaining`, with the knobs as written. A
 * `lexicographic` policy is returned as it is. Only compilation reads this: a config file is never rewritten, and
 * records and status keep the `kind` the profile was configured with.
 */
export function canonicalPolicy(policy: Exclude<PolicyV1, { kind: "diversity-balanced" }>): LexicographicPolicy {
	if (policy.kind === "lexicographic") return policy;
	if (policy.kind === "strict-priority") return { version: 1, kind: "lexicographic", by: [BY_CHAIN] };
	const { kind: _, ...knobs } = policy;
	return { ...knobs, kind: "lexicographic", by: [BY_BINDING, BY_CHAIN] };
}

/** Compile once per immutable loaded profile. */
export function compilePolicy(profile: Profile): PolicySpec {
	const cached = compiled.get(profile);
	if (cached) return cached;
	const policy = profile.policy;
	let result: PolicySpec;
	if (!policy) {
		const legacy = profile.strategy ?? "ordered";
		result =
			legacy === "balanced"
				? // No floor: a legacy margin keeps its bytes.
					{ legacy, rank: PACE, affinity: { keep: KEEP["legacy-balanced"], margin: DEFAULTS.legacyMargin } }
				: { legacy, rank: CHAIN, affinity: { keep: KEEP.continuation, margin: 0 } };
	} else if (policy.kind === "diversity-balanced") {
		const stickiness = policy.stickiness ?? "continuation";
		const halfLifeMs = policy.halfLifeMinutes !== undefined ? policy.halfLifeMinutes * 60_000 : DEFAULTS.halfLifeMs;
		result = {
			rank: { kind: "pace", cap: DEFAULTS.headroomCap, spread: { halfLifeMs } },
			affinity: {
				keep: KEEP[stickiness],
				...marginOf(policy.switchMargin ?? DEFAULTS.switchMargin),
				warmMs: DEFAULTS.warmSessionMs,
			},
		};
	} else {
		// One rule under three names: an alias compiles as the `lexicographic` policy it stands for.
		const { by, stickiness, switchMargin } = canonicalPolicy(policy);
		// Only a leading `remaining` key ranks; the parser admits it nowhere else.
		const window = by.slice(0, 1).find(isRemaining)?.window;
		const rank: RankMetric = window === undefined ? CHAIN : { kind: "remaining", window };
		result = {
			rank,
			affinity: {
				keep: KEEP[stickiness ?? (rank.kind === "remaining" ? "continuation" : "none")],
				...marginOf(switchMargin ?? 0),
			},
		};
	}
	compiled.set(profile, result);
	return result;
}

/** Half-life of the dispatch heat `spec` reads; undefined when its metric has no spread and records none. */
export function heatHalfLife(spec: PolicySpec): number | undefined {
	return spec.rank.kind === "pace" ? spec.rank.spread?.halfLifeMs : undefined;
}

/** The serialized policy expansion of `spec`, byte-compatible with every persisted v1 evaluation. */
export function toCompiledV1(spec: PolicySpec): CompiledPolicy {
	const { rank, affinity, legacy } = spec;
	const { keep } = affinity;
	const lead: CompiledPolicy["by"] =
		rank.kind === "remaining"
			? [{ metric: "remaining", window: rank.window, direction: "desc" }]
			: rank.kind === "pace"
				? [{ metric: rank.spread ? "diversity-headroom" : "legacy-reset-headroom", direction: "desc" }]
				: [];
	return {
		version: 1,
		...(legacy ? { legacy } : {}),
		by: [...lead, { metric: "chain-index", direction: "asc" }],
		stickiness: keep.includes("user")
			? "session"
			: keep.includes("direct")
				? "legacy-balanced"
				: keep.length
					? "continuation"
					: "none",
		switchMargin: affinity.margin,
		...(rank.kind === "pace" && rank.spread ? { halfLifeMs: rank.spread.halfLifeMs } : {}),
	};
}

/**
 * The `PolicySpec` a serialized policy expansion stands for, with today's defaults for what it never recorded (the
 * headroom cap, the margin floor and the warm span): what re-evaluates a persisted evaluation, or a hand-stated one.
 */
export function fromCompiledV1(policy: CompiledPolicy): PolicySpec {
	const { legacy, stickiness, halfLifeMs = DEFAULTS.halfLifeMs } = policy;
	const lead = policy.by[0];
	const spread = lead?.metric === "diversity-headroom";
	const rank: RankMetric = spread
		? { kind: "pace", cap: DEFAULTS.headroomCap, spread: { halfLifeMs } }
		: lead?.metric === "legacy-reset-headroom"
			? PACE
			: lead && isRemaining(lead)
				? { kind: "remaining", window: lead.window }
				: CHAIN;
	return {
		...(legacy ? { legacy } : {}),
		rank,
		affinity: {
			keep: KEEP[stickiness],
			...(legacy ? { margin: policy.switchMargin } : marginOf(policy.switchMargin)),
			...(spread ? { warmMs: DEFAULTS.warmSessionMs } : {}),
		},
	};
}

/** The serialized v1 metric of a score, read by `value` or by the unspread `base`. */
function toMetric(scored: Score, by: "value" | "base" = "value"): Metric {
	if (scored.kind === "unknown") return scored;
	const basis = basisOf(scored.measurement);
	return { kind: "measured", value: scored[by], limiters: scored.limiter, ...(basis ? { basis } : {}) };
}

/** The serialized `remaining` metric of one hand-stated member. Kept for tests and callers holding a raw snapshot. */
export function remainingMetric(member: PolicyMember, selector: WindowSelector, now: number): Metric {
	const knowledge = toKnowledge(member.snapshot, member.ref.id, now, member.fresh);
	return toMetric(score({ kind: "remaining", window: selector }, knowledge, now));
}

/**
 * Evaluate one observation under one `PolicySpec`: captured safety verdicts, then `settle`, which keeps the
 * previous model or places the request inside the band of the best. Every member is scored by the one `score`.
 * Returns the serialized v1 `evaluation` plus what a `Decision` adds beside it: the `cause`, every member's
 * published score in observation order (`scores`) and the chosen member's (`score`). A published score is the
 * unspread `base` the margin and the band compared (diagnostic only where chain order alone ranks). `cause` never
 * says `switched`: the caller knows the request's real previous model (`Router.decide`).
 */
export function evaluateObservation(spec: PolicySpec, observation: Observation, context: PolicyContext) {
	const { at: now, members } = observation;
	const { rank, affinity } = spec;
	// A chain or uncapped unspread pace shows the diagnostic pace score; any other metric serializes its own.
	const spreads = rank.kind === "pace" && !!rank.spread;
	const own = rank.kind === "remaining" || (rank.kind === "pace" && (rank.cap !== undefined || spreads));
	const entries = members.map((member) => {
		const { knowledge } = member;
		const { reading, windows } = knowledge;
		const pace = score(PACE, knowledge, now);
		const scored = own
			? score(rank, knowledge, now, context.diversity?.get(member.quotaGroup ?? member.ref.provider))
			: pace;
		// Serialized for byte compatibility: the pace score as `legacyScore`, the ranked one as `metric`.
		const legacyScore = toQuotaScore(pace, knowledge.staleMs);
		const metric = own ? toMetric(scored) : undefined;
		const row = {
			model: refKey(member.ref),
			index: member.index,
			filters: member.filters,
			eligible: member.filters.every(
				({ result }) => result.outcome === "pass" || (result.outcome === "unknown" && result.rule === "pass"),
			),
			snapshot: {
				status: reading?.status ?? "missing",
				ageMs: reading ? Math.max(0, now - reading.retrievedAt) : null,
				expiresAt: reading?.expiresAt ?? null,
				ttlMs: reading?.local ? VIRTUAL_SNAPSHOT_TTL_MS : CACHE_TTL_MS,
				graceMs: DEFAULTS.staleGraceMs,
				futureRetrieval: reading ? reading.retrievedAt > now : false,
			},
			// Inactive and invalid evidence is listed too.
			windows: windows.map((window) => ({
				name: window.name,
				scope: window.scope,
				usedPercent: window.used,
				remaining: window.used === null ? null : 1 - Math.min(window.used, 100) / 100,
				resetAt: window.resetAt,
				durationMs: window.durationMs,
				active: window.active,
			})),
			legacyScore,
			tuple: metric ? [metric, member.index] : rank.kind === "pace" ? [legacyScore, member.index] : [member.index],
			metric,
		};
		return { row, scored };
	});
	type Entry = (typeof entries)[number];
	/** The legacy shape of an entry's unspread score. */
	const quota = (entry: Entry): QuotaScore =>
		own ? metricScore(toMetric(entry.scored, "base")) : entry.row.legacyScore;
	/** The best's score and what it had to exceed to put `entry` outside the band, when both are measured. */
	const basis = (entry: Entry, best: Entry): MarginBasis => {
		const [held, top] = [quota(entry), quota(best)];
		const measured = held.kind === "measured" && top.kind === "measured";
		return {
			best: top,
			...(measured ? { threshold: (1 + affinity.margin) * held.score + (affinity.floor ?? 0) } : {}),
		};
	};
	const eligible = entries.filter(({ row }) => row.eligible);
	const settled = settle(
		affinity,
		eligible,
		eligible.find(({ row }) => row.model === context.previous),
		{ reason: context.reason, at: now, answeredAt: context.answeredAt, failedAt: context.failedAt },
		rank.kind === "chain",
	);
	const selected = settled?.chosen;
	const moved = settled !== undefined && settled.chosen !== settled.best;
	let override = "none";
	let cause: DecisionCause = { kind: "ranked-first" };
	if (!settled) cause = { kind: "exhausted" };
	else if (settled.by === "kept-by-rule") {
		override = "sticky";
		cause = { kind: "kept", by: context.reason === "user" ? "session" : (context.reason as "continuation" | "direct") };
	} else if (settled.by === "kept-in-band") {
		// A legacy evaluation never named its margin.
		if (!spec.legacy) override = "hysteresis";
		if (moved)
			cause = { kind: "kept", by: "margin", incumbent: quota(settled.chosen), ...basis(settled.chosen, settled.best) };
	} else if (moved) {
		// Only heat reorders the band, and only measured members share one with a measured best.
		override = "spread";
		const placed = basis(settled.chosen, settled.best) as Required<MarginBasis>;
		cause = { kind: "spread", chosen: quota(settled.chosen), ...placed };
	}
	const rows = entries.map(({ row }) => row);
	const rechecks = rows.flatMap((row) =>
		row.filters.flatMap(({ result }) =>
			result.outcome === "reject" && result.recheckAt !== undefined ? [result.recheckAt] : [],
		),
	);
	const evaluation = {
		version: 1 as const,
		policy: toCompiledV1(spec),
		at: now,
		reason: context.reason,
		caller: context.caller ?? "unknown",
		forecast: false,
		previous: context.previous ?? null,
		override,
		tieBreak: "chain-index asc",
		members: rows,
		chosen: selected?.row.model ?? null,
		emptyReason: selected ? null : "no eligible members",
		recheckAt: rechecks.length ? Math.min(...rechecks) : null,
	};
	const scores = entries.map((entry): PublishedScore => {
		const { scored } = entry;
		return {
			score: quota(entry),
			...(spreads && scored.kind === "measured"
				? { spread: { value: scored.value, base: scored.base, factor: scored.spread } }
				: {}),
		};
	});
	return { evaluation, cause, ...(selected ? { score: quota(selected) } : {}), scores };
}

/**
 * `evaluateObservation` of hand-stated members, each projected by `toKnowledge` at `now`, under a `PolicySpec` or
 * the serialized expansion of one.
 */
export function evaluateDecision(
	policy: PolicySpec | CompiledPolicy,
	members: readonly PolicyMember[],
	now: number,
	context: PolicyContext,
) {
	const spec = "rank" in policy ? policy : fromCompiledV1(policy);
	const observed = members.map(({ snapshot, fresh, ...member }) => ({
		...member,
		knowledge: toKnowledge(snapshot, member.ref.id, now, fresh),
	}));
	return evaluateObservation(spec, { at: now, members: observed }, context);
}

/** The serialized v1 evaluation alone: what `router:decision` entries and `/router explain` carry. */
export function evaluatePolicy(
	policy: PolicySpec | CompiledPolicy,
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
