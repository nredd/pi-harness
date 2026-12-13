/**
 * Chain routing for the `router/<profile>` virtual models.
 *
 * Eligibility never touches the network: a chain entry is skipped when a
 * confirmed exhaustion mark covers it, or when cached usage already shows its
 * window exhausted. Stale or missing usage fails open. The only network read
 * is `confirm`, after a quota-looking failure: the host's evidence chain (a
 * fresh usage read, then the failure itself, see `evidence.ts`) decides whether
 * anything is marked.
 */

import type { Api, AssistantMessage, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { type ChainEntry, type Exhaustion, type Profile, ROUTER_PROVIDER } from "./config.ts";
import type { EvidenceDecision } from "./evidence.ts";
import { type ExhaustionTracker, PROVIDER_DENIED } from "./exhaustion.ts";
import { classify, PROVIDER_BLOCKED } from "./failure.ts";
import { type ModelRef, parseRef, refKey, sameModel } from "./model-ref.ts";
import {
	compilePolicy,
	evaluatePolicy,
	metricScore,
	type PolicyContext,
	type PolicyEvaluation,
	type PolicyMember,
	type SafetyFilter,
} from "./policy.ts";
import { formatScore, type QuotaScore } from "./selection.ts";
import { COLLECTOR_EVIDENCE, isFreshReading, type UsageDecision, type UsageSnapshot } from "./usage.ts";

/**
 * Failure text worth confirming: rate limits and 429s (which upstream retries)
 * plus the terminal quota, billing, payment and subscription-limit errors
 * upstream's `retry.ts` deliberately does not retry. Only confirming evidence
 * acts on it, so over-matching costs one cached request and a classification.
 */
const QUOTA_ERROR_PATTERN =
	/\b429\b|\b402\b|quota|rate.?limit|too many requests|usage.?limit|(?:weekly|5[- ]hour|five[- ]hour|session) limit|billing|out of budget|extra.?usage|available balance|UsageLimitError|subscription_sharing_usage_limit_exceeded|RESOURCE_EXHAUSTED|credits?[ _](?:depleted|exhausted)|payment[ _]required|(?:no|insufficient)[ _](?:prepayment )?credits?\b|insufficient (?:balance|funds)|credit balance is too low/i;

/** Failure classes whose text itself says a quota window is exhausted, not merely throttled or ambiguous. */
const EXHAUSTION_CLASSES: readonly string[] = ["billing", "daily", "rolling", "hinted"];

/** Whether an assistant error could be subscription quota. */
export function isQuotaError(message: Pick<AssistantMessage, "stopReason" | "errorMessage">): boolean {
	return message.stopReason === "error" && QUOTA_ERROR_PATTERN.test(message.errorMessage ?? "");
}

/** Whether the failure text itself reports an exhausted quota window (a weak, plain-429 or per-minute match does not). */
export function hasExhaustionSignal(
	message: Pick<AssistantMessage, "stopReason" | "errorMessage" | "timestamp">,
): boolean {
	return isQuotaError(message) && EXHAUSTION_CLASSES.includes(classify(message.errorMessage, message.timestamp).class);
}

/** Whether `env`'s requester still owns its selection. Hosts without a guard are always current. */
function isCurrent(env: RouteEnv): boolean {
	try {
		env.assertCurrent?.();
		return true;
	} catch {
		return false;
	}
}

/** A failed stream with output cannot be transparently replayed without duplicating visible output. */
export function hasPartialOutput(message: Pick<AssistantMessage, "content">): boolean {
	return message.content.some(
		(part) => part.type === "toolCall" || (part.type === "text" ? part.text.length > 0 : part.thinking.length > 0),
	);
}

/** What the router needs from the host. `ExtensionContext` provides it in production. */
export interface RouteEnv {
	/**
	 * Reject a stale requester after shared asynchronous confirmation, before any route decision
	 * and before an inferred mark is committed.
	 */
	assertCurrent?(): void;
	/** The physical model for a chain entry, or undefined when unknown or without credentials. */
	resolve(entry: ChainEntry): Model<Api> | undefined;
	/**
	 * Confirming evidence for the failure at `notBefore`: a block decision, or undefined when
	 * nothing confirms it. `failed` is the failed message, for failure-inferred evidence.
	 * Must not reject.
	 */
	refresh(
		model: ModelRef,
		signal: AbortSignal | undefined,
		notBefore: number,
		failed?: Pick<AssistantMessage, "errorMessage" | "stopReason" | "timestamp">,
	): Promise<EvidenceDecision | undefined>;
}

/** The slice of `UsageService` routing depends on. */
export interface UsageDecider {
	stopReads?(provider: string): void;
	decisionFor(model: ModelRef): UsageDecision;
	/** Observe cached clock corrections without evaluating cached admission. */
	observeResets(provider: string): void;
	/** Cached only. Unknown collectors remain usable fallback candidates. */
	peek?(provider: string): UsageSnapshot | undefined;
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

/** Eligible candidates, including the diagnostics used by selection. */
export interface Candidate {
	entry: ChainEntry;
	model: Model<Api>;
	score: QuotaScore;
	/** Age of the cached snapshot the score came from; absent when there was none. */
	ageMs?: number;
}

/** Why one routing pick happened: what each candidate scored on what data. JSON-safe. */
export interface RouteDecision {
	at: number;
	profile: string;
	strategy: "ordered" | "balanced" | "strict-priority" | "remaining-balanced" | "lexicographic";
	/** Opt-in v1 trace; absent from every legacy decision. */
	version?: 1;
	evaluation?: PolicyEvaluation;
	reason: ModelRouteRequest["reason"];
	/** `provider/id` of the chosen entry. */
	chosen: string;
	candidates: { model: string; quota: QuotaScore; ageMs?: number }[];
	/** Entries skipped as ineligible, with the reason. */
	blocked: { model: string; reason: string }[];
}

/** Outcome of `Router.pick`, shared by route, recovery, admission and status. */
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

/** Multi-line, human-readable form of a decision for `/router status`. */
export function formatDecision(decision: RouteDecision): string {
	const lines = [
		`${isoSeconds(decision.at)} router/${decision.profile} ${decision.reason} -> ${decision.chosen} (${decision.strategy})`,
	];
	for (const c of decision.candidates) {
		const age = c.ageMs === undefined ? "no data" : `data ${Math.floor(c.ageMs / 60_000)}m old`;
		lines.push(`    ${c.model}: ${formatScore(c.quota)}, ${age}`);
	}
	for (const b of decision.blocked) lines.push(`    ${b.model}: ${b.reason}`);
	return lines.join("\n");
}

/** Reply to a pi-subagents admission request (`router:rpc:admit`). */
export interface Admission {
	ok: boolean;
	/** The physical model the dispatch would start on. */
	resolvedModel?: string;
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

/** Stateless over requests; all quota state lives in the shared tracker and usage cache. */
export class Router {
	constructor(
		private readonly usage: UsageDecider,
		private readonly tracker: ExhaustionTracker,
		private readonly now: () => number = Date.now,
		/** Called once per scored pick (not sticky continuations or same-model retries). */
		private readonly onDecision?: (decision: RouteDecision) => void,
	) {}

	/** Latch a terminal denial before any more requests can reach this provider. */
	denyProvider(provider: string): boolean {
		const first = this.tracker.deny(provider);
		this.usage.stopReads?.(provider);
		return first;
	}

	/** Why `model` is blocked, or undefined when it is eligible. */
	blockedBy(model: ModelRef): { reason: string; resetAt?: number } | undefined {
		if (this.tracker.isDenied(model.provider)) return { reason: PROVIDER_DENIED };
		const rejection = this.quotaFilters(model).find(({ result }) => result.outcome === "reject")?.result;
		return rejection?.outcome === "reject" ? { reason: rejection.reason, resetAt: rejection.recheckAt } : undefined;
	}

	/** Shared capture for admission, legacy affinity and policy selection, in historical dependency order. */
	private quotaFilters(model: ModelRef): SafetyFilter[] {
		const mark = this.tracker.blocking(model);
		const confirmed: SafetyFilter = {
			name: "confirmed-quota",
			result: mark
				? {
						outcome: "reject",
						reason: `${mark.window} exhausted, ${mark.resetKnown ? "resets" : "backing off until"} ${isoSeconds(mark.until)}`,
						recheckAt: mark.until,
					}
				: { outcome: "pass" },
		};
		if (mark) {
			this.usage.observeResets(model.provider);
			return [
				confirmed,
				{
					name: "cached-exhaustion",
					result: { outcome: "unknown", reason: "not evaluated after confirmed block", rule: "reject" },
				},
			];
		}
		const decision = this.usage.decisionFor(model);
		return [
			confirmed,
			{
				name: "cached-exhaustion",
				result: decision.block
					? { outcome: "reject", reason: `${decision.window ?? "quota"} exhausted`, recheckAt: decision.resetAt }
					: { outcome: "pass" },
			},
		];
	}

	/** Registry-independent terminal boundary for both cold and warm admission. */
	admitDenial(ref: string, profiles: ReadonlyMap<string, Profile>): Admission | undefined {
		const parsed = parseRef(ref);
		if (!parsed) return undefined;
		if (parsed.provider !== ROUTER_PROVIDER)
			return this.tracker.isDenied(parsed.provider) ? { ok: false, wait: false } : undefined;
		const profile = profiles.get(parsed.id);
		return profile?.chain.length && profile.chain.every((entry) => this.tracker.isDenied(entry.provider))
			? { ok: false, wait: false }
			: undefined;
	}

	/**
	 * Admission for a dispatch on `ref` ("provider/id"). A physical model is
	 * refused only while blocked; one we know nothing about is not ours to veto.
	 * A `router/<profile>` is refused only when some entry is quota-blocked and
	 * none is eligible: a chain unusable for config or credential reasons is
	 * admitted, so the child fails with the real cause instead of a bogus
	 * "quota exhausted, unknown reset".
	 */
	admit(ref: string, profiles: ReadonlyMap<string, Profile>, env: RouteEnv): Admission {
		const denied = this.admitDenial(ref, profiles);
		if (denied) return denied;
		const parsed = parseRef(ref);
		if (!parsed) return { ok: true };
		const { provider, id } = parsed;
		if (provider === ROUTER_PROVIDER) {
			const profile = profiles.get(id);
			if (!profile) return { ok: true };
			const picked = this.pick(profile, env);
			if (picked.ok) return { ok: true, resolvedModel: refKey(picked.entry) };
			if (!picked.blocked.some((item) => item.quota || item.terminal)) return { ok: true };
			return { ok: false, resetAt: picked.resetAt, wait: canWait(profile.exhaustion, picked.resetAt, this.now()) };
		}
		const blocked = this.blockedBy({ provider, id });
		if (!blocked) return { ok: true, resolvedModel: ref };
		return { ok: false, resetAt: blocked.resetAt, wait: canWait(undefined, blocked.resetAt, this.now()) };
	}

	/** Cached-only selection; balanced user prompts may supply an eligible incumbent. */
	pick(profile: Profile, env: RouteEnv, incumbent?: ModelRef, context: PolicyContext = { reason: "user" }): PickResult {
		const blocked: Ineligible[] = [];
		const candidates: Candidate[] = [];
		const members: PolicyMember[] = [];
		const now = this.now();
		for (const [index, entry] of profile.chain.entries()) {
			const filters: SafetyFilter[] = [];
			const member: PolicyMember = { ref: entry, index, filters, fresh: false };
			members.push(member);
			if (this.tracker.isDenied(entry.provider)) {
				filters.push({ name: "provider-denied", result: { outcome: "reject", reason: PROVIDER_BLOCKED } });
				blocked.push({ entry, reason: PROVIDER_BLOCKED, quota: false, terminal: true });
				continue;
			}
			if (profile.policy) member.snapshot = this.usage.peek?.(entry.provider);
			const model = env.resolve(entry);
			filters.push({
				name: "registered-authenticated",
				result: model
					? { outcome: "pass" }
					: { outcome: "reject", reason: "not available (unknown model or no credentials)" },
			});
			if (!model) {
				blocked.push({ entry, reason: "not available (unknown model or no credentials)", quota: false });
				for (const name of ["confirmed-quota", "cached-exhaustion"] as const)
					filters.push({
						name,
						result: { outcome: "unknown", reason: "not evaluated after registry rejection", rule: "reject" },
					});
				continue;
			}
			// Preserve historical resolve -> tracker -> usage -> peek ordering and each dependency's clock.
			filters.push(...this.quotaFilters(model));
			const rejection = filters.find(({ result }) => result.outcome === "reject")?.result;
			if (rejection?.outcome === "reject")
				blocked.push({ entry, reason: rejection.reason, resetAt: rejection.recheckAt, quota: true });
			else {
				const snapshot = profile.policy ? member.snapshot : this.usage.peek?.(model.provider);
				member.snapshot = snapshot;
				candidates.push({
					entry,
					model,
					score: { kind: "fallback", reason: "not scored" },
					...(snapshot ? { ageMs: Math.max(0, now - snapshot.retrievedAt) } : {}),
				});
			}
		}
		for (const member of members) {
			member.fresh = member.snapshot ? isFreshReading(member.snapshot, now) : false;
		}
		const evaluation = evaluatePolicy(compilePolicy(profile), members, now, {
			...context,
			previous: incumbent ? refKey(incumbent) : context.previous,
		});
		for (const candidate of candidates) {
			const row = evaluation.members.find(
				(item) => item.model === refKey(candidate.entry),
			) as PolicyEvaluation["members"][number];
			candidate.score = row.metric ? metricScore(row.metric) : row.legacyScore;
		}
		const selected = candidates.find((candidate) => refKey(candidate.entry) === evaluation.chosen);
		if (selected) return { ok: true, entry: selected.entry, model: selected.model, candidates, blocked, evaluation };
		const resets = blocked.flatMap((item) => (item.resetAt === undefined ? [] : [item.resetAt]));
		return { ok: false, blocked, resetAt: resets.length ? Math.min(...resets) : undefined, evaluation };
	}

	/** Cached-only fresh-dispatch forecast. Never records a decision or mutates affinity. */
	explain(profile: Profile, env: RouteEnv): PolicyEvaluation {
		const picked = this.pick(profile, env, undefined, { reason: "direct" });
		if (profile.policy) return { ...picked.evaluation, forecast: true };
		// Blocked members did not need a peek on the compatibility-sensitive selection path.
		const members = picked.evaluation.members.map((row) => {
			const provider = (profile.chain[row.index] as ChainEntry).provider;
			const snapshot = this.tracker.isDenied(provider) ? undefined : this.usage.peek?.(provider);
			return {
				ref: profile.chain[row.index] as ChainEntry,
				index: row.index,
				filters: row.filters,
				snapshot,
				fresh: snapshot ? isFreshReading(snapshot, picked.evaluation.at) : false,
			};
		});
		return {
			...evaluatePolicy(compilePolicy(profile), members, picked.evaluation.at, { reason: "direct" }),
			forecast: true,
		};
	}

	/**
	 * Evidence for the failure of `model` at `failedAt` (the failure's timestamp);
	 * marks and returns true only when it shows `model` blocked. A failed, stale,
	 * or cancelled read confirms nothing, and nothing is marked after cancellation.
	 */
	async confirm(
		model: Model<Api>,
		env: RouteEnv,
		signal: AbortSignal | undefined,
		failedAt: number,
		failed?: Pick<AssistantMessage, "errorMessage" | "stopReason" | "timestamp">,
	): Promise<boolean> {
		if (this.tracker.isDenied(model.provider)) return false;
		const decision = await env.refresh(model, signal, failedAt, failed);
		if (
			!decision?.block ||
			signal?.aborted ||
			decision[COLLECTOR_EVIDENCE]?.aborted ||
			this.tracker.isDenied(model.provider)
		)
			return false;
		// C9 applies to inferred marks only: an inferred mark comes from this requester's failure, so
		// it is committed only while the requester's selection is still current, checked right before
		// the write. A read-confirmed mark is shared provider state and is written regardless of selection
		// currency; an aborted signal writes neither kind (the guard above).
		if (decision.evidence !== undefined && !isCurrent(env)) return false;
		return this.tracker.record(model, decision) !== undefined;
	}

	/** Latch and refuse a provider denial, and refuse a provider already latched; otherwise return. */
	private refuseDenied(failed: NonNullable<ModelRouteRequest["failed"]>): void {
		const { provider } = failed.model;
		if (
			failed.message.stopReason === "error" &&
			classify(failed.message.errorMessage, failed.message.timestamp).class === "provider-denied"
		) {
			const first = this.denyProvider(provider);
			throw new Error(first ? PROVIDER_DENIED : PROVIDER_BLOCKED);
		}
		if (this.tracker.isDenied(provider)) throw new Error(PROVIDER_BLOCKED);
	}

	/**
	 * A retry whose requester is unknown can only keep the model that failed. This returns it, after the abort and denial
	 * checks, without reading any usage, evidence or cached quota and without picking: a fresh pick would be a silent
	 * substitution and would evaluate quota that belongs to another credential domain. A failed model outside `profile`
	 * has nothing to keep and is refused. A failure whose own text carries an explicit exhaustion signal (billing, a daily
	 * or rolling window, a retry hint) and that already emitted output is refused too, standing in for the confirmation
	 * that cannot run here: visible output is not replayed on a model the message says is exhausted. Weak matches, plain
	 * 429s and per-minute throttles are not refused: unconfirmed, they replay on the same model as they always did.
	 * Callers pass retries that carry a failed model; one without it is an ordinary route.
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
		if (hasExhaustionSignal(failed.message) && hasPartialOutput(failed.message))
			throw new Error(PARTIAL_REPLAY_REFUSED);
		return this.toRoute(entry, failed.model, request.thinkingLevel);
	}

	/**
	 * Route one request (see `ModelRouteReason`):
	 * - ordered `user`, `direct`: first eligible entry
	 * - balanced `user`: score eligible entries with incumbent hysteresis
	 * - `continuation`, balanced `direct`: keep eligible `previous`, otherwise select
	 * - `retry`: confirmed quota reselects an eligible entry; anything else retries the failed model
	 */
	async route(
		profile: Profile,
		request: ModelRouteRequest,
		env: RouteEnv,
		onDecision = this.onDecision,
	): Promise<ModelRoute> {
		request.signal?.throwIfAborted();
		env.assertCurrent?.();
		const { reason, previous, failed } = request;
		if (reason === "retry" && failed) {
			const { provider } = failed.model;
			this.refuseDenied(failed);
			const entry = profile.chain.find((item) => sameModel(item, failed.model));
			if (entry) {
				const confirmed =
					isQuotaError(failed.message) &&
					(await this.confirm(failed.model, env, request.signal, failed.message.timestamp, failed.message));
				request.signal?.throwIfAborted();
				env.assertCurrent?.();
				if (this.tracker.isDenied(provider)) throw new Error(PROVIDER_BLOCKED);
				if (!confirmed) {
					if (profile.policy) {
						const picked = this.pick(profile, env, undefined, { reason, retryUnconfirmed: refKey(entry) });
						this.recordPolicy(profile.id, profile.policy.kind, reason, picked.evaluation, onDecision);
					}
					return this.toRoute(entry, failed.model, request.thinkingLevel);
				}
				if (hasPartialOutput(failed.message)) {
					throw new Error(PARTIAL_REPLAY_REFUSED);
				}
			}
		}
		if (
			!profile.policy &&
			(reason === "continuation" || (reason === "direct" && profile.strategy === "balanced")) &&
			previous
		) {
			const entry = profile.chain.find((item) => sameModel(item, previous.model));
			if (entry && !this.blockedBy(previous.model)) {
				const model = env.resolve(entry);
				if (model) return this.toRoute(entry, model, request.thinkingLevel);
			}
		}
		const picked = this.pick(
			profile,
			env,
			reason === "user" && profile.strategy === "balanced" ? previous?.model : undefined,
			profile.policy ? { reason, previous: previous ? refKey(previous.model) : undefined } : { reason: "user" },
		);
		if (!picked.ok) throw new ChainExhaustedError(profile.id, picked.blocked, picked.resetAt);
		if (profile.policy) this.recordPolicy(profile.id, profile.policy.kind, reason, picked.evaluation, onDecision);
		else
			onDecision?.({
				at: this.now(),
				profile: profile.id,
				strategy: profile.strategy ?? "ordered",
				reason,
				chosen: refKey(picked.entry),
				candidates: picked.candidates.map((c) => ({
					model: refKey(c.entry),
					quota: c.score,
					...(c.ageMs === undefined ? {} : { ageMs: c.ageMs }),
				})),
				blocked: picked.blocked.map((b) => ({ model: refKey(b.entry), reason: b.reason })),
			});
		return this.toRoute(picked.entry, picked.model, request.thinkingLevel);
	}

	private recordPolicy(
		profile: string,
		kind: NonNullable<Profile["policy"]>["kind"],
		reason: ModelRouteRequest["reason"],
		evaluation: PolicyEvaluation,
		record: ((decision: RouteDecision) => void) | undefined,
	): void {
		record?.({
			at: evaluation.at,
			profile,
			strategy: kind,
			reason,
			chosen: evaluation.chosen as string,
			version: 1,
			evaluation,
			candidates: evaluation.members
				.filter((row) => row.eligible)
				.map((row) => ({
					model: row.model,
					quota: row.metric ? metricScore(row.metric) : row.legacyScore,
					...(row.snapshot.ageMs === null ? {} : { ageMs: row.snapshot.ageMs }),
				})),
			blocked: evaluation.members
				.filter((row) => !row.eligible)
				.map((row) => ({
					model: row.model,
					reason: row.filters.flatMap(({ result }) => (result.outcome === "reject" ? [result.reason] : [])).join("; "),
				})),
		});
	}

	private toRoute(entry: ChainEntry, model: Model<Api>, selected: ModelThinkingLevel): ModelRoute {
		return { model, thinkingLevel: entry.thinking ?? selected };
	}
}
