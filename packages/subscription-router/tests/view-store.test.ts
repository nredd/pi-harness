import { EventEmitter } from "node:events";
import { mkdir, readdir, readFile, rmdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, expect, it, vi } from "vitest";
import { readRouterQuota } from "../../session-kit/src/stats/router-quota.ts";
import { registerCollector } from "../src/collectors.ts";
import subscriptionRouter from "../src/index.ts";
import { type RegistryContext, UsageService } from "../src/usage.ts";
import { bindViewStore, MAX_VIEW_BYTES } from "../src/view-store.ts";
import { CONSUMER_COLLECTORS } from "./fixtures/consumer-collectors.ts";

const SHARED_KEY = Symbol.for("pi-subscription-router.shared");
const host = globalThis as typeof globalThis & { [SHARED_KEY]?: unknown };
const statePath = (root: string) => join(root, "router-state", "v1");
const NOW = 1_800_000_000_000;
const fixture = new URL("./fixtures/router-view.json", import.meta.url);
const fixtureViews = async (): Promise<{ provider: string }[]> => JSON.parse(await readFile(fixture, "utf8"));
const model = { provider: "faux", id: "model" };
const ctx = { modelRegistry: { getApiKeyForProvider: async () => "omit-credential" } } as unknown as RegistryContext;
const makeUsage = () => new UsageService({ fetch, now: () => NOW, getAccessToken: async () => "omit-credential" });

