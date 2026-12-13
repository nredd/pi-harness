/**
 * Retry confirmation through the extension, on a route context that carries a requester (the retired fork host's shape;
 * stock passes none, see README "Cancellation ownership"). Restores the wiring receipts the archived edges test
 * had: the real evidence chain behind `route`, the one-hour mark, the decision entry and status text, and the cache a
 * cancelled confirmation still shares. Synthetic quota only, no network or credentials. Needs the Pi host runtime to import
 * the extension, so it has the same host dependency as the other extension tests.
 */
import { type Api, fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.ts";
import { ExhaustionTracker } from "../src/exhaustion.ts";
import { createSubscriptionRouter } from "../src/index.ts";
import { CachedUsage, Clock } from "./fixtures/router.ts";

const model = (provider: string, id: string) => ({ provider, id, api: "test" }) as unknown as Model<Api>;
const modelRegistry = { find: model, hasConfiguredAuth: () => true };
const HOUR = 3_600_000;

async function setup() {
	const profile = parseConfig({
		profiles: {
			edges: {
				chain: [{ model: "a/sonnet", thinking: "high" }, { model: "b/terra" }, { model: "a/opus" }],
				exhaustionPolicy: "wait",
				maxWaitMinutes: 90,
			},
		},
	})[0];
	if (!profile) throw new Error("fixture profile missing");
	const clock = new Clock();
	const usage = new CachedUsage(clock);
	usage.set("a", 50);
	usage.set("b", 40);
	const tracker = new ExhaustionTracker(clock.now);
	const recording = createRecordingPi({ overrides: { registerVirtualModel: vi.fn() } });
	await createSubscriptionRouter({ config: { ok: true, profiles: [profile] }, usage, tracker, now: clock.now })(
		recording.pi,
	);
	const registration = vi.mocked(recording.pi.registerVirtualModel).mock.calls[0]?.[0];
	if (!registration) throw new Error("router did not register");
	const sessionManager = { getBranch: () => [] };
	const appendEntry = vi.fn();
	const notify = vi.fn();
	const route = (request: ModelRouteRequest) =>
		registration.route(request, { modelRegistry, session: { sessionManager }, appendEntry } as never);
	const status = () =>
		recording.commands.get("router")?.handler("status", {
			scopedModels: [],
			sessionManager,
			ui: { notify },
			modelRegistry,
		} as unknown as ExtensionCommandContext);
	const retry = (errorMessage: string, content: unknown[] = [], signal?: AbortSignal): ModelRouteRequest => ({
		model: model("router", "edges"),
		reason: "retry",
		thinkingLevel: "low",
		messages: [],
		previous: { model: model("a", "sonnet") },
		signal,
		failed: {
			model: model("a", "sonnet"),
			message: fauxAssistantMessage(content as never, { stopReason: "error", errorMessage, timestamp: clock.now() }),
		},
	});
	return { clock, usage, tracker, route, status, retry, appendEntry, notify };
}

describe("retry confirmation through the extension", () => {
	it("a confirmed quota retry marks the provider for one hour, reselects, records the decision and shows it in status", async () => {
		const s = await setup();
		s.usage.onRefresh = (provider) => s.usage.set(provider, 100);
		const route = await s.route(s.retry("429 Too Many Requests"));
		expect(route.model).toMatchObject({ provider: "b", id: "terra" });
		expect(s.usage.reads).toHaveLength(1);
		expect(s.usage.reads[0]).toMatchObject({ provider: "a", options: { fresh: true, notBefore: s.clock.now() } });
		expect(s.tracker.active()).toMatchObject([{ provider: "a", until: s.clock.now() + HOUR }]);
		expect(s.appendEntry).toHaveBeenCalledWith(
			"router:decision",
			expect.objectContaining({ chosen: "b/terra", reason: "retry" }),
		);
		await s.status();
		expect(String(s.notify.mock.calls[0]?.[0])).toContain("router/edges retry -> b/terra");
	});

	it("a cancelled confirmation commits no mark and no route, but its valid cached observation is still shared", async () => {
		const s = await setup();
		const controller = new AbortController();
		s.usage.onRefresh = (provider) => {
			s.usage.set(provider, 100);
			controller.abort(new Error("synthetic cancellation"));
		};
		await expect(s.route(s.retry("429 Too Many Requests", [], controller.signal))).rejects.toThrow(
			"synthetic cancellation",
		);
		expect(s.tracker.active()).toEqual([]);
		expect(s.usage.peek("a")?.windows[0]?.usedPercent).toBe(100);
		expect(s.appendEntry).not.toHaveBeenCalled();
	});

	it("a confirmed block with partial output refuses replay and keeps the mark; an unconfirmed one replays on the same model", async () => {
		const confirmed = await setup();
		confirmed.usage.onRefresh = (provider) => confirmed.usage.set(provider, 100);
		await expect(confirmed.route(confirmed.retry("429", [{ type: "text", text: "visible" }]))).rejects.toThrow(
			"refusing to replay a partial response",
		);
		expect(confirmed.tracker.active()).toMatchObject([{ provider: "a" }]);
		const open = await setup();
		const route = await open.route(open.retry("429", [{ type: "text", text: "visible" }]));
		expect(route.model).toMatchObject({ provider: "a", id: "sonnet" });
		expect(open.usage.reads).toHaveLength(1);
		expect(open.tracker.active()).toEqual([]);
	});

	it("a non-quota retry reads nothing and keeps the failed model", async () => {
		const s = await setup();
		const route = await s.route(s.retry("overloaded"));
		expect(route.model).toMatchObject({ provider: "a", id: "sonnet" });
		expect(s.usage.reads).toEqual([]);
		expect(s.tracker.active()).toEqual([]);
	});
});
