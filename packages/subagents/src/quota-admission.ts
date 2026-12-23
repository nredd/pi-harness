/**
 * quota-admission.ts — ask a subscription router whether a dispatch may start.
 *
 * Quota tracking lives in a separate extension (nredd/pi-subscription-router),
 * reached over `pi.events` with the same envelope as `cross-extension-rpc.ts`:
 * emit `router:rpc:admit` `{ requestId, model, refresh?, portable? }`, reply on
 * `router:rpc:admit:reply:<requestId>` as `{ success, data?: { ok, resolvedModel?, resetAt?, waitMs?, wait? } }` (`resolvedModel` labels the admitted physical model; `waitMs` carries the relative wait budget).
 *
 * An optional `router:rpc:admit:pin:<requestId>` acknowledgement `{ tier, model }`
 * names the pin without granting admission. It makes a timeout fail closed.
 * An acknowledged pin also requires an exact binding in any successful reply.
 * Without an acknowledgement, no router, a slow router, a malformed reply or
 * a router error admits the dispatch. Virtual models still route inside
 * the child. Restricted children fall back to the available physical members
 * in preview order. This applies to fresh dispatches, a live-wait fire and a
 * spent-wait revalidation (`floored: false`).
 * Only the revalidation of a persisted quota park after a restart
 * (`floored: true`) deliberately does not: an admit (or no answer) there never
 * starts the job while its saved target is still ahead; see `SubagentScheduler`.
 */

import { nanoid } from "nanoid";
import { type Clock, realClock } from "./clock.ts";
import { THINKING_LEVELS, type TierAdmission } from "./model-tiers.ts";

export const ADMIT_CHANNEL = "router:rpc:admit";

/**
 * How long to wait for a cached reply. The router answers from cached state within
 * the same macrotask, so this only bounds the cost when no router is installed.
 */
const ADMIT_TIMEOUT_MS = 100;

/**
 * How long to wait when revalidating a persisted quota park with `refresh: true`.
 * Exceeds the router's 20-second usage-read cap so warm-up finishes before deciding.
 */
export const ADMIT_REFRESH_TIMEOUT_MS = 25_000;

/** Minimal `pi.events` surface. */
export interface AdmissionEvents {
	emit(channel: string, data: unknown): void;
	on(channel: string, handler: (data: unknown) => void): () => void;
}

/** A dispatch the router refused, with the earliest known reset (epoch ms). */
export interface QuotaBlock {
	model: string;
	/** A pinned-tier refusal names the exact model and reason instead of assuming quota exhaustion. */
	refusal?: string;
	resetAt?: number;
	/** Relative wait budget in milliseconds until `resetAt`, when supplied by the router. */
	waitMs?: number;
	/**
	 * False when the router's exhaustion policy says fail now instead of parking.
	 * Absent (an older router) means the dispatch may park until `resetAt`.
	 */
	wait?: boolean;
}

/** When and how long a refused dispatch parks; both include `QUOTA_RESTART_GRACE_MS`. */
export interface ParkPlan {
	/** Epoch ms the parked job is scheduled to start at: the reset plus the restart grace (the persisted one-shot timestamp). */
	startAt: number;
	/** Relative wait in ms for arming a live timer against elapsed time, so a wall rollback cannot stretch it. */
	waitMs: number;
}

/**
 * The validated park for a refused dispatch, or undefined when it cannot wait: `wait: false`,
 * no reset, or a reset already past. Prefers the router's relative `waitMs` over `resetAt - now`.
 */
export function parkPlan(block: QuotaBlock, now: number): ParkPlan | undefined {
	if (block.resetAt === undefined || block.wait === false) return undefined;
	const waitMs = block.waitMs ?? block.resetAt - now;
	if (waitMs <= 0) return undefined;
	return { startAt: block.resetAt + QUOTA_RESTART_GRACE_MS, waitMs: waitMs + QUOTA_RESTART_GRACE_MS };
}

/** `provider/id` for a model, the key the router expects. */
export function modelRef(model: { provider: string; id: string }): string {
	return `${model.provider}/${model.id}`;
}

/** Per-request admission settings. */
export interface AdmissionOptions {
	clock?: Clock;
	signal?: AbortSignal;
	/** Ask the router to warm its usage cache first; waits up to `ADMIT_REFRESH_TIMEOUT_MS`. */
	refresh?: boolean;
	/** Restrict a router tier to providers a child can load without extensions. */
	portable?: boolean;
}

/**
 * Resolve to the block when the router refuses `model`, else undefined. Undefined also covers
 * "no signal" (fail-open): callers revalidating a persisted park must not treat it as proof of quota.
 */
