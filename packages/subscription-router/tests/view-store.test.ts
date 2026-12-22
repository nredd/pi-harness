import { EventEmitter } from "node:events";
import { mkdir, readdir, readFile, rmdir, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, expect, it, vi } from "vitest";
import { readRouterQuota } from "../../session-kit/src/stats/router-quota.ts";
import { registerCollector } from "../src/collectors.ts";
import subscriptionRouter from "../src/index.ts";
import { type RegistryContext, UsageService } from "../src/usage.ts";
import { bindViewStore, MAX_SIDECAR_BYTES, MAX_VIEW_BYTES, VIEW_RETENTION_MS } from "../src/view-store.ts";
import { CONSUMER_COLLECTORS } from "./fixtures/consumer-collectors.ts";

const race = vi.hoisted(() => ({ afterLstat: undefined as ((path: string) => Promise<void>) | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const lstat = async (path: string) => {
		const info = await actual.lstat(path);
		await race.afterLstat?.(path);
		return info;
	};
	return { ...actual, lstat };
});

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
	expect((await readdir(statePath(cleanRoot))).sort()).toEqual(["view.json", "views"]);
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

const viewsPath = (root: string) => join(statePath(root), "views");
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const tempName = (n: number) => `.view-${uuid(n)}.tmp`;

/** One publisher process: its own cache and clock over a shared agent directory. */
function publisher(root: string, clock: { now: number }) {
	const usage = new UsageService({
		fetch,
		now: () => clock.now,
		monotonicNow: () => clock.now - NOW,
		getAccessToken: async () => "omit-credential",
	});
	const store = bindViewStore(root, usage);
	return {
		usage,
		async read(provider: string) {
			await usage.get(ctx, provider);
			await store.flush();
		},
		async clear(provider: string) {
			usage.invalidate(provider);
			await store.schedule();
		},
	};
}

/** A collector whose next percentage the test sets. */
function meter(provider: string, onTestFinished: (fn: () => void) => void) {
	const value = { percent: 0 };
	onTestFinished(
		registerCollector({
			provider,
			kind: "custom",
			read: async () => ({ windows: [{ name: "weekly", usedPercent: value.percent, scope: "provider" }] }),
		}),
	);
	return value;
}

const gauges = async (root: string, now: number) =>
	Object.fromEntries(
		(await readRouterQuota(root, now)).map(({ label, head }) => [label, head.kind === "gauge" ? head.percent : head]),
	);

it("merges publishers by newest retrieval and lets a writer clear only its own rows", async ({ onTestFinished }) => {
	const root = makeTestTempDir("router-quota-", onTestFinished);
	const shared = meter("shared", onTestFinished);
	meter("only-a", onTestFinished).percent = 1;
	meter("only-b", onTestFinished).percent = 2;
	const a = publisher(root, { now: NOW + 1000 });
	const b = publisher(root, { now: NOW });

	shared.percent = 80;
	await a.read("shared");
	await a.read("only-a");
	// An older retrieval written later wins the shared file but not the selection.
	shared.percent = 10;
	await b.read("shared");
	await b.read("only-b");
	expect(await gauges(root, NOW + 2000)).toEqual({ "shared weekly": 80, "only-a weekly": 1, "only-b weekly": 2 });
	expect(await readdir(viewsPath(root))).toHaveLength(2);

	await a.clear("only-a");
	await a.clear("shared");
	expect(await gauges(root, NOW + 2000)).toEqual({ "shared weekly": 10, "only-b weekly": 2 });
	await b.clear("only-b");
	await b.clear("shared");
	// The shared view is now stale data from neither writer's cache; sidecars suppress it.
	await writeFile(join(statePath(root), "view.json"), await readFile(fixture));
	expect(await readRouterQuota(root, NOW)).toEqual([]);
});

it("expires readings without a live writer, never reviving the shared view, and removes old files", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("router-quota-", onTestFinished);
	meter("gone", onTestFinished);
	meter("live", onTestFinished);
	await publisher(root, { now: NOW }).read("gone");
	expect(await readRouterQuota(root, NOW + VIEW_RETENTION_MS)).toHaveLength(1);
	expect(await readRouterQuota(root, NOW + VIEW_RETENTION_MS + 1)).toEqual([]);

	const [abandoned = ""] = await readdir(viewsPath(root));
	const orphan = join(viewsPath(root), tempName(0));
	await writeFile(orphan, "{");
	const old = new Date(Date.now() - 7 * VIEW_RETENTION_MS - 60_000);
	await utimes(orphan, old, old);
	await utimes(join(viewsPath(root), abandoned), old, old);
	await publisher(root, { now: NOW }).read("live");
	const remaining = await readdir(viewsPath(root));
	expect(remaining).toHaveLength(1);
	expect(remaining).not.toContain(abandoned);
});

