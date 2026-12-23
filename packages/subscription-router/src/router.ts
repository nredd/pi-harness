/**
 * Chain routing for the `router/<profile>` virtual models.
 *
 * Eligibility never touches the network: a chain entry is skipped when its
 * provider is denied, when an allowance clamp covers its quota group, or when
 * cached usage already shows a blocking window full. Missing usage fails open,
 * and so does stale usage without a known reset still ahead. Retries never
 * confirm evidence (cuts R2-R4, D3): the extension keeps the failed model via
 * `retain`.
 */

import type { Api, AssistantMessage, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { type ChainEntry, type Exhaustion, type Profile, ROUTER_PROVIDER } from "./config.ts";
import type { DiversityQueue } from "./diversity.ts";
import { type AllowanceCooldown, PROVIDER_DENIED, type ProviderDenialLatch } from "./exhaustion.ts";
import { isProviderDenied, PROVIDER_BLOCKED } from "./failure.ts";
import { type ModelRef, parseAdmitRef, refKey, sameModel } from "./model-ref.ts";
import {
	type FilterResult,
	type MemberObservation,
	type Observation,
	type SafetyFilter,
	toKnowledge,
} from "./observation.ts";
import {
	compilePolicy,
	type DecisionCause,
	evaluateObservation,
	heatHalfLife,
	type PolicyContext,
	type PolicyEvaluation,
	type PublishedScore,
	type SpreadScore,
} from "./policy.ts";
import type { QuotaScore } from "./selection.ts";
import { isFreshReading, type UsageDecision, type UsageSnapshot } from "./usage.ts";

/**
 * Failure text worth confirming: rate limits and 429s (which upstream retries)
 * plus the terminal quota, billing, payment and subscription-limit errors
 * upstream's `retry.ts` deliberately does not retry. Only confirming evidence
 * acts on it, so over-matching costs one cached request and a classification.
 */
const QUOTA_ERROR_PATTERN =
	/\b429\b|\b402\b|quota|rate.?limit|too many requests|usage.?limit|(?:weekly|5[- ]hour|five[- ]hour|session) limit|billing|out of budget|extra.?usage|available balance|UsageLimitError|subscription_sharing_usage_limit_exceeded|RESOURCE_EXHAUSTED|credits?[ _](?:depleted|exhausted)|payment[ _]required|(?:no|insufficient)[ _](?:prepayment )?credits?\b|insufficient (?:balance|funds)|credit balance is too low/i;

/** Whether an assistant error could be subscription quota. */
export function isQuotaError(message: Pick<AssistantMessage, "stopReason" | "errorMessage">): boolean {
	return message.stopReason === "error" && QUOTA_ERROR_PATTERN.test(message.errorMessage ?? "");
}

/** A failed stream with output cannot be transparently replayed without duplicating visible output. */
export function hasPartialOutput(message: Pick<AssistantMessage, "content">): boolean {
	return message.content.some(
		(part) => part.type === "toolCall" || (part.type === "text" ? part.text.length > 0 : part.thinking.length > 0),
	);
}

/** What the router needs from the host. `ExtensionContext` provides it in production. */
export interface RouteEnv {
	/** The physical model for a chain entry, or undefined when unknown or without credentials. */
	resolve(entry: ChainEntry): Model<Api> | undefined;
	/** True when `model` uses an active subscription OAuth credential. */
	isSubscriptionOAuth?(model: Model<Api>): boolean;
	/** Canonical quota group for `model`; defaults to `model.provider`. */
	quotaGroup?(model: Model<Api>): string;
}

/**
 * The slice of `UsageService` routing depends on. A decision passes `at`, the one instant it captured, to every
 * read, so the reader judges resets and freshness there instead of reading a clock of its own.
 */
export interface UsageDecider {
	stopReads?(provider: string): void;
	/** `snapshot` is always absent here: the reader judges its own cached reading for `model`. */
	decisionFor(model: ModelRef, snapshot?: undefined, at?: number): UsageDecision;
	/** Cached only. Unknown collectors remain usable fallback candidates. */
	peek?(provider: string, at?: number): UsageSnapshot | undefined;
}

/** Why a chain entry is not eligible right now. */
export interface Ineligible {
	entry: ChainEntry;
	reason: string;
	resetAt?: number;
	/** Blocked by exhausted quota, as opposed to unknown or missing credentials. */
	quota: boolean;
	terminal?: true;
}

/**
 * ISO time without milliseconds. Upstream's retry classifier matches a bare
 * `500`/`502`/`503` anywhere in an error, so `...:03.500Z` would turn a routing
 * failure into automatic retries.
 */
export function isoSeconds(ms: number): string {
	return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Why a quota failure that already emitted output is not retried. */
export const PARTIAL_REPLAY_REFUSED = "subscription-router: refusing to replay a partial response; retry explicitly.";

/** Why a requesterless retry that names no failed model is refused rather than routed. */
export const RETRY_TARGET_UNKNOWN =
	"subscription-router: refusing a retry with no identified failed model; no other model is substituted. Retry explicitly.";

/** Eligible candidates, including the diagnostics used by selection. */
export interface Candidate {
	entry: ChainEntry;
	model: Model<Api>;
	/** The unspread score the margin and the band compared. */
	score: QuotaScore;
	/** Both readings of a measured score under a spread metric. */
	spread?: SpreadScore;
	/** Age of the cached snapshot the score came from; absent when there was none. */
	ageMs?: number;
}

/**
 * The `router:decision` record: what was chosen, why (`cause`), and what each candidate scored on what data.
 * JSON-safe, and everything `formatDecision` prints.
 */
export interface RouteDecision {
	at: number;
	profile: string;
	strategy: "ordered" | "balanced" | "strict-priority" | "remaining-balanced" | "diversity-balanced" | "lexicographic";
	/** Opt-in v1 trace; absent from every legacy decision. */
	version?: 1;
	evaluation?: PolicyEvaluation;
	reason: ModelRouteRequest["reason"];
	/** `provider/id` of the chosen entry. */
	chosen: string;
	/** Each unspread score; empty when the previous model was kept without scoring. */
	candidates: { model: string; quota: QuotaScore; spread?: SpreadScore; ageMs?: number }[];
	/** Entries skipped as ineligible, with the reason. */
	blocked: { model: string; reason: string }[];
	cause: DecisionCause;
}

/** Outcome of `Router.pick`: the scoring stage of `Router.decide`, in the shape the legacy oracle pins. */
export type PickResult =
	| {
			ok: true;
			entry: ChainEntry;
			model: Model<Api>;
			candidates: Candidate[];
			blocked: Ineligible[];
			evaluation: PolicyEvaluation;
	  }
	| { ok: false; blocked: Ineligible[]; resetAt?: number; evaluation: PolicyEvaluation };

/** A session's response clocks: what its warmth is measured from (`isWarm`, `affinity.ts`). */
export interface ResponseClocks {
	/** When the last successful response ended. Unknown counts as warm. */
	answeredAt?: number;
	/** When each response since that failed or was aborted ended, oldest first. */
	failedAt?: readonly number[];
}

/** The model that last answered a session, and its response clocks if the caller knows them. */
export interface PreviousResponse extends ModelRef, ResponseClocks {}

/** The request a `Decision` answers. No `previous` is a fresh dispatch. */
export interface DecisionRequest {
	reason: Exclude<ModelRouteRequest["reason"], "retry">;
	previous?: PreviousResponse;
}

/**
 * The latest successful response in `messages` (the one `ModelRouteRequest.previous` names, and the last moment
 * its provider's prompt cache was written) with the session's clocks: when it ended, and when each failed or
 * aborted response after it ended. A message that never recorded its duration counts from its start. Undefined
 * when no response succeeded.
 */
export function lastAnswer(
	messages: readonly { role: string }[],
): (Required<ResponseClocks> & { message: AssistantMessage }) | undefined {
	const failedAt: number[] = [];
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index] as AssistantMessage | { role: "other" };
		if (message.role !== "assistant") continue;
		const endedAt = message.timestamp + (message.durationMs ?? 0);
		if (message.stopReason !== "error" && message.stopReason !== "aborted")
			return { message, answeredAt: endedAt, failedAt };
		failedAt.unshift(endedAt);
	}
	return undefined;
}

