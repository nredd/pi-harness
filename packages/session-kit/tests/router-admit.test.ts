import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { emitRouterOutcome, queryRouterAdmit, type RouterEventBus } from "../src/router-admit.ts";

function makeBus(): { bus: RouterEventBus; emitter: EventEmitter; listenerCount: (ch: string) => number } {
	const emitter = new EventEmitter();
	const bus: RouterEventBus = {
		emit: (channel, data) => {
			emitter.emit(channel, data);
		},
		on: (channel, handler) => {
			emitter.on(channel, handler);
			return () => {
				emitter.off(channel, handler);
			};
		},
	};
	return { bus, emitter, listenerCount: (ch) => emitter.listenerCount(ch) };
}

describe("queryRouterAdmit", () => {
	it("fails open when events bus is undefined", async () => {
		expect(await queryRouterAdmit(undefined, "anthropic/claude-haiku-5-5")).toEqual({ ok: true });
	});

	it("returns router admit payload (cached-only request without refresh or portable) and unsubscribes", async () => {
		const { bus, emitter, listenerCount } = makeBus();
		const requests: unknown[] = [];
		let lastReplyChannel = "";
		emitter.on("router:rpc:admit", (req: { requestId: string; model: string }) => {
			requests.push(req);
			lastReplyChannel = `router:rpc:admit:reply:${req.requestId}`;
			bus.emit(lastReplyChannel, {
				success: true,
				data: {
					ok: false,
					resolvedModel: "anthropic/claude-haiku-5-5",
					resetAt: 1_700_000_000_000,
					wait: true,
					waitMs: 500,
				},
			});
		});

		const result = await queryRouterAdmit(bus, "router/fast");
		expect(result).toEqual({
			ok: false,
			resolvedModel: "anthropic/claude-haiku-5-5",
			resetAt: 1_700_000_000_000,
			wait: true,
			waitMs: 500,
		});
		expect(requests).toHaveLength(1);
		expect(requests[0]).toEqual({ requestId: expect.any(String), model: "router/fast" });
		expect("refresh" in (requests[0] as Record<string, unknown>)).toBe(false);
		expect("portable" in (requests[0] as Record<string, unknown>)).toBe(false);
		expect(listenerCount(lastReplyChannel)).toBe(0);
	});

	it("returns minimal admit payload when optional fields are omitted", async () => {
		const { bus, emitter } = makeBus();
		emitter.on("router:rpc:admit", (req: { requestId: string }) => {
			bus.emit(`router:rpc:admit:reply:${req.requestId}`, { success: true, data: { ok: true } });
		});
		expect(await queryRouterAdmit(bus, "anthropic/claude-haiku-5-5")).toEqual({ ok: true });
	});

	it("fails open on timeout and cleans up listener", async () => {
		const { bus, emitter, listenerCount } = makeBus();
		let replyChannel = "";
		emitter.on("router:rpc:admit", (req: { requestId: string }) => {
			replyChannel = `router:rpc:admit:reply:${req.requestId}`;
		});

		const result = await queryRouterAdmit(bus, "anthropic/claude-haiku-5-5", 10);
		expect(result).toEqual({ ok: true });
		expect(listenerCount(replyChannel)).toBe(0);
	});

	it.each([
		["null reply", null],
		["success false", { success: false, data: { ok: false } }],
		["null data", { success: true, data: null }],
		["non-boolean ok", { success: true, data: { ok: "no" } }],
	])("fails open on malformed reply (%s)", async (_label, reply) => {
		const { bus, emitter } = makeBus();
		emitter.on("router:rpc:admit", (req: { requestId: string }) => {
			bus.emit(`router:rpc:admit:reply:${req.requestId}`, reply);
		});
		expect(await queryRouterAdmit(bus, "router/fast")).toEqual({ ok: true });
	});
});

describe("emitRouterOutcome", () => {
	it("emits router:outcome for physical model responses with and without errorMessage", () => {
		const emit = vi.fn();
		emitRouterOutcome({ emit }, { provider: "anthropic", model: "claude-haiku-5-5", stopReason: "stop" });
		expect(emit).toHaveBeenLastCalledWith("router:outcome", {
			provider: "anthropic",
			model: "claude-haiku-5-5",
			stopReason: "stop",
		});

		emitRouterOutcome(
			{ emit },
			{ provider: "anthropic", model: "claude-haiku-5-5", stopReason: "error", errorMessage: "rate limit" },
		);
		expect(emit).toHaveBeenLastCalledWith("router:outcome", {
			provider: "anthropic",
			model: "claude-haiku-5-5",
			stopReason: "error",
			errorMessage: "rate limit",
		});
	});

	it("forwards reported usage and the response time so the router ledgers tokens, not only a request", () => {
		const emit = vi.fn();
		const response = {
			provider: "openai-codex",
			model: "gpt-6-luna",
			stopReason: "stop",
			content: [{ type: "text", text: "Session title" }],
			usage: {
				input: 400,
				output: 12,
				cacheRead: 0,
				cacheWrite: 30,
				totalTokens: 442,
				cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
			},
			timestamp: 1_800_000_000_000,
		};
		emitRouterOutcome({ emit }, response);
		// Only the quantities the ledger reads leave the message: no content, no cost breakdown.
		expect(emit).toHaveBeenLastCalledWith("router:outcome", {
			provider: "openai-codex",
			model: "gpt-6-luna",
			stopReason: "stop",
			usage: { input: 400, output: 12, cacheRead: 0, cacheWrite: 30, cost: { total: 0.3 } },
			timestamp: 1_800_000_000_000,
		});

		// Usage without a cost keeps its tokens; a response that reports no usage sends none to estimate from.
		emitRouterOutcome({ emit }, { provider: "xai", model: "grok", stopReason: "stop", usage: { input: 5, output: 1 } });
		expect(emit).toHaveBeenLastCalledWith("router:outcome", {
			provider: "xai",
			model: "grok",
			stopReason: "stop",
			usage: { input: 5, output: 1, cacheRead: undefined, cacheWrite: undefined, cost: { total: undefined } },
		});
		emitRouterOutcome({ emit }, { provider: "xai", model: "grok", stopReason: "stop" });
		expect(emit).toHaveBeenLastCalledWith("router:outcome", { provider: "xai", model: "grok", stopReason: "stop" });
	});

	it("skips virtual router responses, missing events, and incomplete messages", () => {
		const emit = vi.fn();
		emitRouterOutcome(undefined, { provider: "anthropic", model: "m", stopReason: "stop" });
		emitRouterOutcome({ emit }, undefined);
		emitRouterOutcome({ emit }, { provider: "router", model: "fast", stopReason: "stop" });
		emitRouterOutcome({ emit }, { model: "m", stopReason: "stop" });
		emitRouterOutcome({ emit }, { provider: "anthropic", stopReason: "stop" });
		emitRouterOutcome({ emit }, { provider: "anthropic", model: "m" });
		expect(emit).not.toHaveBeenCalled();
	});
});