it("ignores an interrupted write and keeps the previous complete file", async ({ onTestFinished }) => {
	const root = makeTestTempDir("router-quota-", onTestFinished);
	meter("kept", onTestFinished).percent = 5;
	await publisher(root, { now: NOW }).read("kept");
	await writeFile(join(viewsPath(root), ".view-crash.tmp"), '{"rows":[');
	expect(await gauges(root, NOW)).toEqual({ "kept weekly": 5 });
});

it("falls back to an older router's shared view only until a sidecar exists", async ({ onTestFinished }) => {
	const root = makeTestTempDir("router-quota-", onTestFinished);
	await mkdir(viewsPath(root), { recursive: true });
	await writeFile(join(statePath(root), "view.json"), await readFile(fixture));
	expect((await readRouterQuota(root, NOW)).length).toBeGreaterThan(1);
	meter("new", onTestFinished).percent = 7;
	await publisher(root, { now: NOW }).read("new");
	await writeFile(join(statePath(root), "view.json"), await readFile(fixture));
	expect(await gauges(root, NOW)).toEqual({ "new weekly": 7 });
});

it("reports omitted readings in /stats, also when no row fits", async ({ onTestFinished }) => {
	const root = makeTestTempDir("router-quota-", onTestFinished);
	onTestFinished(collect("provider-giant", 12));
	onTestFinished(collect(model.provider));
	const truncated = { kind: "text", text: "at least 1 provider reading(s) omitted (file budget)" };
	const only = publisher(root, { now: NOW });
	await only.read("provider-giant");
	expect(await gauges(root, NOW)).toEqual({ "router quota truncated": truncated });
	// Nothing fit, so the shared view is left alone.
	expect(await readdir(statePath(root))).toEqual(["views"]);
	await only.read(model.provider);
	expect(await gauges(root, NOW)).toEqual({ "faux weekly": 40, "router quota truncated": truncated });
	expect(await gauges(root, NOW + VIEW_RETENTION_MS + 1)).toEqual({});
	const [name = ""] = await readdir(viewsPath(root));
	expect((await readFile(join(viewsPath(root), name))).byteLength).toBeLessThanOrEqual(MAX_SIDECAR_BYTES);
});

it("bounds the cleanup scan", async ({ onTestFinished }) => {
	const root = makeTestTempDir("router-quota-", onTestFinished);
	await mkdir(viewsPath(root), { recursive: true });
	await Promise.all(Array.from({ length: 1100 }, (_, n) => writeFile(join(viewsPath(root), tempName(n)), "")));
	const old = new Date(Date.now() - 7 * VIEW_RETENTION_MS - 60_000);
	for (const name of await readdir(viewsPath(root))) await utimes(join(viewsPath(root), name), old, old);
	meter("bounded", onTestFinished);
	await publisher(root, { now: NOW }).read("bounded");
	expect((await readdir(viewsPath(root))).length).toBeGreaterThan(1);
});