/** What `/router status`, `/router explain`, admission and the tier preview ask: a new session's first prompt. */
const FRESH_DISPATCH: DecisionRequest = { reason: "user" };

/**
 * One routing decision for one observation and one request. `Router.decide` computes it once; `route`, the
 * session forecast, `/router status`, `/router explain`, `admit` and the tier preview all read it and compute
 * nothing of their own. Holds resolved models, so it is not JSON-safe: `toLegacyDecision` and `toEvaluationV1`
 * serialize it, and `explain.ts` renders it.
 */
export interface Decision {
	profile: string;
	strategy: RouteDecision["strategy"];
	reason: DecisionRequest["reason"];
	/** `provider/id` of the request's previous model. */
	previous?: string;
	/** Absent when every chain entry is blocked. */
	chosen?: { entry: ChainEntry; model: Model<Api> };
	cause: DecisionCause;
	/**
	 * The chosen model's unspread score, as `candidates` and the `cause` carry it. Absent when exhausted or kept
	 * unscored.
	 */
	score?: QuotaScore;
	candidates: Candidate[];
	blocked: Ineligible[];
	/** Earliest known reset among `blocked` when exhausted. */
	resetAt?: number;
	/** Absent only when a legacy profile kept an eligible previous model without scoring. */
	evaluation?: PolicyEvaluation;
}

