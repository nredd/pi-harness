/**
 * Fail-open router admission preflight and physical-model outcome reporting over `pi.events`.
 *
 * Background model calls (e.g. auto-titles, background/idle pre-compaction) consult cached router
 * quota admission before invoking `streamSimple`, while all nested model calls report physical
 * provider outcomes via `router:outcome` so the router can track health and cooldowns.
 */

import { randomUUID } from "node:crypto";

/** Structural subset of `ExtensionAPI["events"]` required for router RPC and outcome events. */
export interface RouterEventBus {
	emit(channel: string, data: unknown): void;
	on(channel: string, handler: (data: unknown) => void): () => void;
}

/** Result returned by {@link queryRouterAdmit}. */
export interface RouterAdmitResult {
	ok: boolean;
	resolvedModel?: string;
	resetAt?: number;
	wait?: boolean;
	waitMs?: number;
}

/** Physical assistant message fields reported to `router:outcome`. */
export interface RouterOutcomeMessage {
	provider?: string;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	/** Reported token usage; the router ledgers a request without it as zero tokens. */
	usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };
	/** When the response was produced, epoch ms. */
	timestamp?: number;
}

/**
 * Query cached router admission for `modelRef` over `router:rpc:admit`.
 *
 * Fails open (`{ ok: true }`) when `events` is absent, no router replies within `timeoutMs`,
 * `success !== true`, or `data.ok` is not a boolean.
 */
export function queryRouterAdmit(
	events: RouterEventBus | undefined,
	modelRef: string,
	timeoutMs = 100,
): Promise<RouterAdmitResult> {
	if (!events) return Promise.resolve({ ok: true });
	const requestId = randomUUID();
	const replyChannel = `router:rpc:admit:reply:${requestId}`;
	return new Promise<RouterAdmitResult>((resolve) => {
		let unsub!: () => void;
		const finish = (result: RouterAdmitResult): void => {
			clearTimeout(timer);
			unsub();
			resolve(result);
		};
		const timer = setTimeout(() => {
			finish({ ok: true });
		}, timeoutMs);
		timer.unref();
		unsub = events.on(replyChannel, (raw) => {
			if (typeof raw !== "object" || raw === null) {
				finish({ ok: true });
				return;
			}
			const reply = raw as { success?: unknown; data?: unknown };
			if (reply.success !== true || typeof reply.data !== "object" || reply.data === null) {
				finish({ ok: true });
				return;
			}
			const data = reply.data as Record<string, unknown>;
			if (typeof data.ok !== "boolean") {
				finish({ ok: true });
				return;
			}
			const result: RouterAdmitResult = { ok: data.ok };
			if (typeof data.resolvedModel === "string") result.resolvedModel = data.resolvedModel;
			if (typeof data.resetAt === "number") result.resetAt = data.resetAt;
			if (typeof data.wait === "boolean") result.wait = data.wait;
			if (typeof data.waitMs === "number") result.waitMs = data.waitMs;
			finish(result);
		});
		events.emit("router:rpc:admit", { requestId, model: modelRef });
	});
}

/**
 * Emit a `router:outcome` event for a physical model response, with the usage it reports so the router's
 * local quota ledger counts its tokens and cost, not only the request.
 *
 * No-ops when `events` is absent, required string fields are missing, or `message.provider === "router"`.
 */
export function emitRouterOutcome(
	events: Pick<RouterEventBus, "emit"> | undefined,
	message: RouterOutcomeMessage | undefined,
): void {
	if (!events || !message) return;
	const { provider, model, stopReason, errorMessage, usage, timestamp } = message;
	if (typeof provider !== "string" || typeof model !== "string" || typeof stopReason !== "string") return;
	if (provider === "router") return;
	events.emit("router:outcome", {
		provider,
		model,
		stopReason,
		...(errorMessage ? { errorMessage } : {}),
		...(usage
			? {
					usage: {
						input: usage.input,
						output: usage.output,
						cacheRead: usage.cacheRead,
						cacheWrite: usage.cacheWrite,
						cost: { total: usage.cost?.total },
					},
				}
			: {}),
		...(typeof timestamp === "number" ? { timestamp } : {}),
	});
}
