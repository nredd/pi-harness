/** One `Observation` per decision: one window and stale-grace rule, one impure read, one clock read (#1871). */
import { readFileSync } from "node:fs";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it, vi } from "vitest";
import type { Profile, WindowConfig } from "../src/config.ts";
import { AllowanceCooldown, ProviderDenialLatch } from "../src/exhaustion.ts";
import { createSubscriptionRouter } from "../src/index.ts";
import { type Knowledge, STALE_GRACE_MS, toKnowledge, type WindowObservation } from "../src/observation.ts";
import { compilePolicy, evaluateObservation } from "../src/policy.ts";
import { type RouteDecision, type RouteEnv, Router, type UsageDecider } from "../src/router.ts";
import { UsageService, type UsageSnapshot, type UsageWindow } from "../src/usage.ts";
import { VirtualUsageLedger } from "../src/virtual-usage.ts";
import { optedIn } from "./fixtures/consumer-collectors.ts";
import { remainingMetric, scoreQuota } from "./fixtures/hand-stated.ts";
import { CachedUsage, Clock } from "./fixtures/router.ts";

const AT = 1_800_000_000_000;
const A = { provider: "provider-a", id: "model-x" };
const B = { provider: "provider-b", id: "model-y" };
const C = { provider: "provider-c", id: "model-z" };

const modelOf = (entry: { provider: string; id: string }): Model<Api> =>
	({ ...entry, api: "test" }) as unknown as Model<Api>;

const window = (over: Partial<UsageWindow> = {}): UsageWindow => ({
	name: "weekly",
	scope: "provider",
	usedPercent: 40,
	...over,
});

const snapshot = (over: Partial<UsageSnapshot> = {}): UsageSnapshot => ({
	provider: A.provider,
	status: "available",
	retrievedAt: AT,
	expiresAt: AT + 60_000,
	windows: [window()],
	...over,
});

const observed = (over: Partial<WindowObservation> = {}): WindowObservation => ({
	name: "weekly",
	scope: "provider",
	index: 0,
	used: 40,
	resetAt: null,
	durationMs: null,
	measurement: "reported",
	active: true,
	blocks: false,
	...over,
});

const reading = (over: Partial<NonNullable<Knowledge["reading"]>> = {}) => ({
	status: "available" as const,
	retrievedAt: AT,
	expiresAt: AT + 60_000,
	...over,
});