/** A decision that chose a model: the only kind that is recorded. */
export type ChosenDecision = Decision & Required<Pick<Decision, "chosen">>;

/** A decision that scored its chain and chose a model. */
export type ScoredDecision = ChosenDecision & Required<Pick<Decision, "evaluation">>;

/**
 * The `router:decision` record of a decision that chose a model: the keys every persisted entry carries, then its
 * `cause`. A v1 policy is stamped with its evaluation time and embeds the evaluation; a legacy strategy, scored or
 * kept without scoring, reads `now` instead.
 */
export function toLegacyDecision(decision: ChosenDecision, now: () => number): RouteDecision {
	const { evaluation, profile, strategy, reason, cause } = decision;
	const chosen = refKey(decision.chosen.entry);
	const candidates = decision.candidates.map((c) => ({
		model: refKey(c.entry),
		quota: c.score,
		...(c.spread ? { spread: c.spread } : {}),
		...(c.ageMs === undefined ? {} : { ageMs: c.ageMs }),
	}));
	if (!evaluation || evaluation.policy.legacy)
		return {
			at: now(),
			profile,
			strategy,
			reason,
			chosen,
			candidates,
			blocked: decision.blocked.map((b) => ({ model: refKey(b.entry), reason: b.reason })),
			cause,
		};
	return {
		at: evaluation.at,
		profile,
		strategy,
		reason,
		chosen,
		version: 1,
		evaluation,
		candidates,
		blocked: evaluation.members
			.filter((row) => !row.eligible)
			.map((row) => ({
				model: row.model,
				reason: row.filters.flatMap(({ result }) => (result.outcome === "reject" ? [result.reason] : [])).join("; "),
			})),
		cause,
	};
}

/** The `/router explain` JSON: a v1 evaluation plus the `cause` of the decision it came from. */
export type Explanation = PolicyEvaluation & { cause: DecisionCause };

/**
 * The `/router explain` JSON of a fresh-dispatch decision: the v1 evaluation it has always printed, marked as a
 * forecast with the `direct` reason explain reported before decisions were shared, then the decision's `cause`.
 */
export function toEvaluationV1(decision: Pick<ScoredDecision, "evaluation" | "cause">): Explanation {
	return { ...decision.evaluation, reason: "direct", forecast: true, cause: decision.cause };
}

/** Reply to a pi-subagents admission request (`router:rpc:admit`). */
export interface Admission {
	ok: boolean;
	/** The physical model the dispatch would start on. */
	resolvedModel?: string;
	/** A session pin requires launching this exact physical model, not the requested alias. */
	binding?: true;
	thinking?: ModelThinkingLevel;
	refusal?: string;
	/** Earliest known reset when refused. */
	resetAt?: number;
	/**
	 * When refused: true if the caller may park the dispatch until `resetAt`
	 * (the profile's `exhaustionPolicy` is "wait", a reset is known, and it is
	 * within `maxWaitMinutes`). False means fail now.
	 */
	wait?: boolean;
}

