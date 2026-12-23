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

test("consumer collector notice appears in the Providers tab and copied report", async ({ onTestFinished }) => {
	const root = makeTestTempDir("router-window-", onTestFinished);
	const faux = registerFauxProvider({ provider: "anthropic", models: [{ id: "model" }] });
	onTestFinished(() => faux.unregister());
	const fetch = vi.fn();
	const usage = new UsageService({ fetch, now: Date.now, getAccessToken: async () => "synthetic" });
	const profiles = [{ id: "sample", name: "Sample", chain: [{ provider: "anthropic", id: "model" }] }];
	const copy = vi.fn().mockResolvedValue(undefined);
	const host = await createInteractiveHarness({
		cwd: root,
		columns: 80,
		fauxProvider: faux,
		extensionFactories: [
			(pi: ExtensionAPI) => register(pi, copy),
			createSubscriptionRouter({ config: { ok: true, profiles }, usage }),
		],
	});
	try {
		vi.spyOn(host.harness.session.modelRuntime, "isUsingOAuth").mockReturnValue(true);
		const pending = host.submit("/router refresh");
		await vi.waitFor(async () => {
			await host.settle();
			expect(host.viewport().join("\n")).toContain("CONSUMER COLLECTORS");
		});
		const screen = host.viewport().join("\n");
		expect(screen).toContain("No measured providers.");
		expect(screen).toContain("quota collector off");
		host.input("y");
		await vi.waitFor(() => expect(copy).toHaveBeenCalledOnce());
		const copied = copy.mock.calls[0]?.[0] as string;
		expect(copied).toContain("PROVIDERS\nNo measured providers.");
		expect(copied).toContain("CONSUMER COLLECTORS\nanthropic: quota collector off");
		expect(copied).not.toContain("Use /router refresh");
		expect(fetch).not.toHaveBeenCalled();
		host.input("\x1b");
		await pending;
	} finally {
		await host.dispose();
	}
});

for (const shared of [true, false]) {
	test(`router transient window ${shared ? "with" : "without"} the session-kit inspector`, async ({
		onTestFinished,
	}) => {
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
			if (!shared) {
				for (const command of ["status", "refresh", "explain sample"]) {
					await host.submit(`/router ${command}`);
					await host.settle();
					const screen = host.viewport().join("\n");
					expect(screen, command).toContain("Router report unavailable");
					if (command.startsWith("explain")) expect(screen, command).toContain('"chosen": "sample-a/model"');
					else expect(screen, command).toContain("LAST DECISIONS");
					host.input("\x1b");
					await host.settle();
					expect(host.viewport().join("\n"), command).not.toContain("router/sample ->");
				}
				await host.submit("/router explain nope");
				await host.settle();
				expect(host.viewport().join("\n")).toContain("unknown profile 'nope'");
				return;
			}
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
			host.resize(40, 40);
			await host.settle();
			host.input("\t");
			await host.settle();
			expect(host.viewport().join("\n")).toContain("THIS SESSION");
			host.input("\t");
			await host.settle();
			expect(host.viewport().join("\n")).toContain("LAST DECISIONS");
			host.input("y");
			await vi.waitFor(() => expect(copy).toHaveBeenCalledOnce());
			const copied = copy.mock.calls[0]?.[0] as string;
			expect(copied).toContain("2030-01-01T01:00:00Z");
			expect(copied).toContain("sample-c: until 2030-01-01T03:00:00Z");
			expect(copied).toContain("PROFILE FORECASTS");
			expect(copied).toContain("LAST DECISIONS");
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
