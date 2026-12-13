/**
 * Requesterless retry through the extension (cuts R2-R4, #1720): stock passes `route()` no requester, so a retry keeps its
 * failed model and reads, marks, records and writes nothing. Synthetic quota only, no network or credentials.
 */
import { type Api, fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.ts";
import { ProviderDenialLatch } from "../src/exhaustion.ts";
import { createSubscriptionRouter } from "../src/index.ts";
import { CachedUsage, Clock } from "./fixtures/router.ts";

const model = (provider: string, id: string) => ({ provider, id, api: "test" }) as unknown as Model<Api>;
const modelRegistry = { find: model, hasConfiguredAuth: () => true };

async function setup() {
	const profile = parseConfig({ profiles: { edges: { chain: [{ model: "a/sonnet" }, { model: "b/terra" }] } } })[0];
	if (!profile) throw new Error("fixture profile missing");
	const clock = new Clock();
	const usage = new CachedUsage(clock);
	usage.set("a", 50);
	usage.set("b", 40);
	usage.onRefresh = (provider) => usage.set(provider, 100);
	const tracker = new ProviderDenialLatch();
	const recording = createRecordingPi({ overrides: { registerVirtualModel: vi.fn() } });
	await createSubscriptionRouter({ config: { ok: true, profiles: [profile] }, usage, tracker, now: clock.now })(
		recording.pi,
	);
	const registration = vi.mocked(recording.pi.registerVirtualModel).mock.calls[0]?.[0];
	if (!registration) throw new Error("router did not register");
	const route = (request: ModelRouteRequest) => registration.route(request, { modelRegistry } as never);
	const retry = (failedOn: string, errorMessage: string, content: unknown[] = []): ModelRouteRequest => ({
		model: model("router", "edges"),
		reason: "retry",
		thinkingLevel: "low",
		messages: [],
		failed: {
			model: model(failedOn, failedOn === "a" ? "sonnet" : "terra"),
			message: fauxAssistantMessage(content as never, { stopReason: "error", errorMessage, timestamp: clock.now() }),
		},
	});
	return { usage, tracker, route, retry, pi: recording.pi };
}

describe("requesterless retry through the extension", () => {
	it("keeps the failed model on a quota failure: no read, mark, switch or decision entry", async () => {
		const s = await setup();
		const route = await s.route(s.retry("a", "429 Too Many Requests"));
		expect(route.model).toMatchObject({ provider: "a", id: "sonnet" });
		expect(s.usage.reads).toEqual([]);
		expect(s.pi.appendEntry).not.toHaveBeenCalled();
	});

	it("retains the failed model on malformed balanced JSON", async () => {
		const s = await setup();
		const route = await s.route(s.retry("a", '403: {"error":true false}'));
		expect(route.model).toMatchObject({ provider: "a", id: "sonnet" });
		expect(s.tracker.isDenied("a")).toBe(false);
	});

	it("refuses partial output after a quota failure and a model outside the profile", async () => {
		const s = await setup();
		await expect(s.route(s.retry("a", "429", [{ type: "text", text: "visible" }]))).rejects.toThrow(
			"refusing to replay a partial response",
		);
		await expect(s.route({ ...s.retry("a", "429"), failed: s.retry("c", "429").failed })).rejects.toThrow(
			"is not in profile 'edges'",
		);
		expect(s.usage.reads).toEqual([]);
	});

	it("refuses a retry that carries no failed model instead of picking another", async () => {
		const s = await setup();
		const { failed: _failed, ...request } = s.retry("a", "429");
		await expect(s.route(request)).rejects.toThrow("no identified failed model");
		expect(s.usage.reads).toEqual([]);
		expect(s.pi.appendEntry).not.toHaveBeenCalled();
	});
});