/** Thrown when every chain entry is blocked. Carries the earliest known reset. */
export class ChainExhaustedError extends Error {
	constructor(
		readonly profile: string,
		readonly blocked: Ineligible[],
		readonly resetAt: number | undefined,
	) {
		const when = resetAt === undefined ? "an unknown time" : isoSeconds(resetAt);
		const detail = blocked.map((item) => `${refKey(item.entry)}: ${item.reason}`).join("; ");
		super(`router/${profile}: every model is unavailable (${detail}). Earliest reset ${when}.`);
		this.name = "ChainExhaustedError";
	}
}

/** Whether a refused dispatch may park until `resetAt` under `exhaustion` (default: wait, no limit). */
export function canWait(exhaustion: Exhaustion | undefined, resetAt: number | undefined, now: number): boolean {
	if (resetAt === undefined || exhaustion?.policy === "fail") return false;
	return exhaustion?.maxWaitMs === undefined || resetAt - now <= exhaustion.maxWaitMs;
}

/** The first rejecting verdict among `filters`, if any. */
function rejection(filters: readonly SafetyFilter[]): Extract<FilterResult, { outcome: "reject" }> | undefined {
	for (const { result } of filters) if (result.outcome === "reject") return result;
	return undefined;
}

/** Stateless over requests; all quota state lives in the shared tracker and usage cache. */
export class Router {
	constructor(
		private readonly usage: UsageDecider,
		private readonly tracker: ProviderDenialLatch,
		private readonly now: () => number = Date.now,
		/** Called once per routed decision, kept or scored (not same-model retries). */
		private readonly onDecision?: (decision: RouteDecision) => void,
		private readonly cooldowns?: AllowanceCooldown,
		private readonly diversity?: DiversityQueue,
	) {}

	/** Latch a terminal denial before any more requests can reach this provider. */
	denyProvider(provider: string): boolean {
		const first = this.tracker.deny(provider);
		this.usage.stopReads?.(provider);
		return first;
	}

	/**
	 * Why `model` is blocked, or undefined when it is eligible: the quota verdicts `observe` captures for a chain
	 * member, for one physical model. `at` is the caller's clock read when it already has one.
	 */
	blockedBy(model: ModelRef, env?: RouteEnv, at = this.now()): { reason: string; resetAt?: number } | undefined {
		if (this.tracker.isDenied(model.provider)) return { reason: PROVIDER_DENIED };
		let cooldown: { resetAt?: number } | undefined;
		if (this.cooldowns) {
			const resolved = env?.resolve(model);
			if (resolved && env?.isSubscriptionOAuth?.(resolved) === true) {
				const group = env.quotaGroup?.(resolved) ?? model.provider;
				cooldown = this.cooldowns.blocking(group, at);
			}
		}
		const rejected = rejection(this.quotaFilters(model, at, cooldown));
		return rejected && { reason: rejected.reason, resetAt: rejected.recheckAt };
	}

	/**
	 * Shared capture for admission, legacy affinity and policy selection, in historical dependency order. `at` is the
	 * decision's instant: the usage verdict is judged there, not at a later clock read.
	 */
	private quotaFilters(model: ModelRef, at: number, cooldown?: { resetAt?: number }): SafetyFilter[] {
		const decision = this.usage.decisionFor(model, undefined, at);
		return [
			{
				name: "confirmed-quota",
				result: cooldown
					? { outcome: "reject", reason: "allowance exhausted", recheckAt: cooldown.resetAt }
					: { outcome: "pass" },
			},
			{
				name: "cached-exhaustion",
				result: decision.block
					? { outcome: "reject", reason: `${decision.window ?? "quota"} exhausted`, recheckAt: decision.resetAt }
					: { outcome: "pass" },
			},
		];
	}