afterEach(() => {
	delete host[SHARED_KEY];
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("matches the fresh writer fixture without changing usage RPC", async ({ onTestFinished }) => {
	const root = makeTestTempDir("router-quota-", onTestFinished);
	vi.stubEnv("PI_CODING_AGENT_DIR", root);
	const chain = [{ model: "anthropic/claude-sonnet-5-5" }, { model: "openai-codex/gpt-6.1-terra" }];
	await writeFile(
		join(root, "subscription-router.json"),
		JSON.stringify({ profiles: { default: { chain, consumerCollectors: CONSUMER_COLLECTORS } } }),
	);
	vi.spyOn(Date, "now").mockReturnValue(NOW);
	const display = { full: "Gemini", compact: "Gem", extra: "omit-display-extra" };
	const unregister = registerCollector({
		provider: "synthetic-gemini",
		kind: "custom",
		display,
		read: async () => ({ windows: [{ name: "5h", usedPercent: 35, resetAt: NOW + 60_000, scope: "provider" }] }),
	});
	let retired = false;
	try {
		const events = new EventEmitter();
		const { pi, handlers } = createRecordingPi({
			overrides: {
				registerVirtualModel: vi.fn(),
				events: {
					on: (name, handler) => {
						events.on(name, handler);
						return () => void events.off(name, handler);
					},
					emit: (name, data) => void events.emit(name, data),
				},
			},
		});
		const fetch = vi.fn(async (url: string) => {
			const body = url.includes("anthropic")
				? { five_hour: { utilization: 25, resets_at: new Date(NOW + 60_000).toISOString() } }
				: { rate_limit: { primary_window: { used_percent: 15, reset_at: (NOW + 60_000) / 1000 } } };
			return Response.json(body);
		});
		vi.stubGlobal("fetch", fetch);
		await subscriptionRouter(pi);
		const ctx = {
			scopedModels: [],
			modelRegistry: { getApiKeyForProvider: async () => "omit-credential" },
		} as unknown as ExtensionContext;
		await handlers.get("session_start")?.[0]?.({}, ctx);
		const reply = new Promise((resolve) => events.once("router:rpc:usage:reply:quota", resolve));
		events.emit("router:rpc:usage", { requestId: "quota", refresh: true });
		expect(await reply).toEqual({ success: true, data: { snapshots: expect.any(Array) } });
		await handlers.get("session_shutdown")?.[0]?.({}, ctx);

		const raw = await readFile(join(statePath(root), "view.json"), "utf8");
		expect(raw).not.toContain("omit-");
		expect(JSON.parse(raw)).toEqual((await fixtureViews()).filter(({ provider }) => provider !== "alias"));
		const rows = await readRouterQuota(root, NOW);
		expect(Object.fromEntries(rows.map(({ label, head }) => [label, head]))).toEqual({
			"Anthropic five_hour": { kind: "gauge", percent: 25 },
			"OpenAI 5h (assumed span)": { kind: "gauge", percent: 15 },
			"Gemini 5h": { kind: "gauge", percent: 35 },
		});
		expect(fetch).toHaveBeenCalledTimes(2);
		unregister();
		retired = true;
		await handlers.get("session_shutdown")?.[0]?.({}, ctx);
		expect((await readRouterQuota(root, NOW)).map((row) => row.label)).not.toContain("Gemini 5h");
	} finally {
		if (!retired) unregister();
	}
});

it("matches the stale alias writer fixture with a meter and pool", async ({ onTestFinished }) => {
	const root = makeTestTempDir("router-quota-", onTestFinished);
	const usage = makeUsage();
	const store = bindViewStore(root, usage);
	let failed = false;
	const register = (provider: string, full: string) =>
		onTestFinished(
			registerCollector({
				provider,
				kind: "custom",
				display: { full, compact: full },
				read: async () => {
					if (failed) throw new Error("Synthetic quota read failed");
					return {
						windows: [{ name: "weekly", usedPercent: 40, scope: "provider" }],
						meters: [
							{
								name: "daily",
								scope: "provider",
								quantity: { unit: "requests", used: 1, limit: 5 },
								resetAt: NOW + 60_000,
								resetRule: { at: "00:00", timeZone: "UTC", every: "day" },
							},
						],
						pools: [{ name: "paid", unit: "credits", role: "prepaid", balance: 10 }],
					};
				},
			}),
		);
	register("alias", "Wrong collector");
	register("source", "Producing collector");
	usage.configureCollectors({ alias: { collector: { id: "source" } } });
	expect((await usage.get(ctx, "alias")).status).toBe("available");
	failed = true;
	expect((await usage.get(ctx, "alias", { force: true })).status).toBe("stale");
	await store.flush();
	const raw = await readFile(join(statePath(root), "view.json"), "utf8");
	expect(JSON.parse(raw)).toEqual((await fixtureViews()).filter(({ provider }) => provider === "alias"));
});

/** Register a synthetic collector; each extra window carries the longest family list a reading may declare. */
const collect = (provider: string, heavyWindows = 0) =>
	registerCollector({
		provider,
		kind: "custom",
		read: async () => ({
			windows: [
				{ name: "weekly", usedPercent: 40, scope: "provider" },
				...Array.from({ length: heavyWindows }, (_, index) => ({
					name: `heavy-${index}`,
					usedPercent: 10,
					scope: "model" as const,
					families: Array.from({ length: 128 }, (_, family) => `${family}`.padStart(256, "f")),
				})),
			],
		}),
	});

it("ignores a symlinked state directory and cleans up a failed atomic replacement", async ({ onTestFinished }) => {
	const root = makeTestTempDir("router-quota-", onTestFinished);
	const other = makeTestTempDir("router-other-", onTestFinished);
	await symlink(other, join(root, "router-state"), "dir");
	const store = bindViewStore(root, new UsageService());
	await store.schedule();
	expect(await readdir(other)).toEqual([]);
	const cleanRoot = makeTestTempDir("router-quota-", onTestFinished);
	const usage = makeUsage();
	const clean = bindViewStore(cleanRoot, usage);
	const destination = join(statePath(cleanRoot), "view.json");
	await mkdir(destination, { recursive: true });
	onTestFinished(collect(model.provider));
	await usage.get(ctx, model.provider);
	await clean.flush();
	expect(await readdir(statePath(cleanRoot))).toEqual(["view.json"]);
	await rmdir(destination);
	await clean.schedule();
	expect(await readRouterQuota(cleanRoot, NOW)).toHaveLength(1);
});

it("caps the total view and still admits later small rows", async ({ onTestFinished }) => {
	const root = makeTestTempDir("router-quota-", onTestFinished);
	const usage = makeUsage();
	const store = bindViewStore(root, usage);
	// Each large row fits its own budget (about 230 KB); five together exceed the total cap.
	const providers = [0, 1, 2, 3, 4].map((i) => `provider-${i}`);
	for (const provider of providers) onTestFinished(collect(provider, 7));
	// One row beyond the per-provider cap is dropped without hiding the rest.
	onTestFinished(collect("provider-giant", 12));
	onTestFinished(collect(model.provider));
	for (const provider of [...providers, "provider-giant", model.provider]) await usage.get(ctx, provider);
	await store.flush();
	const raw = await readFile(join(statePath(root), "view.json"), "utf8");
	expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(MAX_VIEW_BYTES);
	const labels = (await readRouterQuota(root, NOW)).map(({ label }) => label);
	expect(labels).toContain("faux weekly");
	expect(labels.some((label) => label.startsWith("provider-giant"))).toBe(false);
	const views: { provider: string }[] = JSON.parse(raw);
	const shown = new Set(views.map(({ provider }) => provider).filter((provider) => providers.includes(provider)));
	expect(shown.size).toBeGreaterThan(0);
	expect(shown.size).toBeLessThan(providers.length);
});

it("omits unused Codex balance text and stale diagnostic messages", async ({ onTestFinished }) => {
	const root = makeTestTempDir("router-quota-", onTestFinished);
	let now = NOW;
	const source = vi.fn(async () =>
		Response.json({
			rate_limit: { primary_window: { used_percent: 30, reset_at: (NOW + 3_600_000) / 1000 } },
			credits: { has_credits: true, unlimited: false, balance: "omit-codex-balance" },
		}),
	);
	const usage = new UsageService({
		fetch: source,
		now: () => now,
		monotonicNow: () => now - NOW,
		getAccessToken: async () => "token",
	});
	const store = bindViewStore(root, usage);
	expect((await usage.get(ctx, "openai-codex")).credits?.balance).toBe("omit-codex-balance");
	await store.flush();
	const path = join(statePath(root), "view.json");
	expect(await readFile(path, "utf8")).not.toContain("omit-codex-balance");
	now += 6 * 60_000;
	source.mockImplementationOnce(async () => new Response(null, { status: 503 }));
	const stale = await usage.get(ctx, "openai-codex");
	expect(stale).toMatchObject({ status: "stale", message: expect.any(String) });
	await store.flush();
	expect(await readFile(path, "utf8")).not.toContain('"message"');
	expect((await readRouterQuota(root, now)).map(({ label }) => label)).toEqual(["OpenAI 5h (assumed span) (stale)"]);
});

it("preserves the last reading across a cold empty launch and clears it when the current publisher invalidates its last entry", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("router-quota-", onTestFinished);
	const liveUsage = makeUsage();
	const live = bindViewStore(root, liveUsage);
	onTestFinished(
		registerCollector({
			provider: model.provider,
			kind: "custom",
			read: async () => ({ windows: [{ name: "weekly", usedPercent: 40, scope: "provider" }] }),
		}),
	);
	expect((await liveUsage.get(ctx, model.provider)).status).toBe("available");
	await live.flush();
	const prior = await readRouterQuota(root, NOW);
	expect(prior).toEqual([
		{ label: "faux weekly", head: { kind: "gauge", percent: 40 }, basis: "reported", expired: false, old: false },
	]);

	const coldUsage = makeUsage();
	const cold = bindViewStore(root, coldUsage);
	await cold.schedule();
	await cold.flush();
	coldUsage.invalidate(model.provider);
	await cold.schedule();
	expect(await readRouterQuota(root, NOW)).toEqual(prior);

	liveUsage.invalidate(model.provider);
	await live.flush();
	expect(await readFile(join(statePath(root), "view.json"), "utf8")).toBe("[]");
	expect(await readRouterQuota(root, NOW)).toEqual([]);
});

it("falls back to the provider ID when collector display metadata is broken without losing unrelated providers", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("router-quota-", onTestFinished);
	const usage = makeUsage();
	const store = bindViewStore(root, usage);
	const register = (provider: string, display: unknown, usedPercent: number) =>
		onTestFinished(
			registerCollector({
				provider,
				kind: "custom",
				display: display as { full: string; compact: string },
				read: async () => ({ windows: [{ name: "weekly", usedPercent, scope: "provider" }] }),
			}),
		);
	register(
		"throwing-display",
		{
			get full() {
				throw new Error("broken display getter");
			},
			compact: "x",
		},
		10,
	);
	register("blank-display", { full: "   ", compact: "b" }, 20);
	register("non-string-display", { full: 42, compact: "n" }, 30);
	register("padded-display", { full: `${" ".repeat(300)}Trimmed  `, compact: "p" }, 40);
	register("healthy", { full: "Healthy Provider", compact: "H" }, 50);

	for (const provider of ["throwing-display", "blank-display", "non-string-display", "padded-display", "healthy"]) {
		expect((await usage.get(ctx, provider)).status).toBe("available");
	}
	await store.flush();

	expect((await readRouterQuota(root, NOW)).map(({ label, head }) => ({ label, head }))).toEqual([
		{ label: "throwing-display weekly", head: { kind: "gauge", percent: 10 } },
		{ label: "blank-display weekly", head: { kind: "gauge", percent: 20 } },
		{ label: "non-string-display weekly", head: { kind: "gauge", percent: 30 } },
		{ label: "Trimmed weekly", head: { kind: "gauge", percent: 40 } },
		{ label: "Healthy Provider weekly", head: { kind: "gauge", percent: 50 } },
	]);
});

it("keeps the view byte limit at the 1 MiB the /stats reader enforces", () => {
	expect(MAX_VIEW_BYTES).toBe(1024 * 1024);
});
