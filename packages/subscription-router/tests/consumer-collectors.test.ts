/** Built-in consumer-subscription collectors are off until a profile names them (#1637). */
import { readFileSync } from "node:fs";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import type { TSchema } from "typebox";
import { Check } from "typebox/value";
import { expect, it, vi } from "vitest";
import { BUILTIN_COLLECTORS, COLLECTOR_DISCLOSURES } from "../src/builtin-collectors.ts";
import { registerCollector, registrationFor } from "../src/collectors.ts";
import { AUTOMATIC_TIERS, parseConfigDocument } from "../src/config.ts";
import { ConsumerCollectors } from "../src/consumer-collectors.ts";
import { AllowanceCooldown, ProviderDenialLatch } from "../src/exhaustion.ts";
import { createSubscriptionRouter } from "../src/index.ts";
import { resolveCollectorProvider, UsageService } from "../src/usage.ts";
import { VirtualUsageLedger } from "../src/virtual-usage.ts";

const NOW = 1_800_000_000_000;
const SONNET = { provider: "anthropic", id: "claude-sonnet-5-5" };
const TERRA = { provider: "openai-codex", id: "gpt-6.1-terra" };
const OPENAI = { provider: "openai", id: "gpt-6.1-terra" };
const chain = (...entries: { provider: string; id: string }[]) =>
	entries.map(({ provider, id }) => ({ model: `${provider}/${id}` }));

/** The real extension and usage cache over a parsed document, with a recorded transport and credential lookup. */
async function router(
	document: unknown,
	options: { models?: (typeof SONNET)[]; oauth?: boolean; shared?: UsageService; now?: () => number } = {},
) {
	const { models = [SONNET, TERRA], oauth = true, now = () => NOW } = options;
	const fetch = vi.fn(async (url: string) =>
		Response.json(
			url.includes("anthropic")
				? { five_hour: { utilization: 24 } }
				: { rate_limit: { primary_window: { used_percent: 18 } } },
		),
	);
	const getAccessToken = vi.fn(async () => "synthetic");
	const usage = options.shared ?? new UsageService({ fetch, now, getAccessToken });
	const { pi, commands, handlers } = createRecordingPi({ overrides: { registerVirtualModel: vi.fn() } });
	await createSubscriptionRouter({
		config: { ok: true, ...parseConfigDocument(document) },
		usage,
		tracker: new ProviderDenialLatch(),
		cooldowns: new AllowanceCooldown(() => 0),
		virtualUsage: new VirtualUsageLedger(undefined, now),
		now,
	})(pi);
	const catalog = models.map((entry) => ({ ...entry, api: "test" }) as unknown as Model<Api>);
	const notify = vi.fn();
	const ctx = {
		scopedModels: [],
		ui: { notify },
		modelRegistry: {
			getAvailable: () => catalog,
			find: (provider: string, id: string) => catalog.find((m) => m.provider === provider && m.id === id),
			hasConfiguredAuth: () => true,
			isUsingOAuth: () => oauth,
			getProvider: () => (oauth ? { auth: { oauth: { isSubscription: true } } } : undefined),
			getRegisteredProviderConfig: () => undefined,
			getRegisteredNativeProvider: () => undefined,
		},
	} as unknown as ExtensionCommandContext;
	await handlers.get("session_start")?.[0]?.({ type: "session_start" }, ctx);
	const tool = async (params: Record<string, unknown>): Promise<string> => {
		const registered = vi.mocked(pi.registerTool).mock.calls.find(([t]) => t.name === "subscription_usage")?.[0];
		if (!registered) throw new Error("subscription_usage registration missing");
		const result = await registered.execute("call", params as never, undefined, () => {}, ctx as never);
		return (result.content[0] as { text: string }).text;
	};
	return {
		usage,
		ctx,
		fetch,
		getAccessToken,
		tool,
		urls: () => fetch.mock.calls.map(([url]) => new URL(url).hostname).sort(),
		status: async (action = "status"): Promise<string> => {
			await commands.get("router")?.handler(action, ctx);
			return String(notify.mock.calls.at(-1)?.[0]);
		},
		admit: () =>
			new Promise<unknown>((resolve) => {
				pi.events.on("router:rpc:admit:reply:a", resolve);
				pi.events.emit("router:rpc:admit", { requestId: "a", model: "router/default", refresh: true });
			}),
		rpc: () =>
			new Promise<{ data: { snapshots: { provider: string; status: string }[] } }>((resolve) => {
				pi.events.on("router:rpc:usage:reply:u", (reply) => resolve(reply as never));
				pi.events.emit("router:rpc:usage", { requestId: "u", refresh: true });
			}),
	};
}