	/** A strict-priority PolicySpec over exactly one member, with the usual observation and safety filters. */
	admitPin(tier: string, pin: string, profile: Profile | undefined, env: RouteEnv): Admission {
		const refuse = (reason: string): Admission => ({
			ok: false,
			wait: false,
			refusal: `Pinned tier @${tier} -> ${pin}: ${reason}.`,
		});
		const entry = profile?.chain.find((member) => refKey(member) === pin);
		if (!profile || !entry) return refuse("not in the available chain");
		const decision = this.decide({ ...profile, chain: [entry], policy: { version: 1, kind: "strict-priority" } }, env);
		if (!decision.chosen) return refuse(decision.blocked[0]?.reason ?? "no eligible model");
		return { ok: true, resolvedModel: pin, binding: true, ...(entry.thinking && { thinking: entry.thinking }) };
	}

	/** Registry-independent terminal boundary for both cold and warm admission. */
	admitDenial(ref: string, profiles: ReadonlyMap<string, Profile>): Admission | undefined {
		const parsed = parseAdmitRef(ref);
		if (!parsed) return undefined;
		if (parsed.provider !== ROUTER_PROVIDER)
			return this.tracker.isDenied(parsed.provider) ? { ok: false, wait: false } : undefined;
		const profile = profiles.get(parsed.id);
		return profile?.chain.length && profile.chain.every((entry) => this.tracker.isDenied(entry.provider))
			? { ok: false, wait: false }
			: undefined;
	}

	/**
	 * Admission for a dispatch on `ref` ("provider/id", "router/<profile>", or "@<profile>").
	 * A physical model is refused only while blocked; one we know nothing about is not ours to veto.
	 * A `router/<profile>` is refused only when some entry is quota-blocked and
	 * none is eligible: a chain unusable for config or credential reasons is
	 * admitted, so the child fails with the real cause instead of a bogus
	 * "quota exhausted, unknown reset".
	 */
	admit(ref: string, profiles: ReadonlyMap<string, Profile>, env: RouteEnv): Admission {
		const denied = this.admitDenial(ref, profiles);
		if (denied) return denied;
		const parsed = parseAdmitRef(ref);
		if (!parsed) return { ok: true };
		const { provider, id } = parsed;
		if (provider === ROUTER_PROVIDER) {
			const profile = profiles.get(id);
			if (!profile) return { ok: true };
			const at = this.now();
			const decision = this.decide(profile, env, FRESH_DISPATCH, at);
			if (decision.chosen) return { ok: true, resolvedModel: refKey(decision.chosen.entry) };
			if (!decision.blocked.some((item) => item.quota || item.terminal)) return { ok: true };
			return { ok: false, resetAt: decision.resetAt, wait: canWait(profile.exhaustion, decision.resetAt, at) };
		}
		const at = this.now();
		const blocked = this.blockedBy({ provider, id }, env, at);
		if (!blocked) return { ok: true, resolvedModel: ref };
		return { ok: false, resetAt: blocked.resetAt, wait: canWait(undefined, blocked.resetAt, at) };
	}

	/**
	 * Cached-only scoring stage of `decide`; balanced user prompts may supply an eligible incumbent. Consumers read
	 * `decide`: this stays public as the result the legacy oracle compares.
	 */
	pick(profile: Profile, env: RouteEnv, incumbent?: ModelRef, context: PolicyContext = { reason: "user" }): PickResult {
		return this.evaluate(profile, this.observe(profile, env), incumbent, context).picked;
	}