describe("toKnowledge", () => {
	it.each<[string, UsageSnapshot | undefined, boolean, Knowledge]>([
		["nothing cached", undefined, true, { unknown: "usage missing", unlimited: false, windows: [] }],
		["a fresh reading", snapshot(), true, { reading: reading(), unlimited: false, windows: [observed()] }],
		[
			"a reading whose producer stated its TTL",
			snapshot({ ttlMs: 60_000 }),
			true,
			{ reading: reading({ ttlMs: 60_000 }), unlimited: false, windows: [observed()] },
		],
		[
			"a failed read still lists its windows",
			snapshot({ status: "error" }),
			true,
			{ reading: reading({ status: "error" }), unknown: "usage error", unlimited: false, windows: [observed()] },
		],
		[
			"an unavailable read",
			snapshot({ status: "unavailable", windows: [] }),
			true,
			{ reading: reading({ status: "unavailable" }), unknown: "usage unavailable", unlimited: false, windows: [] },
		],
		[
			"an expired reading exactly at the grace",
			snapshot({ status: "stale", retrievedAt: AT - STALE_GRACE_MS }),
			false,
			{
				reading: reading({ status: "stale", retrievedAt: AT - STALE_GRACE_MS }),
				staleMs: STALE_GRACE_MS,
				unlimited: false,
				windows: [observed()],
			},
		],
		[
			"an expired reading one millisecond past the grace",
			snapshot({ retrievedAt: AT - STALE_GRACE_MS - 1 }),
			false,
			{
				reading: reading({ retrievedAt: AT - STALE_GRACE_MS - 1 }),
				unknown: "usage stale",
				unlimited: false,
				windows: [observed()],
			},
		],
		[
			"a reading past the grace that the caller observed fresh",
			snapshot({ retrievedAt: AT - STALE_GRACE_MS - 1 }),
			true,
			{ reading: reading({ retrievedAt: AT - STALE_GRACE_MS - 1 }), unlimited: false, windows: [observed()] },
		],
		[
			"an expired reading retrieved in the future",
			snapshot({ retrievedAt: AT + 1000 }),
			false,
			{ reading: reading({ retrievedAt: AT + 1000 }), staleMs: 0, unlimited: false, windows: [observed()] },
		],
		[
			"fresh unlimited credits",
			snapshot({ windows: [], credits: { available: true, unlimited: true } }),
			true,
			{ reading: reading(), unlimited: true, windows: [] },
		],
		[
			"expired unlimited credits",
			snapshot({ windows: [], credits: { available: true, unlimited: true } }),
			false,
			{ reading: reading(), staleMs: 0, unlimited: false, windows: [] },
		],
		[
			"a positive balance that is not unlimited",
			snapshot({ windows: [], credits: { available: true, unlimited: false } }),
			true,
			{ reading: reading(), unlimited: false, windows: [] },
		],
	])("projects %s", (_label, cached, fresh, expected) => {
		expect(toKnowledge(cached, A.id, AT, fresh)).toEqual(expected);
	});

	it.each<[string, UsageWindow[], WindowObservation[]]>([
		["a provider window", [window()], [observed()]],
		[
			"a model window of the model's family",
			[window({ scope: "model", families: ["other", "x"] })],
			[observed({ scope: "model" })],
		],
		["a model window of another family", [window({ scope: "model", families: ["y"] })], []],
		["a model window with no families", [window({ scope: "model" })], []],
		[
			"the snapshot position of each applicable window",
			[window({ scope: "model", families: ["y"] }), window({ name: "daily" })],
			[observed({ name: "daily", index: 1 })],
		],
		["no usage", [window({ usedPercent: 0 })], [observed({ used: 0 })]],
		["usage at the limit", [window({ usedPercent: 100 })], [observed({ used: 100, blocks: true })]],
		["usage past the limit, unclamped", [window({ usedPercent: 101 })], [observed({ used: 101, blocks: true })]],
		["usage just under the limit", [window({ usedPercent: 99.99 })], [observed({ used: 99.99 })]],
		["usage that is not a number", [window({ usedPercent: Number.NaN })], [observed({ used: null })]],
		["negative usage", [window({ usedPercent: -1 })], [observed({ used: null })]],
		[
			"infinite usage, which blocks but does not rank",
			[window({ usedPercent: Number.POSITIVE_INFINITY })],
			[observed({ used: null, blocks: true })],
		],
		["a reset still ahead", [window({ resetAt: AT + 1 })], [observed({ resetAt: AT + 1 })]],
		["a reset at the instant", [window({ resetAt: AT })], [observed({ resetAt: AT, active: false })]],
		["a reset that passed", [window({ resetAt: AT - 1 })], [observed({ resetAt: AT - 1, active: false })]],
		["a reset that is not finite", [window({ resetAt: Number.NaN })], [observed()]],
		["a duration", [window({ durationMs: 60_000 })], [observed({ durationMs: 60_000 })]],
		["a duration that is not finite", [window({ durationMs: Number.POSITIVE_INFINITY })], [observed()]],
		["a reported figure", [window({ basis: "reported" })], [observed()]],
		["a locally counted figure", [window({ basis: "observed" })], [observed({ measurement: "declared" })]],
		["an inferred figure", [window({ basis: "inferred" })], [observed({ measurement: "estimated" })]],
	])("observes %s", (_label, windows, expected) => {
		expect(toKnowledge(snapshot({ windows }), A.id, AT, true).windows).toEqual(expected);
	});

	it("gives a limiting window its own measurement when another window shares its name", () => {
		const shared = snapshot({
			windows: [window({ usedPercent: 10, basis: "observed" }), window({ usedPercent: 60, basis: "inferred" })],
		});
		const member = { ref: A, index: 0, filters: [], snapshot: shared, fresh: true };
		expect(remainingMetric(member, "binding", AT)).toEqual({
			kind: "measured",
			value: 0.4,
			limiters: ["weekly"],
			basis: "inferred",
		});
		expect(scoreQuota(A, shared, AT, true)).toMatchObject({ score: 0.4, basis: "inferred" });
	});

	it("imports nothing from node", () => {
		const source = readFileSync(new URL("../src/observation.ts", import.meta.url), "utf8");
		expect(source).toContain("import type");
		expect(source).not.toMatch(/from\s+["']node:|require\(|import\(/);
	});
});

describe("Router.observe", () => {
	const chain: Profile = { id: "default", name: "default", chain: [A, B, C] };
	const policy: Profile = { ...chain, policy: { version: 1, kind: "remaining-balanced" } };
	const env: RouteEnv = {
		resolve: (entry) => (entry.id === C.id ? undefined : modelOf(entry)),
		quotaGroup: (model) => `group-${model.provider}`,
	};

	function fixture() {
		const clock = new Clock();
		const usage = new CachedUsage(clock);
		usage.set(A.provider, 100);
		usage.set(B.provider, 50);
		usage.set(C.provider, 20);
		const tracker = new ProviderDenialLatch();
		return { clock, usage, tracker, router: new Router(usage, tracker, clock.now) };
	}

	it("captures every member's verdicts and knowledge at one instant", () => {
		const { clock, router } = fixture();
		const at = clock.now();
		const weekly = observed({ resetAt: at + 3_600_000, durationMs: 3_600_000 });
		const read = { status: "available" as const, retrievedAt: at, expiresAt: at + 60_000 };
		expect(router.observe(policy, env)).toEqual({
			at,
			members: [
				{
					ref: A,
					index: 0,
					model: modelOf(A),
					quotaGroup: "group-provider-a",
					filters: [
						{ name: "registered-authenticated", result: { outcome: "pass" } },
						{ name: "confirmed-quota", result: { outcome: "pass" } },
						{
							name: "cached-exhaustion",
							result: { outcome: "reject", reason: "weekly exhausted", recheckAt: at + 3_600_000 },
						},
					],
					knowledge: { reading: read, unlimited: false, windows: [{ ...weekly, used: 100, blocks: true }] },
				},
				{
					ref: B,
					index: 1,
					model: modelOf(B),
					quotaGroup: "group-provider-b",
					filters: [
						{ name: "registered-authenticated", result: { outcome: "pass" } },
						{ name: "confirmed-quota", result: { outcome: "pass" } },
						{ name: "cached-exhaustion", result: { outcome: "pass" } },
					],
					knowledge: { reading: read, unlimited: false, windows: [{ ...weekly, used: 50 }] },
				},
				{
					ref: C,
					index: 2,
					filters: [
						{
							name: "registered-authenticated",
							result: { outcome: "reject", reason: "not available (unknown model or no credentials)" },
						},
						...(["confirmed-quota", "cached-exhaustion"] as const).map((name) => ({
							name,
							result: { outcome: "unknown", reason: "not evaluated after registry rejection", rule: "reject" },
						})),
					],
					knowledge: { reading: read, unlimited: false, windows: [{ ...weekly, used: 20 }] },
				},
			],
		});
	});

	it("reads no usage for a denied provider, nor for a member a legacy profile cannot choose", () => {
		const { router, tracker, usage } = fixture();
		tracker.deny(B.provider);
		const peek = vi.spyOn(usage, "peek");
		const { at, members } = router.observe(chain, { resolve: modelOf });
		expect(members.map((member) => member.knowledge.unknown)).toEqual(["usage missing", "usage missing", undefined]);
		expect(members.map((member) => member.filters[0]?.name)).toEqual([
			"registered-authenticated",
			"provider-denied",
			"registered-authenticated",
		]);
		expect(members.map((member) => member.model)).toEqual([modelOf(A), undefined, modelOf(C)]);
		expect(members.map((member) => "quotaGroup" in member)).toEqual([false, false, false]);
		// `decisionFor` reads the cache itself for each undenied member; only the eligible one is read to rank. Every
		// read is told the observation's instant.
		expect(peek.mock.calls).toEqual([
			[A.provider, at],
			[C.provider, at],
			[C.provider, at],
		]);
	});

	it("takes the freshness verdict of each cached reading", () => {
		const { router, usage } = fixture();
		usage.set(B.provider, 50, "available", 60_000);
		const { members } = router.observe(policy, env);
		expect(members.map((member) => member.knowledge.staleMs)).toEqual([undefined, 60_000, undefined]);
	});

	it.each([
		["legacy", chain],
		["policy", policy],
	])("is what decide evaluates and what blockedBy reports (%s)", (_label, profile) => {
		const { router } = fixture();
		const observation = router.observe(profile, env);
		const decision = router.decide(profile, env);
		expect(decision.evaluation).toEqual(
			evaluateObservation(compilePolicy(profile), observation, { reason: "user", previous: undefined }).evaluation,
		);
		expect(decision.chosen?.entry).toBe(B);
		expect(decision.blocked).toEqual([
			{ entry: A, reason: "weekly exhausted", resetAt: observation.at + 3_600_000, quota: true },
			{ entry: C, reason: "not available (unknown model or no credentials)", quota: false },
		]);
		expect(decision.candidates.map((candidate) => [candidate.entry, candidate.model, candidate.ageMs])).toEqual([
			[B, modelOf(B), 0],
		]);
		expect(router.blockedBy(A, env)).toEqual({ reason: "weekly exhausted", resetAt: observation.at + 3_600_000 });
		expect(router.blockedBy(B, env)).toBeUndefined();
	});
});

describe("one clock read per decision", () => {
	const ordered: Profile = { id: "default", name: "default", chain: [A, B] };
	const remaining: Profile = { ...ordered, policy: { version: 1, kind: "remaining-balanced" } };
	const env: RouteEnv = { resolve: modelOf, isSubscriptionOAuth: () => true };
	const request = {
		model: modelOf({ provider: "router", id: "default" }),
		thinkingLevel: "medium" as const,
		messages: [],
	};

	/** A clock that never returns the same instant twice, so a second read cannot pass for the first. */
	function fixture(blocked: string[] = []) {
		let reads = 0;
		const now = () => AT + reads++;
		const usage: UsageDecider = {
			decisionFor: (model) =>
				blocked.includes(model.provider) ? { block: true, window: "weekly", resetAt: AT + 60_000 } : { block: false },
			peek: (provider) => snapshot({ provider }),
		};
		const cooldowns = new AllowanceCooldown(() => 0);
		const blocking = vi.spyOn(cooldowns, "blocking");
		const recorded: RouteDecision[] = [];
		const router = new Router(usage, new ProviderDenialLatch(), now, (decision) => recorded.push(decision), cooldowns);
		const cooldownReads = () => blocking.mock.calls.map(([provider, at]) => [provider, at - AT]);
		return { router, cooldowns, cooldownReads, recorded, reads: () => reads };
	}

	it("scores a chain on one read", () => {
		const h = fixture();
		const decision = h.router.decide(remaining, env);
		expect(h.reads()).toBe(1);
		expect(decision.evaluation?.at).toBe(AT);
		expect(decision.candidates.map((candidate) => candidate.ageMs)).toEqual([0, 0]);
		expect(h.cooldownReads()).toEqual([
			[A.provider, 0],
			[B.provider, 0],
		]);
		expect(h.router.observe(ordered, env).at).toBe(AT + 1);
		h.router.pick(ordered, env);
		expect(h.reads()).toBe(3);
	});

	it("keeps or releases a legacy continuation on one read", () => {
		const h = fixture();
		expect(h.router.decide(ordered, env, { reason: "continuation", previous: B }).cause).toEqual({
			kind: "kept",
			by: "continuation",
		});
		expect(h.reads()).toBe(1);
		expect(h.cooldownReads()).toEqual([[B.provider, 0]]);
		// A cooling incumbent falls through to the chain, which is observed at the instant the shortcut was.
		h.cooldowns.record(B.provider, AT, AT + 60_000);
		const released = h.router.decide(ordered, env, { reason: "continuation", previous: B });
		expect(released).toMatchObject({ chosen: { entry: A }, cause: { kind: "switched" } });
		expect(released.evaluation?.at).toBe(AT + 1);
		expect(h.reads()).toBe(2);
		expect(h.cooldownReads().slice(1)).toEqual([
			[B.provider, 1],
			[A.provider, 1],
			[B.provider, 1],
		]);
	});

	it("admits or refuses on one read, wait check included", () => {
		const h = fixture([A.provider, B.provider]);
		const profiles = new Map([[ordered.id, ordered]]);
		expect(h.router.admit("router/default", profiles, env)).toEqual({ ok: false, resetAt: AT + 60_000, wait: true });
		expect(h.reads()).toBe(1);
		expect(h.router.admit("provider-a/model-x", profiles, env)).toEqual({
			ok: false,
			resetAt: AT + 60_000,
			wait: true,
		});
		expect(h.reads()).toBe(2);
		expect(h.router.blockedBy(A, env)).toEqual({ reason: "weekly exhausted", resetAt: AT + 60_000 });
		expect(h.reads()).toBe(3);
		// Nothing to decide, nothing read.
		expect(h.router.admit("router/unknown", profiles, env)).toEqual({ ok: true });
		expect(h.router.admit("malformed", profiles, env)).toEqual({ ok: true });
		expect(h.reads()).toBe(3);
	});

	it("routes a v1 policy on one read; a legacy record is stamped with its own", async () => {
		const h = fixture();
		await h.router.route(remaining, { ...request, reason: "user" }, env);
		expect(h.reads()).toBe(1);
		expect(h.recorded[0]).toMatchObject({ at: AT, evaluation: { at: AT } });
		await h.router.route(ordered, { ...request, reason: "user" }, env);
		expect(h.reads()).toBe(3);
		expect(h.recorded[1]?.at).toBe(AT + 2);
	});
});

describe("one clock read per decision, through the extension", () => {
	const RESET = Date.parse("2030-01-02T00:00:00Z");
	const HOUR = 3_600_000;
	/** Collected by the built-in collector: a real `UsageService` cache entry. */
	const COLLECTED = { provider: "anthropic", id: "model-x" };
	/** Counted by the local ledger against a declared calendar window that resets at `RESET`. */
	const LEDGERED = { provider: "provider-c", id: "model-z" };
	const DAILY: WindowConfig[] = [
		{
			name: "daily",
			kind: "calendar",
			resetRule: { at: "00:00", timeZone: "UTC", every: "day" },
			unit: "requests",
			scope: "provider",
			limits: 1,
		},
	];
	type Route = (request: ModelRouteRequest, ctx: unknown) => Promise<ModelRoute>;

	/**
	 * The real extension over the real usage cache and ledger, all on one clock. Once `straddle` is called the clock
	 * returns the last millisecond before `RESET` on its next read and a later millisecond on every read after, so
	 * a decision that reads it twice sees its full window both exhausted and reset.
	 */
	async function extension(first: { provider: string; id: string }, profile: Pick<Profile, "strategy" | "policy">) {
		let reads: number | undefined;
		let total = 0;
		const now = (): number => {
			total++;
			return reads === undefined ? RESET - HOUR : RESET - 1 + reads++;
		};
		const usage = new UsageService({
			now,
			monotonicNow: () => 0,
			fetch: async () =>
				new Response(JSON.stringify({ five_hour: { utilization: 100, resets_at: new Date(RESET).toISOString() } })),
			getAccessToken: async () => "synthetic",
		});
		const virtualUsage = new VirtualUsageLedger(undefined, now);
		virtualUsage.record({ quotaGroup: LEDGERED.provider, modelId: LEDGERED.id, at: RESET - HOUR, requests: 1 });
		const registerVirtualModel = vi.fn();
		const { pi, commands, handlers } = createRecordingPi({ overrides: { registerVirtualModel } });
		await createSubscriptionRouter({
			config: {
				ok: true,
				profiles: [optedIn({ id: "default", name: "default", chain: [first, B], ...profile })],
				providers: { [LEDGERED.provider]: { windows: DAILY } },
			},
			usage,
			virtualUsage,
			now,
		})(pi);
		const notify = vi.fn();
		const entries: RouteDecision[] = [];
		const members = [first, B];
		const ctx = {
			scopedModels: [],
			ui: { notify },
			sessionManager: {},
			session: { sessionManager: {} },
			appendEntry: (_type: string, data: RouteDecision) => entries.push(data),
			modelRegistry: {
				getAvailable: () => members.map(modelOf),
				find: (provider: string, id: string) =>
					members.some((entry) => entry.provider === provider && entry.id === id)
						? modelOf({ provider, id })
						: undefined,
				hasConfiguredAuth: () => true,
			},
		} as unknown as ExtensionCommandContext;
		await handlers.get("session_start")?.[0]?.({ type: "session_start" }, ctx);
		expect((await usage.get(ctx, COLLECTED.provider)).windows).toMatchObject([{ usedPercent: 100, resetAt: RESET }]);
		const route = registerVirtualModel.mock.calls[0]?.[0].route as Route;
		return {
			entries,
			/** Reads of the clock since `straddle`. */
			reads: () => reads,
			total: () => total,
			straddle: () => {
				reads = 0;
			},
			settle: () => {
				reads = undefined;
			},
			route: async (): Promise<string> => {
				const routed = await route(
					{
						model: modelOf({ provider: "router", id: "default" }),
						thinkingLevel: "medium",
						reason: "user",
						messages: [],
					},
					ctx,
				);
				return `${routed.model.provider}/${routed.model.id}`;
			},
			command: async (action: string): Promise<string> => {
				await commands.get("router")?.handler(action, ctx);
				return String(notify.mock.calls.at(-1)?.[0]);
			},
			admit: (): Promise<{ data: unknown }> =>
				new Promise((resolve) => {
					pi.events.on("router:rpc:admit:reply:clock", (reply) => resolve(reply as { data: unknown }));
					pi.events.emit("router:rpc:admit", { requestId: "clock", model: "router/default" });
				}),
		};
	}

	it("reads no clock in the usage cache once told the instant, for a quota-group peer too", async () => {
		const now = vi.fn(() => AT);
		const usage = new UsageService({
			now,
			monotonicNow: () => 0,
			fetch: async () =>
				new Response(
					JSON.stringify({ rate_limit: { primary_window: { used_percent: 100, reset_at: AT / 1000 + 60 } } }),
				),
			getAccessToken: async () => "synthetic",
		});
		usage.setSubscriptionOAuthProviders(new Set(["openai"]));
		const read = await usage.get({} as ExtensionCommandContext, "openai-codex");
		expect(read.windows).toMatchObject([{ usedPercent: 100, resetAt: AT + 60_000 }]);
		now.mockClear();
		// `openai` on subscription OAuth shares the collected reading of `openai-codex`.
		const peers = ["openai-codex", "openai"].map((provider) => ({ provider, id: "model-x" }));
		for (const model of peers) {
			expect(usage.peek(model.provider, AT + 1)).toBe(read);
			expect(usage.decisionFor(model, undefined, AT + 1)).toMatchObject({ block: true });
		}
		expect(now).not.toHaveBeenCalled();
		// Any other caller is not a decision and reads the clock here: once for a reading and its verdict.
		expect(usage.decisionFor(peers[1] as (typeof peers)[number])).toMatchObject({ block: true });
		expect(now).toHaveBeenCalledTimes(1);
		// Told the reset's own instant, the same reading no longer blocks: nothing waits for the clock to get there.
		for (const model of peers) expect(usage.decisionFor(model, undefined, AT + 60_000)).toEqual({ block: false });
		expect(now).toHaveBeenCalledTimes(1);
	});

	const sources = [
		["a collected reading", COLLECTED, "five_hour"],
		["a ledger reading", LEDGERED, "daily"],
	] as const;

	it.each(sources)(
		"judges and ranks a full window at the one instant the decision read, with %s",
		async (_label, first, name) => {
			const h = await extension(first, { policy: { version: 1, kind: "strict-priority" } });
			// Well before the reset the window is full and blocks, whatever the clock does.
			expect(JSON.parse(await h.command("explain default --json"))).toMatchObject({ chosen: "provider-b/model-y" });
			h.straddle();
			// The decision reads the clock at the last millisecond before the reset: there the window still blocks.
			// Read again a millisecond later it has reset, so a second read admitted the member the first one ranked full.
			expect(await h.route()).toBe("provider-b/model-y");
			expect(h.reads()).toBe(1);
			expect(h.entries.at(-1)).toMatchObject({
				at: RESET - 1,
				chosen: "provider-b/model-y",
				blocked: [{ model: `${first.provider}/${first.id}`, reason: `${name} exhausted` }],
				evaluation: {
					at: RESET - 1,
					members: [
						{
							eligible: false,
							filters: [
								{ name: "registered-authenticated", result: { outcome: "pass" } },
								{ name: "confirmed-quota", result: { outcome: "pass" } },
								{
									name: "cached-exhaustion",
									result: { outcome: "reject", reason: `${name} exhausted`, recheckAt: RESET },
								},
							],
							windows: [{ name, usedPercent: 100, resetAt: RESET, active: true }],
						},
						{ eligible: true },
					],
				},
			});
			// One millisecond on, every reader agrees the window is over.
			expect(await h.route()).toBe(`${first.provider}/${first.id}`);
		},
	);

	it.each(sources)(
		"keeps a legacy route, status, explain and admission on one instant, with %s",
		async (_label, first, name) => {
			const h = await extension(first, { strategy: "ordered" });
			const blocked = `${first.provider}/${first.id}: ${name} exhausted`;
			h.straddle();
			expect(await h.route()).toBe("provider-b/model-y");
			// The pinned legacy record is stamped when it is recorded: one read for the decision, one for the stamp.
			expect(h.reads()).toBe(2);
			expect(h.entries.at(-1)).toMatchObject({
				at: RESET,
				chosen: "provider-b/model-y",
				blocked: [{ model: `${first.provider}/${first.id}`, reason: `${name} exhausted` }],
			});

			h.straddle();
			const explained = JSON.parse(await h.command("explain default --json")) as {
				at: number;
				chosen: string;
				members: { eligible: boolean; windows: { active: boolean; usedPercent: number }[] }[];
			};
			expect(explained).toMatchObject({ at: RESET - 1, chosen: "provider-b/model-y" });
			expect(explained.members[0]).toMatchObject({ eligible: false, windows: [{ usedPercent: 100, active: true }] });

			h.straddle();
			expect((await h.admit()).data).toEqual({ ok: true, resolvedModel: "provider-b/model-y" });

			// Status reads the clock for its own lines first; its profile decision still sees one instant.
			h.settle();
			const before = h.total();
			expect(await h.command("status")).toContain(
				`router/default (ordered) -> provider-b/model-y\n  provider-b/model-y: fallback: usage missing\n  ${blocked}`,
			);
			expect(h.total()).toBeGreaterThan(before);
		},
	);
});