it("discloses what every built-in collector does", () => {
	expect(Object.keys(COLLECTOR_DISCLOSURES).sort()).toEqual(BUILTIN_COLLECTORS.map((c) => c.provider).sort());
});

it.each([
	["automatic tiers", { auto: true }],
	["an explicit profile", { profiles: { default: { chain: chain(SONNET, TERRA) } } }],
])("reads no subscription by default through any path, for %s", async (_label, document) => {
	const h = await router(document);
	await h.status("refresh");
	await h.admit();
	expect((await h.rpc()).data.snapshots.filter((s) => s.status === "available")).toEqual([]);
	expect(await h.tool({ provider: "anthropic", refresh: true })).toContain("consumerCollectors");
	const listed = await h.tool({ refresh: true });
	const status = await h.status();
	for (const text of [listed, status]) {
		expect(text).toContain("anthropic: quota collector off, usage not measured");
		expect(text).toContain("Claude Code's User-Agent");
		expect(text).toContain('Opt in with profiles.<id>.consumerCollectors: ["openai-codex"]');
	}
	expect(status).toContain("anthropic/claude-sonnet-5-5: fallback: usage missing");
	expect(h.fetch).not.toHaveBeenCalled();
	expect(h.getAccessToken).not.toHaveBeenCalled();
});

it("ignores a reading another router put in the shared cache", async () => {
	const h = await router({ profiles: { default: { chain: chain(SONNET, TERRA) } } });
	await h.usage.get(h.ctx, "anthropic");
	expect(h.usage.peek("anthropic")?.status).toBe("available");
	expect(await h.status()).toContain("anthropic/claude-sonnet-5-5: fallback: usage missing");
});

it("reads only the named collector, and only for providers in the opted-in profile's chain", async () => {
	const h = await router({
		profiles: {
			// Two models of one provider are one consent.
			default: {
				chain: chain(SONNET, { provider: "anthropic", id: "claude-haiku-5" }, TERRA),
				consumerCollectors: ["anthropic"],
			},
			// Names a collector its chain has no provider for: that is no consent.
			other: { chain: chain(SONNET), consumerCollectors: ["anthropic", "openai-codex"] },
			silent: { chain: chain(SONNET, TERRA) },
		},
	});
	await vi.waitFor(() => expect(h.fetch).toHaveBeenCalledOnce());
	const status = await h.status("refresh");
	expect(h.urls()).toEqual(["api.anthropic.com"]);
	expect(status).toContain("anthropic: quota collector on for router/default, router/other; it calls an undocumented");
	expect(status).toContain("openai-codex: quota collector off");
	// A provider no collector knows keeps its own answer, not the opt-in notice.
	const unknown = await h.tool({ provider: "local" });
	expect(unknown).toContain("local: ");
	expect(unknown).not.toContain("consumerCollectors");
});

it("opts an automatic tier in without replacing its chain", async () => {
	const h = await router({ auto: true, profiles: { default: { consumerCollectors: ["openai-codex"] } } });
	const status = await h.status("refresh");
	expect(h.urls()).toEqual(["chatgpt.com"]);
	expect(status).toContain("openai-codex: quota collector on for router/default;");
	expect(status).toContain("router/default (");
	expect(status).toContain("anthropic: quota collector off");
});

it("covers a quota-group peer that would read another provider's credential", async () => {
	const profile = { chain: chain(OPENAI) };
	const off = await router({ profiles: { default: profile } }, { models: [OPENAI] });
	expect(await off.status("refresh")).toContain("openai-codex: quota collector off");
	expect(off.fetch).not.toHaveBeenCalled();
	const on = await router(
		{ profiles: { default: { ...profile, consumerCollectors: ["openai-codex"] } } },
		{ models: [OPENAI] },
	);
	expect(await on.status("refresh")).toContain("openai-codex: quota collector on for router/default");
	expect(on.urls()).toEqual(["chatgpt.com"]);
});