	/**
	 * The only impure read of a decision: one clock read (`at`, or the caller's), then every chain entry's denial,
	 * registry, cooldown and cached-usage state in the dependency order the differential test pins, each judged at
	 * `at`. Everything a decision derives afterwards, it derives from this record. A legacy profile reads the usage
	 * of a member only once it can still choose it; `every` reads it for each undenied member, as a v1 policy does,
	 * so `/router explain` can show the members it cannot choose. Their verdicts are captured either way.
	 */
	observe(profile: Profile, env: RouteEnv, at = this.now(), { every = false }: { every?: boolean } = {}): Observation {
		const captured = profile.chain.map((entry, index) => {
			const filters: SafetyFilter[] = [];
			const member: Omit<MemberObservation, "knowledge"> & { snapshot?: UsageSnapshot } = {
				ref: entry,
				index,
				filters,
			};
			if (this.tracker.isDenied(entry.provider)) {
				filters.push({ name: "provider-denied", result: { outcome: "reject", reason: PROVIDER_BLOCKED } });
				return member;
			}
			const all = profile.policy !== undefined || every;
			if (all) member.snapshot = this.usage.peek?.(entry.provider, at);
			const model = env.resolve(entry);
			if (!model) {
				filters.push({
					name: "registered-authenticated",
					result: { outcome: "reject", reason: "not available (unknown model or no credentials)" },
				});
				for (const name of ["confirmed-quota", "cached-exhaustion"] as const)
					filters.push({
						name,
						result: { outcome: "unknown", reason: "not evaluated after registry rejection", rule: "reject" },
					});
				return member;
			}
			member.model = model;
			filters.push({ name: "registered-authenticated", result: { outcome: "pass" } });
			// Preserve historical resolve -> tracker -> usage -> peek ordering.
			const group = env.quotaGroup?.(model) ?? model.provider;
			if (env.quotaGroup) member.quotaGroup = group;
			const subOAuth = env.isSubscriptionOAuth?.(model) === true;
			const cooldown = subOAuth ? this.cooldowns?.blocking(group, at) : undefined;
			filters.push(...this.quotaFilters(model, at, cooldown));
			// A legacy profile reads usage only for a member it can still choose.
			if (!all && !rejection(filters)) member.snapshot = this.usage.peek?.(model.provider, at);
			return member;
		});
		// Freshness is observed once per member, after every dependency has been read.
		return {
			at,
			members: captured.map(({ snapshot, ...member }) => ({
				...member,
				knowledge: toKnowledge(snapshot, member.ref.id, at, snapshot ? isFreshReading(snapshot, at) : false),
			})),
		};
	}

	/** One policy evaluation of one observation, in the result shapes `pick` and `decide` return. */
	private evaluate(
		profile: Profile,
		observation: Observation,
		incumbent: ModelRef | undefined,
		context: PolicyContext,
	): { picked: PickResult; cause: DecisionCause; score?: QuotaScore } {
		const { at: now, members } = observation;
		const blocked: Ineligible[] = [];
		const open: (Omit<Candidate, "score"> & { position: number })[] = [];
		for (const [position, member] of members.entries()) {
			const entry = profile.chain[member.index] as ChainEntry;
			const rejected = rejection(member.filters);
			const { reading } = member.knowledge;
			if (!rejected)
				open.push({
					position,
					entry,
					// Only a resolved model passes every filter.
					model: member.model as Model<Api>,
					...(reading ? { ageMs: Math.max(0, now - reading.retrievedAt) } : {}),
				});
			else if (member.filters[0]?.name === "provider-denied")
				blocked.push({ entry, reason: rejected.reason, quota: false, terminal: true });
			else if (!member.model) blocked.push({ entry, reason: rejected.reason, quota: false });
			else blocked.push({ entry, reason: rejected.reason, resetAt: rejected.recheckAt, quota: true });
		}
		const compiled = compilePolicy(profile);
		const halfLifeMs = heatHalfLife(compiled);
		const diversity =
			context.diversity ?? (halfLifeMs === undefined ? undefined : this.diversity?.snapshot(now, halfLifeMs));
		const { evaluation, cause, score, scores } = evaluateObservation(compiled, observation, {
			...context,
			...(diversity ? { diversity } : {}),
			previous: incumbent ? refKey(incumbent) : context.previous,
		});
		// Each candidate publishes the evaluation's score, never a second computation.
		const candidates = open.map(({ position, entry, model, ...age }): Candidate => {
			const published = scores[position] as PublishedScore;
			return { entry, model, ...published, ...age };
		});
		const selected = candidates.find((candidate) => refKey(candidate.entry) === evaluation.chosen);
		if (selected)
			return {
				picked: { ok: true, entry: selected.entry, model: selected.model, candidates, blocked, evaluation },
				cause,
				score,
			};
		const resets = blocked.flatMap((item) => (item.resetAt === undefined ? [] : [item.resetAt]));
		return {
			picked: { ok: false, blocked, resetAt: resets.length ? Math.min(...resets) : undefined, evaluation },
			cause,
		};
	}