export async function checkAdmission(
	events: AdmissionEvents,
	model: string,
	options: AdmissionOptions = {},
): Promise<QuotaBlock | undefined> {
	return (await admissionOutcome(events, model, options)).block;
}

/** Retain the physical admission label and whether the router supplied a signal. */
export function admissionOutcome(
	events: AdmissionEvents,
	model: string,
	{ clock = realClock, signal, refresh = false, portable = false }: AdmissionOptions = {},
): Promise<TierAdmission> {
	if (signal?.aborted) return Promise.reject(new DOMException("Admission cancelled", "AbortError"));
	const effectiveTimeout = refresh ? ADMIT_REFRESH_TIMEOUT_MS : ADMIT_TIMEOUT_MS;
	const requestId = nanoid();
	return new Promise((resolve, reject) => {
		// Every step is idempotent and a promise settles once, so no `done` latch is needed.
		const cleanup = () => {
			timer.cancel();
			unsubscribe();
			unsubscribePin();
			signal?.removeEventListener("abort", abort);
		};
		const abort = () => {
			cleanup();
			reject(new DOMException("Admission cancelled", "AbortError"));
		};
		const finish = (outcome: TierAdmission) => {
			cleanup();
			resolve(outcome);
		};
		let pin: { tier: string; model: string } | undefined;
		const unsubscribePin = events.on(`${ADMIT_CHANNEL}:pin:${requestId}`, (raw) => {
			const ack = raw as { tier?: unknown; model?: unknown } | undefined;
			if (typeof ack?.tier === "string" && typeof ack.model === "string" && model === `router/${ack.tier}`)
				pin = { tier: ack.tier, model: ack.model };
		});
		const noDecision = (reason: string): TierAdmission =>
			pin
				? {
						quotaSignal: true,
						block: { model, wait: false, refusal: `Pinned tier @${pin.tier} -> ${pin.model}: ${reason}.` },
					}
				: { quotaSignal: false };
		const unsubscribe = events.on(`${ADMIT_CHANNEL}:reply:${requestId}`, (raw) => {
			const reply = raw as
				| {
						success?: unknown;
						data?: {
							ok?: unknown;
							resolvedModel?: unknown;
							binding?: unknown;
							thinking?: TierAdmission["thinking"];
							refusal?: unknown;
							resetAt?: unknown;
							waitMs?: unknown;
							wait?: unknown;
						};
				  }
				| undefined;
			if (reply?.success !== true || typeof reply.data?.ok !== "boolean")
				return finish(noDecision("no valid admission reply"));
			if (reply.data.ok && pin && (reply.data.binding !== true || reply.data.resolvedModel !== pin.model))
				return finish(noDecision("admission did not bind the pinned model"));
			if (reply.data.ok)
				return finish({
					quotaSignal: true,
					resolvedModel: typeof reply.data.resolvedModel === "string" ? reply.data.resolvedModel : undefined,
					...(reply.data.binding === true && {
						binding: true,
						thinking: THINKING_LEVELS.find((level) => level === reply.data?.thinking),
					}),
				});
			const resetAt = reply.data.resetAt;
			const waitMs = reply.data.waitMs;
			const wait = reply.data.wait;
			finish({
				quotaSignal: true,
				block: {
					model,
					...(typeof reply.data.refusal === "string" && { refusal: reply.data.refusal }),
					resetAt: typeof resetAt === "number" && Number.isFinite(resetAt) ? resetAt : undefined,
					...(typeof waitMs === "number" && Number.isFinite(waitMs) && waitMs >= 0 ? { waitMs } : {}),
					...(typeof wait === "boolean" ? { wait } : {}),
				},
			});
		});
		const timer = clock.setTimeout(() => finish(noDecision("admission timed out")), effectiveTimeout);
		signal?.addEventListener("abort", abort, { once: true });
		events.emit(ADMIT_CHANNEL, { requestId, model, ...(refresh && { refresh }), ...(portable && { portable }) });
	});
}

/** One-line reason for a refused dispatch. */
export function describeBlock(block: QuotaBlock): string {
	if (block.refusal) return block.refusal;
	const when = block.resetAt === undefined ? "an unknown time" : new Date(block.resetAt).toISOString();
	return `Subscription quota for ${block.model} is exhausted; it resets at ${when}.`;
}

/** Delay past a reported reset before a parked dispatch starts, so usage has refilled. */
export const QUOTA_RESTART_GRACE_MS = 60_000;

/**
 * Delay before re-admitting a parked dispatch whose reset passed while pi was
 * closed. The router warms its usage cache on session_start; asking before that
 * finishes would always fail open.
 */
export const PARKED_RESUME_DELAY_MS = 10_000;