it("resolves with its own sign-ins and consent when sessions share one usage cache", async () => {
	const profile = { chain: chain(OPENAI) };
	const document = { profiles: { default: { ...profile, consumerCollectors: ["openai-codex"] } } };
	let at = NOW;
	const now = () => at;
	const signedIn = await router(document, { models: [OPENAI], now });
	const shared = signedIn.usage;
	// Neither may read through the other: one has only an API key for `openai`, one is signed in without consent.
	const apiKey = await router(document, { models: [OPENAI], oauth: false, shared, now });
	const silent = await router({ profiles: { default: profile } }, { models: [OPENAI], shared, now });
	await signedIn.status("refresh");
	const before = signedIn.getAccessToken.mock.calls.length;
	expect(before).toBeGreaterThan(0);
	for (const h of [apiKey, silent]) {
		// The signed-in session starts a prompt last, so its sign-ins are the latest the process has seen.
		await signedIn.status();
		shared.invalidate("openai-codex");
		// Past the once-a-minute refresh limit, so only consent can stop a read.
		at += 2 * 60_000;
		await h.tool({ provider: "openai", refresh: true });
		await h.admit();
		expect((await h.rpc()).data.snapshots.filter((s) => s.status === "available")).toEqual([]);
		expect(signedIn.getAccessToken).toHaveBeenCalledTimes(before);
		expect(await h.tool({ provider: "openai" })).not.toContain("18%");
	}
	// The reading one session is entitled to stays invisible to the others, and theirs do not disturb it.
	at += 2 * 60_000;
	expect(await signedIn.status("refresh")).toContain("openai/gpt-6.1-terra: score 0.820");
	for (const h of [apiKey, silent]) expect(await h.status()).toContain("fallback: usage missing");
});

it("refuses a different router's collector binding before cache or credentials", async ({ onTestFinished }) => {
	const custom = vi.fn(async () => ({ windows: [{ name: "weekly", usedPercent: 41, scope: "provider" as const }] }));
	const remove = registerCollector({ provider: "custom-test-adapter", kind: "custom", read: custom });
	onTestFinished(remove);
	const alias = { provider: "shared-alias", id: "model-x" };
	const profile = { chain: chain(alias) };
	const first = await router(
		{ providers: { "shared-alias": { collector: { id: "custom-test-adapter" } } }, profiles: { default: profile } },
		{ models: [alias] },
	);
	await first.tool({ provider: alias.provider });
	expect(custom).toHaveBeenCalled();
	const second = await router(
		{
			providers: { "shared-alias": { collector: { id: "anthropic" } } },
			profiles: { default: { ...profile, consumerCollectors: ["anthropic"] } },
		},
		{ models: [alias], shared: first.usage },
	);
	await second.tool({ provider: alias.provider });
	const requests = first.getAccessToken.mock.calls.length;
	const calls = first.fetch.mock.calls.length;
	expect(requests).toBeGreaterThan(0);
	expect(await first.tool({ provider: alias.provider, refresh: true })).not.toContain("24%");
	expect(await first.status()).toContain("fallback: usage missing");
	expect(first.getAccessToken).toHaveBeenCalledTimes(requests);
	expect(first.fetch).toHaveBeenCalledTimes(calls);
});

it("skips a registered provider whose configured adapter is unavailable in favor of its quota peer", ({
	onTestFinished,
}) => {
	for (const provider of ["peer-original", "peer-available"]) {
		onTestFinished(registerCollector({ provider, kind: "custom", read: async () => undefined }));
	}
	const declarations = {
		"peer-original": { quotaGroup: "peer-test-group", collector: { id: "unavailable-test-adapter" } },
		"peer-available": { quotaGroup: "peer-test-group" },
	};
	expect(resolveCollectorProvider("peer-original", declarations, new Set())).toBe("peer-available");
});

it("returns no binding if the collector disappears while resolving", ({ onTestFinished }) => {
	const remove = registerCollector({ provider: "transient-adapter", kind: "custom", read: async () => undefined });
	onTestFinished(remove);
	let reads = 0;
	const collectors = new ConsumerCollectors({
		alias: {
			collector: {
				get id() {
					if (++reads === 3) remove();
					return "transient-adapter";
				},
			},
		},
	});
	expect(collectors.resolve("alias")).toEqual({});
});

