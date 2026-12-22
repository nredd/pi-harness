import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, registerFauxProvider } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import { register } from "../../../session-kit/src/inspector/index.ts";
import { registerCollector } from "../../src/collectors.ts";
import { AllowanceCooldown, ProviderDenialLatch } from "../../src/exhaustion.ts";
import { createSubscriptionRouter } from "../../src/index.ts";
import { UsageService } from "../../src/usage.ts";
import { CachedUsage, Clock } from "../fixtures/router.ts";

for (const shared of [true, false]) {
	test(`router transient window ${shared ? "shared" : "standalone"}`, async ({ onTestFinished }) => {
		const root = makeTestTempDir("router-window-", onTestFinished);
		for (const provider of ["sample-a", "sample-b", "sample-c"])
			onTestFinished(registerCollector({ provider, kind: "custom", read: async () => ({ windows: [] }) }));
		const faux = registerFauxProvider({ provider: "sample-a", models: [{ id: "model" }] });
		onTestFinished(() => faux.unregister());
		const clock = new Clock();
		const usage = new CachedUsage(clock);
		for (const [provider, percent] of [
			["sample-a", 42],
			["sample-b", 74],
			["sample-c", 12],
		] as const)
			usage.set(provider, percent);
		const tracker = new ProviderDenialLatch();
		tracker.deny("sample-b");
		const cooldowns = new AllowanceCooldown(() => 0);
		cooldowns.record("sample-c", clock.now(), clock.now() + 3 * 60 * 60_000);
		const profiles = [
			{
				id: "sample",
				name: "Sample",
				strategy: "ordered" as const,
				chain: ["sample-a", "sample-b", "sample-c"].map((provider) => ({ provider, id: "model" })),
			},
		];
		const copy = vi.fn().mockResolvedValue(undefined);
		const host = await createInteractiveHarness({
			cwd: root,
			columns: 80,
			fauxProvider: faux,
			extensionFactories: [
				...(shared ? [(pi: ExtensionAPI) => register(pi, copy)] : []),
				createSubscriptionRouter({ config: { ok: true, profiles }, usage, tracker, cooldowns, now: clock.now }),
			],
		});
		try {
			const { session } = host.harness;
			const model = faux.getModel();
			session.modelRuntime.registerProvider(model.provider, {
				baseUrl: model.baseUrl,
				api: faux.api,
				models: faux.models,
				apiKey: "faux",
			});
			const virtual = session.modelRuntime.getModel("router", "sample");
			if (!virtual) throw new Error("fixture router missing");
			await session.setModel(virtual);
			host.harness.setResponses([fauxAssistantMessage("Synthetic answer")]);
			await session.prompt("Synthetic request");
			const pending = host.submit("/router status");
			await vi.waitFor(async () => {
				await host.settle();
				expect(host.viewport().join("\n")).toContain("DENIALS & COOLDOWNS");
			});
			const screen80 = host.viewport().join("\n");
			expect(screen80).toContain("PROVIDERS");
			expect(screen80).toContain("sample-a");
			expect(screen80).toContain("42%");
			expect(screen80).toContain("in 1h");
			expect(screen80).toContain("Providers");
			expect(screen80).toContain("Forecast");
			expect(screen80).toContain("Decisions");
			expect(screen80).toContain("DENIALS & COOLDOWNS");
			expect(screen80).toContain("sample-c: in 3h");
			console.log(`ROUTER_${shared ? "SHARED" : "STANDALONE"}_80\n${screen80}`);
			host.resize(40, 40);
			await host.settle();
			console.log(`ROUTER_${shared ? "SHARED" : "STANDALONE"}_40\n${host.viewport().join("\n")}`);
			host.input("\t");
			await host.settle();
			expect(host.viewport().join("\n")).toContain("THIS SESSION");
			console.log(`ROUTER_${shared ? "SHARED" : "STANDALONE"}_FORECAST_40\n${host.viewport().join("\n")}`);
			host.input("\t");
			await host.settle();
			expect(host.viewport().join("\n")).toContain("LAST DECISIONS");
			console.log(`ROUTER_${shared ? "SHARED" : "STANDALONE"}_DECISIONS_40\n${host.viewport().join("\n")}`);
			if (shared) {
				host.input("y");
				await vi.waitFor(() => expect(copy).toHaveBeenCalledOnce());
				const copied = copy.mock.calls[0]?.[0] as string;
				expect(copied).toContain("2030-01-01T01:00:00Z");
				expect(copied).toContain("sample-c: until 2030-01-01T03:00:00Z");
				expect(copied).toContain("PROFILE FORECASTS");
				expect(copied).toContain("LAST DECISIONS");
			}
			host.input("\x1b");
			await pending;
			await host.settle();
			expect(host.viewport().join("\n")).not.toContain("DENIALS & COOLDOWNS");
			const explain = host.submit("/router explain sample");
			await vi.waitFor(async () => {
				await host.settle();
				expect(host.viewport().join("\n")).toContain("FORECAST");
			});
			host.input("\x1b");
			await explain;
			tracker.deny("sample-a");
			const exhausted = host.submit("/router explain sample");
			await vi.waitFor(async () => {
				await host.settle();
				expect(host.viewport().join("\n")).toContain("exhausted");
			});
			host.input("\x1b");
			await exhausted;
			const refresh = host.submit("/router refresh");
			await vi.waitFor(async () => {
				await host.settle();
				expect(host.viewport().join("\n")).toContain("PROVIDERS");
			});
			host.input("\x1b");
			await refresh;
		} finally {
			await host.dispose();
		}
	});
}

test("router window shows which consumer collectors are off, wrapped and whole", async ({ onTestFinished }) => {
	const root = makeTestTempDir("router-window-", onTestFinished);
	const faux = registerFauxProvider({ provider: "anthropic", models: [{ id: "model" }] });
	onTestFinished(() => faux.unregister());
	const fetch = vi.fn();
	const usage = new UsageService({ fetch, now: Date.now, getAccessToken: async () => "synthetic" });
	const profiles = [{ id: "sample", name: "Sample", chain: [{ provider: "anthropic", id: "model" }] }];
	const host = await createInteractiveHarness({
		cwd: root,
		columns: 80,
		fauxProvider: faux,
		extensionFactories: [createSubscriptionRouter({ config: { ok: true, profiles }, usage })],
	});
	try {
		// The harness signs in with a synthetic key; report it as a subscription sign-in.
		vi.spyOn(host.harness.session.modelRuntime, "isUsingOAuth").mockReturnValue(true);
		const pending = host.submit("/router refresh");
		for (const columns of [80, 40]) {
			host.resize(columns, 40);
			await vi.waitFor(async () => {
				await host.settle();
				expect(host.viewport().join("\n")).toContain("CONSUMER COLLECTORS");
			});
			const screen = host.viewport().join("\n");
			console.log(`ROUTER_CONSUMER_COLLECTORS_${columns}\n${screen}`);
			expect(screen).toContain("No measured providers.");
			const text = screen.replace(/[^\w.:<>"'[\]-]+/g, "");
			expect(text).toContain("anthropic:quotacollectoroff");
			expect(text).toContain('consumerCollectors:["anthropic"]');
		}
		expect(fetch).not.toHaveBeenCalled();
		host.input("\x1b");
		await pending;
	} finally {
		await host.dispose();
	}
});