	/**
	 * The one routing decision for `request` (default: a fresh dispatch) on cached data. Never records, never writes
	 * heat (only `commit` does) and never throws for exhaustion: consumers act on the record. Legacy continuations
	 * and balanced direct calls keep an eligible `previous` without scoring, so the pinned dependency call order
	 * holds: that shortcut is the one keep outside `settle`. Reads the clock once (`at`, or the caller's read) for the
	 * shortcut and the observation alike. `every` is `observe`'s: it fills in the rows of members that are not
	 * eligible and changes nothing else, since no ineligible member is scored against, kept or chosen.
	 */
	decide(
		profile: Profile,
		env: RouteEnv,
		request: DecisionRequest = FRESH_DISPATCH,
		at = this.now(),
		options: { every?: boolean } = {},
	): Decision {
		const { reason, previous } = request;
		const base = {
			profile: profile.id,
			strategy: profile.policy?.kind ?? profile.strategy ?? "ordered",
			reason,
			...(previous ? { previous: refKey(previous) } : {}),
		};
		if (
			!profile.policy &&
			(reason === "continuation" || (reason === "direct" && profile.strategy === "balanced")) &&
			previous
		) {
			const entry = profile.chain.find((item) => sameModel(item, previous));
			if (entry && !this.blockedBy(previous, env, at)) {
				const model = env.resolve(entry);
				if (model)
					return {
						...base,
						chosen: { entry, model },
						cause: { kind: "kept", by: reason },
						candidates: [],
						blocked: [],
					};
			}
		}
		const { picked, cause, score } = this.evaluate(
			profile,
			this.observe(profile, env, at, options),
			reason === "user" && profile.strategy === "balanced" ? previous : undefined,
			// A legacy evaluation is told the request's reason, and its previous model only through the incumbent.
			profile.policy
				? {
						reason,
						previous: previous ? refKey(previous) : undefined,
						answeredAt: previous?.answeredAt,
						failedAt: previous?.failedAt,
					}
				: { reason },
		);
		const { blocked, evaluation } = picked;
		if (!picked.ok)
			return {
				...base,
				cause,
				candidates: [],
				blocked,
				...(picked.resetAt === undefined ? {} : { resetAt: picked.resetAt }),
				evaluation,
			};
		// Only the request knows the real previous model: a legacy evaluation is not told it.
		const moved = previous !== undefined && !sameModel(picked.entry, previous);
		let said = cause;
		if (moved && cause.kind === "ranked-first") said = { kind: "switched" };
		if (moved && cause.kind === "spread") {
			const { kind: _, ...spread } = cause;
			said = { kind: "switched", spread };
		}
		return {
			...base,
			chosen: { entry: picked.entry, model: picked.model },
			cause: said,
			score,
			candidates: picked.candidates,
			blocked,
			evaluation,
		};
	}

	/**
	 * Cached-only fresh-dispatch forecast: the serialized `decide`, evaluated once. Never records a decision or
	 * mutates affinity. It observes every undenied member's usage, so a legacy profile's blocked members show their
	 * windows: the one read no other consumer makes, and one that cannot move the choice.
	 */
	explain(profile: Profile, env: RouteEnv): Explanation {
		// A fresh dispatch has no previous model, so it is always scored.
		const decision = this.decide(profile, env, FRESH_DISPATCH, this.now(), { every: true });
		return toEvaluationV1(decision as Decision & Pick<ScoredDecision, "evaluation">);
	}

	/** Latch and refuse a provider denial, and refuse a provider already latched; otherwise return. */
	private refuseDenied(failed: NonNullable<ModelRouteRequest["failed"]>): void {
		const { provider } = failed.model;
		if (failed.message.stopReason === "error" && isProviderDenied(failed.message.errorMessage)) {
			const first = this.denyProvider(provider);
			throw new Error(first ? PROVIDER_DENIED : PROVIDER_BLOCKED);
		}
		if (this.tracker.isDenied(provider)) throw new Error(PROVIDER_BLOCKED);
	}