it("refuses an authorized registration that retired before binding", async () => {
	const remove = registerCollector({ provider: "retired-test-adapter", kind: "custom", read: async () => undefined });
	const registration = registrationFor("retired-test-adapter");
	expect(registration).toBeDefined();
	remove();
	const getAccessToken = vi.fn();
	const usage = new UsageService({ fetch, now: () => NOW, getAccessToken });
	const ctx = {} as ExtensionCommandContext;
	expect(await usage.get(ctx, "new-alias", { registration })).toMatchObject({ status: "unavailable" });
	expect(getAccessToken).not.toHaveBeenCalled();
});

it("covers an alias that reads through a built-in collector", async () => {
	const alias = { provider: "work-claude", id: "model-x" };
	const providers = { [alias.provider]: { collector: { id: "anthropic" } } };
	const off = await router({ providers, profiles: { default: { chain: chain(alias) } } }, { models: [alias] });
	expect(await off.status("refresh")).toContain("work-claude: quota collector off");
	expect(off.fetch).not.toHaveBeenCalled();
	const on = await router(
		{ providers, profiles: { default: { chain: chain(alias), consumerCollectors: ["anthropic"] } } },
		{ models: [alias] },
	);
	expect(await on.status("refresh")).toContain("work-claude: quota collector on for router/default");
	expect(on.urls()).toEqual(["api.anthropic.com"]);
});

it("shows no notice for an API key, which has no subscription to read", async () => {
	const h = await router({ profiles: { default: { chain: chain(SONNET) } } }, { oauth: false });
	expect(await h.status()).not.toContain("quota collector");
});

const schema = JSON.parse(
	readFileSync(new URL("../schemas/subscription-router.schema.json", import.meta.url), "utf8"),
) as TSchema;
const explicit = { chain: chain(SONNET) };

it.each<[string, unknown, Partial<ReturnType<typeof parseConfigDocument>>]>([
	["an explicit profile", { profiles: { mine: { ...explicit, consumerCollectors: ["anthropic"] } } }, {}],
	["an explicit empty list", { profiles: { mine: { ...explicit, consumerCollectors: [] } } }, {}],
	[
		"an automatic tier",
		{ auto: true, profiles: { deep: { consumerCollectors: ["anthropic", "openai-codex"] } } },
		{ profiles: [], tierCollectors: { deep: ["anthropic", "openai-codex"] } },
	],
])("both validators accept %s", (_label, document, expected) => {
	expect(Check(schema, document)).toBe(true);
	expect(parseConfigDocument(document)).toMatchObject(expected);
});

it.each(AUTOMATIC_TIERS)("both validators accept a chainless opt-in for the automatic tier %s", (id) => {
	const document = { auto: true, profiles: { [id]: { consumerCollectors: ["anthropic"] } } };
	expect(Check(schema, document)).toBe(true);
	expect(parseConfigDocument(document)).toMatchObject({ profiles: [], tierCollectors: { [id]: ["anthropic"] } });
});

it.each<[string, unknown]>([
	["an unknown collector", { profiles: { mine: { ...explicit, consumerCollectors: ["google"] } } }],
	["a repeated collector", { profiles: { mine: { ...explicit, consumerCollectors: ["anthropic", "anthropic"] } } }],
	["a list that is not an array", { profiles: { mine: { ...explicit, consumerCollectors: true } } }],
	["a tier entry without auto", { profiles: { deep: { consumerCollectors: ["anthropic"] } } }],
	["a chainless entry that is no tier", { auto: true, profiles: { mine: { consumerCollectors: ["anthropic"] } } }],
	["a tier entry with other keys", { auto: true, profiles: { deep: { consumerCollectors: [], name: "Deep" } } }],
	["a tier entry with an unknown collector", { auto: true, profiles: { deep: { consumerCollectors: ["google"] } } }],
	["a tier entry that opts in to nothing", { auto: true, profiles: { deep: {} } }],
])("both validators reject %s", (_label, document) => {
	expect(Check(schema, document)).toBe(false);
	expect(() => parseConfigDocument(document)).toThrow();
});