it("never clears another publisher's view.json from a publisher that only reported omissions", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("router-quota-", onTestFinished);
	meter("kept", onTestFinished);
	onTestFinished(collect("provider-giant", 12));
	await publisher(root, { now: NOW }).read("kept");
	const shared = await readFile(join(statePath(root), "view.json"), "utf8");
	const cold = publisher(root, { now: NOW });
	await cold.read("provider-giant");
	await cold.clear("provider-giant");
	expect(await readFile(join(statePath(root), "view.json"), "utf8")).toBe(shared);
});

it("removes only expired files with managed names", async ({ onTestFinished }) => {
	const root = makeTestTempDir("router-quota-", onTestFinished);
	const foreign = ["notes.txt", "other.json", ".view-orphan.tmp", `${uuid(1)}.0.json.bak`];
	await mkdir(viewsPath(root), { recursive: true });
	const old = new Date(Date.now() - 7 * VIEW_RETENTION_MS - 60_000);
	for (const name of [...foreign, `${uuid(2)}.0.json`, tempName(3)]) {
		await writeFile(join(viewsPath(root), name), "{}");
		await utimes(join(viewsPath(root), name), old, old);
	}
	meter("live", onTestFinished);
	await publisher(root, { now: NOW }).read("live");
	const names = await readdir(viewsPath(root));
	expect(names).toHaveLength(foreign.length + 1);
	expect(names).toEqual(expect.arrayContaining(foreign));
});

it("never removes another writer's file before the cleanup age", async ({ onTestFinished }) => {
	const root = makeTestTempDir("router-quota-", onTestFinished);
	await mkdir(viewsPath(root), { recursive: true });
	// Unread by /stats after 24h, but its writer may still be alive and about to republish.
	const names = [`${uuid(1)}.0.json`, tempName(2)];
	const idle = new Date(Date.now() - 6 * VIEW_RETENTION_MS);
	for (const name of names) {
		await writeFile(join(viewsPath(root), name), "{}");
		await utimes(join(viewsPath(root), name), idle, idle);
	}
	meter("first", onTestFinished);
	meter("second", onTestFinished);
	await Promise.all([publisher(root, { now: NOW }).read("first"), publisher(root, { now: NOW }).read("second")]);
	expect(await readdir(viewsPath(root))).toEqual(expect.arrayContaining(names));
});

it("keeps a publication made between cleanup's age check and its delete", async ({ onTestFinished }) => {
	const root = makeTestTempDir("router-quota-", onTestFinished);
	meter("before", onTestFinished).percent = 1;
	meter("after", onTestFinished).percent = 2;
	meter("cleaner", onTestFinished).percent = 3;
	const owner = publisher(root, { now: NOW });
	await owner.read("before");
	const [first = ""] = await readdir(viewsPath(root));
	const idle = join(viewsPath(root), first);
	const old = new Date(Date.now() - 7 * VIEW_RETENTION_MS - 60_000);
	await utimes(idle, old, old);
	race.afterLstat = async (path) => {
		if (path !== idle) return;
		race.afterLstat = undefined;
		await owner.read("after");
	};
	onTestFinished(() => {
		race.afterLstat = undefined;
	});
	await publisher(root, { now: NOW }).read("cleaner");
	expect(race.afterLstat).toBeUndefined();
	expect(await gauges(root, NOW)).toEqual({ "before weekly": 1, "after weekly": 2, "cleaner weekly": 3 });
});

it("publishes each generation under a new name and keeps only the latest", async ({ onTestFinished }) => {
	const root = makeTestTempDir("router-quota-", onTestFinished);
	meter("own", onTestFinished);
	const only = publisher(root, { now: NOW });
	await only.read("own");
	const [first = ""] = await readdir(viewsPath(root));
	await only.clear("own");
	const names = await readdir(viewsPath(root));
	expect(names).toHaveLength(1);
	expect(names).not.toContain(first);
});