	/**
	 * Retry route for a request with no provable requester (cuts R2-R4, #1720): keep the model that failed, never
	 * pick. Reads no usage, evidence or cached quota (which credential the request used is unknown, so nothing is
	 * confirmed or marked) and records no decision. A denial is latched and refused, a latched provider is refused, a
	 * failed model outside `profile` has nothing to keep and is refused, and a quota failure that already emitted
	 * output is refused, since it cannot be confirmed here and visible output is not replayed.
	 * Callers pass retries that carry a failed model.
	 */
	retain(
		profile: Profile,
		failed: NonNullable<ModelRouteRequest["failed"]>,
		request: Pick<ModelRouteRequest, "signal" | "thinkingLevel">,
	): ModelRoute {
		request.signal?.throwIfAborted();
		this.refuseDenied(failed);
		const entry = profile.chain.find((item) => sameModel(item, failed.model));
		if (!entry)
			throw new Error(
				`subscription-router: retry refused, failed model ${refKey(failed.model)} is not in profile '${profile.id}'`,
			);
		if (isQuotaError(failed.message) && hasPartialOutput(failed.message)) throw new Error(PARTIAL_REPLAY_REFUSED);
		return this.toRoute(entry, failed.model, request.thinkingLevel);
	}

	/**
	 * Route one request (see `ModelRouteReason`):
	 * - ordered `user`, `direct`: first eligible entry
	 * - balanced `user`: score eligible entries with incumbent hysteresis
	 * - `continuation`, balanced `direct`: keep eligible `previous`, otherwise select
	 * - `retry`: retain the failed model or refuse the request
	 */
	async route(
		profile: Profile,
		request: ModelRouteRequest,
		env: RouteEnv,
		onDecision = this.onDecision,
	): Promise<ModelRoute> {
		request.signal?.throwIfAborted();
		if (request.reason === "retry") {
			if (!request.failed) throw new Error(RETRY_TARGET_UNKNOWN);
			return this.retain(profile, request.failed, request);
		}
		return this.routeSelection(profile, { ...request, reason: request.reason }, env, onDecision);
	}

	/**
	 * Record one placement on `group` as dispatch heat, at the half-life `profile`'s policy reads (the default for a
	 * physical model admitted without one). The only heat write: `route` commits a new or moved session, portable
	 * admission the child it admits, and nothing else calls it.
	 */
	commit(profile: Profile | undefined, group: string, at: number): void {
		this.diversity?.record(group, at, profile ? heatHalfLife(compilePolicy(profile)) : undefined);
	}

	private routeSelection(
		profile: Profile,
		request: Omit<ModelRouteRequest, "reason"> & { reason: Exclude<ModelRouteRequest["reason"], "retry"> },
		env: RouteEnv,
		onDecision: typeof this.onDecision,
	): ModelRoute {
		const { reason, previous } = request;
		const { provider, id } = previous?.model ?? {};
		let answered: PreviousResponse | undefined;
		if (provider && id) {
			const { answeredAt, failedAt } = lastAnswer(request.messages) ?? {};
			answered = { provider, id, answeredAt, failedAt };
		}
		const decision = this.decide(profile, env, { reason, previous: answered });
		const { chosen, evaluation } = decision;
		if (!chosen) throw new ChainExhaustedError(profile.id, decision.blocked, decision.resetAt);
		// The optional call keeps a legacy record's clock read off routes nobody records.
		const record = (): void => onDecision?.(toLegacyDecision({ ...decision, chosen }, this.now));
		// Kept without scoring: recorded with its cause, and no heat.
		if (!evaluation) {
			record();
			return this.toRoute(chosen.entry, chosen.model, request.thinkingLevel);
		}
		// A session that stays adds no heat; a continuation forced off its model is not a placement either.
		if (reason !== "continuation" && (!previous || !sameModel(chosen.entry, previous.model)))
			this.commit(profile, env.quotaGroup?.(chosen.model) ?? chosen.entry.provider, evaluation.at);
		record();
		return this.toRoute(chosen.entry, chosen.model, request.thinkingLevel);
	}

	private toRoute(entry: ChainEntry, model: Model<Api>, selected: ModelThinkingLevel): ModelRoute {
		return { model, thinkingLevel: entry.thinking ?? selected };
	}
}
