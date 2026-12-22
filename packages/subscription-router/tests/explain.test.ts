/** Status, explain and the decision log print the score and the cause a `Decision` carries (#1874). */
import type { Api, Message, Model } from "@earendil-works/pi-ai";
import {
	buildSessionContext,
	type ExtensionCommandContext,
	type ModelRoute,
	type ModelRouteRequest,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it, vi } from "vitest";
import type { Profile, WindowConfig } from "../src/config.ts";
import { ProviderDenialLatch } from "../src/exhaustion.ts";
import {
	forecastOf,
	formatCause,
	formatDecision,
	formatLearned,
	formatProfile,
	formatScore,
	formatUnobserved,
	isLearnedWindow,
} from "../src/explain.ts";
import { createSubscriptionRouter } from "../src/index.ts";
import { toKnowledge } from "../src/observation.ts";
import type { PolicyV1 } from "../src/policy.ts";
import { type Explanation, type RouteDecision, Router } from "../src/router.ts";
import type { QuotaScore } from "../src/selection.ts";
import { CACHE_TTL_MS, type UsageSnapshot } from "../src/usage.ts";
import { VIRTUAL_SNAPSHOT_TTL_MS, VirtualUsageLedger } from "../src/virtual-usage.ts";
import { CachedUsage, Clock } from "./fixtures/router.ts";

/** Collected usage, a window declared in config and counted locally, and no usage source at all. */
const A = { provider: "provider-a", id: "model-x" };
const B = { provider: "provider-b", id: "model-y" };
const LOCAL = { provider: "provider-c", id: "model-z" };
const UNMEASURED = { provider: "provider-d", id: "model-w" };
const MODELS = [A, B, LOCAL, UNMEASURED];
const DECLARED: WindowConfig[] = [
	{ name: "daily", kind: "rolling", durationMinutes: 1_440, unit: "requests", scope: "provider", limits: 100 },
];
const START = "2030-01-01T00:00:00Z";

const modelOf = (entry: { provider: string; id: string }): Model<Api> =>
	({ ...entry, api: "test" }) as unknown as Model<Api>;

const diversity: PolicyV1 = { version: 1, kind: "diversity-balanced" };

type Route = (request: ModelRouteRequest, ctx: unknown) => Promise<ModelRoute>;

/** A real extension over a frozen clock: `provider-a` 40% used, `provider-b` 50% used, both collected. */
async function extension(profile: Omit<Profile, "id" | "name">) {
	const sessionManager = SessionManager.inMemory();
	const clock = new Clock();
	const usage = new CachedUsage(clock);
	usage.set(A.provider, 40);
	usage.set(B.provider, 50);
	const registerVirtualModel = vi.fn();
	const { pi, commands, handlers } = createRecordingPi({ overrides: { registerVirtualModel } });
	await createSubscriptionRouter({
		config: {
			ok: true,
			profiles: [{ id: "default", name: "default", ...profile }],
			providers: { [LOCAL.provider]: { windows: DECLARED } },
		},
		usage,
		virtualUsage: new VirtualUsageLedger(undefined, clock.now),
		now: clock.now,
	})(pi);
	const notify = vi.fn();
	const entries: RouteDecision[] = [];
	const ctx = {
		scopedModels: [],
		ui: { notify },
		model: modelOf({ provider: "router", id: "default" }),
		sessionManager,
		session: { sessionManager },
		appendEntry: (_type: string, data: RouteDecision) => entries.push(data),
		modelRegistry: {
			getAvailable: () => MODELS.map(modelOf),
			find: (provider: string, id: string) =>
				MODELS.some((entry) => entry.provider === provider && entry.id === id) ? modelOf({ provider, id }) : undefined,
			hasConfiguredAuth: () => true,
		},
	} as unknown as ExtensionCommandContext;
	await handlers.get("session_start")?.[0]?.({ type: "session_start" }, ctx);
	const route = registerVirtualModel.mock.calls[0]?.[0].route as Route;
	return {
		usage,
		clock,
		entries,
		/** The snapshots `router:rpc:usage` replies with: the readings the router itself peeks. */
		snapshots: (): Promise<UsageSnapshot[]> =>
			new Promise((resolve) => {
				pi.events.on("router:rpc:usage:reply:explain", (reply) =>
					resolve((reply as { data: { snapshots: UsageSnapshot[] } }).data.snapshots),
				);
				pi.events.emit("router:rpc:usage", { requestId: "explain" });
			}),
		/** Route one request and record its answer the way the host does. */
		turn: async (reason: "user" | "continuation", previous?: { provider: string; id: string }): Promise<string> => {
			const routed = await route(
				{
					model: modelOf({ provider: "router", id: "default" }),
					thinkingLevel: "medium",
					reason,
					// The session's projected context, as the host routes with it: prompts and answers only here.
					messages: previous ? (buildSessionContext(sessionManager.getBranch()).messages as Message[]) : [],
					...(previous ? { previous: { model: modelOf(previous) } } : {}),
				},
				ctx,
			);
			sessionManager.appendMessage({ role: "user", content: "prompt", timestamp: 0 });
			sessionManager.appendMessage({
				...fauxAssistantMessage("answer"),
				provider: routed.model.provider,
				model: routed.model.id,
				timestamp: clock.now(),
			});
			return `${routed.model.provider}/${routed.model.id}`;
		},
		command: async (action: string): Promise<string[]> => {
			await commands.get("router")?.handler(action, ctx);
			return String(notify.mock.calls.at(-1)?.[0]).split("\n");
		},
		/** `/router status` from the profile's line on: usage lines for the session's providers come first. */
		status: async (): Promise<string[]> => {
			await commands.get("router")?.handler("status", ctx);
			const lines = String(notify.mock.calls.at(-1)?.[0]).split("\n");
			return lines.slice(lines.findIndex((line) => line.startsWith("router/default ")));
		},
	};
}

describe("/router status", () => {
	it("prints each member's unspread score beside its spread, and the score a warm turn was held on", async () => {
		const h = await extension({ chain: [A, B], policy: diversity });
		// With no dispatch heat a spread leaves the score as it is.
		expect(await h.status()).toEqual([
			"router/default (diversity-balanced) -> provider-a/model-x",
			"  provider-a/model-x: score 0.600 (x spread 1.000 = 0.600), limiting weekly",
			"  provider-b/model-y: score 0.500 (x spread 1.000 = 0.500), limiting weekly",
		]);
		expect(await h.turn("user")).toBe("provider-a/model-x");

		// That placement heats `provider-a`: a new session now goes to `provider-b`, inside the band on the higher
		// spread value. This session is warm and on the best member, so its next prompt stays.
		expect(await h.status()).toEqual([
			"router/default (diversity-balanced) -> provider-b/model-y",
			"  provider-a/model-x: score 0.600 (x spread 0.500 = 0.300), limiting weekly",
			"  provider-b/model-y: score 0.500 (x spread 1.000 = 0.500), limiting weekly",
			"this session (router/default, last answered by provider-a/model-x; lines above forecast a new session):",
			"  next prompt -> provider-a/model-x (ranked first)",
			"  next tool continuation -> provider-a/model-x (kept: continuations stay on the model that last answered)",
			"last decisions (newest last):",
			`${START} router/default user -> provider-a/model-x (diversity-balanced; ranked first)`,
			"    provider-a/model-x: score 0.600 (x spread 1.000 = 0.600), limiting weekly, data 0m old",
			"    provider-b/model-y: score 0.500 (x spread 1.000 = 0.500), limiting weekly, data 0m old",
		]);

		// The warm turn is decided on 0.600 against 0.500, and the log prints those first for both members: the
		// chosen model shows the higher score, its lower spread value beside it.
		expect(await h.turn("user", A)).toBe("provider-a/model-x");
		expect((await h.status()).slice(-3)).toEqual([
			`${START} router/default user -> provider-a/model-x (diversity-balanced; ranked first)`,
			"    provider-a/model-x: score 0.600 (x spread 0.500 = 0.300), limiting weekly, data 0m old",
			"    provider-b/model-y: score 0.500 (x spread 1.000 = 0.500), limiting weekly, data 0m old",
		]);

		// A warm session held by the margin says which scores it compared and the threshold to move.
		h.usage.set(A.provider, 45);
		h.usage.set(B.provider, 40);
		expect((await h.status())[4]).toBe(
			"  next prompt -> provider-a/model-x (kept: within the switch margin (0.550 against 0.600, moves above 1.110))",
		);
		// Past the margin it moves, and with every model exhausted the forecast names no route.
		h.usage.set(A.provider, 75);
		expect((await h.status())[4]).toBe("  next prompt -> provider-b/model-y (switched: ranked first)");
		h.usage.set(A.provider, 100);
		h.usage.set(B.provider, 100);
		expect((await h.status()).slice(0, 6)).toEqual([
			"router/default (diversity-balanced) -> exhausted",
			"  provider-a/model-x: weekly exhausted",
			"  provider-b/model-y: weekly exhausted",
			"this session (router/default, last answered by provider-a/model-x; lines above forecast a new session):",
			"  next prompt -> exhausted (every model is unavailable)",
			"  next tool continuation -> exhausted (every model is unavailable)",
		]);
	});

	it("records a legacy continuation kept without scoring, with its cause and no score", async () => {
		const h = await extension({ chain: [A, B], strategy: "balanced" });
		expect(await h.turn("user")).toBe("provider-a/model-x");
		h.usage.set(A.provider, 90);
		expect(await h.turn("continuation", A)).toBe("provider-a/model-x");
		expect((await h.status()).slice(-4)).toEqual([
			`${START} router/default user -> provider-a/model-x (balanced; ranked first)`,
			"    provider-a/model-x: score 0.600, limiting weekly, data 0m old",
			"    provider-b/model-y: score 0.500, limiting weekly, data 0m old",
			`${START} router/default continuation -> provider-a/model-x (balanced; kept: continuations stay on the model that last answered)`,
		]);
		// The session log holds the first pick only: the kept model is the one already persisted.
		expect(h.entries.map((entry) => entry.cause)).toEqual([{ kind: "ranked-first" }]);
	});

	it("prints a reason and no number for a provider with no usage reading", async () => {
		const h = await extension({ chain: [UNMEASURED, LOCAL, A], policy: diversity });
		expect(await h.status()).toEqual([
			"router/default (diversity-balanced) -> provider-c/model-z",
			"  provider-d/model-w: fallback: usage missing",
			"  provider-c/model-z: score 1.000 (x spread 1.000 = 1.000), limiting daily (local)",
			"  provider-a/model-x: score 0.600 (x spread 1.000 = 0.600), limiting weekly",
		]);
		expect(await h.turn("user")).toBe("provider-c/model-z");
		expect((await h.status()).at(-3)).toBe("    provider-d/model-w: fallback: usage missing, no data");
	});
});

describe("/router explain", () => {
	it("reports each reading's real TTL and the cause of the decision", async () => {
		const h = await extension({ chain: [A, LOCAL, UNMEASURED], policy: { version: 1, kind: "remaining-balanced" } });
		const explained = JSON.parse((await h.command("explain default --json")).join("\n")) as Explanation;
		// A collected reading lives for the collector cache's TTL and a locally counted one for the ledger's; a
		// member with no reading reports the TTL a collected one would have.
		expect(explained.members.map(({ model, snapshot }) => [model, snapshot.status, snapshot.ttlMs])).toEqual([
			["provider-a/model-x", "available", CACHE_TTL_MS],
			["provider-c/model-z", "available", VIRTUAL_SNAPSHOT_TTL_MS],
			["provider-d/model-w", "missing", CACHE_TTL_MS],
		]);
		expect([CACHE_TTL_MS, VIRTUAL_SNAPSHOT_TTL_MS]).toEqual([300_000, 60_000]);
		expect(explained).toMatchObject({ chosen: "provider-c/model-z", cause: { kind: "ranked-first" } });
		expect((await h.command("explain default"))[0]).toBe(
			"Cached fresh-dispatch forecast router/default -> provider-c/model-z (ranked first)",
		);

		// The TTL is a field of the snapshot its producer filled in, so a copy of the snapshot still carries it.
		const local = (await h.snapshots()).find((snapshot) => snapshot.provider === LOCAL.provider) as UsageSnapshot;
		const at = h.clock.now();
		for (const copy of [structuredClone(local), { ...local }, JSON.parse(JSON.stringify(local)) as UsageSnapshot]) {
			expect(copy).toEqual(local);
			expect(toKnowledge(copy, LOCAL.id, at, true).reading?.ttlMs).toBe(VIRTUAL_SNAPSHOT_TTL_MS);
			const copied = new Router({ decisionFor: () => ({ block: false }), peek: () => copy }, new ProviderDenialLatch());
			const [row] = copied.explain(
				{ id: "copy", name: "copy", chain: [LOCAL], policy: { version: 1, kind: "remaining-balanced" } },
				{ resolve: modelOf },
			).members;
			expect(row?.snapshot.ttlMs).toBe(VIRTUAL_SNAPSHOT_TTL_MS);
		}

		// A legacy profile re-reads blocked members for display and still reports the decision's cause.
		const legacy = await extension({ chain: [A, B], strategy: "balanced" });
		legacy.usage.set(A.provider, 100);
		legacy.usage.set(B.provider, 100);
		const [head, ...json] = await legacy.command("explain default");
		expect(head).toBe("Cached fresh-dispatch forecast router/default -> exhausted (every model is unavailable)");
		expect(JSON.parse(json.join("\n"))).toMatchObject({ chosen: null, cause: { kind: "exhausted" } });
	});
});

describe("renderers", () => {
	const measured = (score: number, extra: Partial<Extract<QuotaScore, { kind: "measured" }>> = {}): QuotaScore => ({
		kind: "measured",
		score,
		window: "weekly",
		...extra,
	});
	const unknown: QuotaScore = { kind: "fallback", reason: "usage missing" };

	it("formatScore prints the unspread score, then the spread factor and value of a spread one", () => {
		const spread = { value: 0.25, base: 0.5, factor: 0.5 };
		expect(formatScore({ quota: measured(0.5) })).toBe("score 0.500, limiting weekly");
		expect(formatScore({ quota: measured(0.5), spread })).toBe("score 0.500 (x spread 0.500 = 0.250), limiting weekly");
		expect(formatScore({ quota: measured(0.5, { basis: "inferred", stale: 6 * 60_000 }), spread })).toBe(
			"~score 0.500 (x spread 0.500 = 0.250), limiting weekly (estimated), stale 6m",
		);
		expect(formatScore({ quota: measured(0.5, { basis: "observed" }) })).toBe("score 0.500, limiting weekly (local)");
		// No number for a member whose usage cannot rank, whatever else is passed.
		expect(formatScore({ quota: unknown, spread })).toBe("fallback: usage missing");
	});

	it("formatUnobserved prints what was sent and no limit; formatLearned the share or the level being re-checked", () => {
		const sent = (requests: number, tokens: number) => formatUnobserved({ requests, tokens, span: "30d" });
		expect(sent(84, 1_234_567)).toBe("limit not observed; 84 requests, 1.2M tokens in 30d");
		expect(sent(40, 300_499)).toBe("limit not observed; 40 requests, 300k tokens in 30d");
		expect(sent(1, 999)).toBe("limit not observed; 1 request, 999 tokens in 30d");
		expect(sent(0, 0)).toBe("limit not observed; 0 requests, 0 tokens in 30d");
		// Never `1000k`: a count that rounds to a million is one.
		expect(sent(2, 999_500)).toBe("limit not observed; 2 requests, 1.0M tokens in 30d");
		// No percentage and no figure but the two counts and the span's name.
		expect(sent(84, 1_234_567).match(/[\d.]+/g)).toEqual(["84", "1.2", "30"]);

		const learnedAt = Date.parse("2030-12-12T23:59:59Z");
		const quantity = { unit: "requests", limit: 2_000 } as const;
		const month = { name: "30d", usedPercent: 61.6, learnedAt, quantity };
		expect(formatLearned(month)).toBe("~62% of 30d (learned 12 Dec)");
		expect(formatLearned({ ...month, blocks: true })).toBe("~62% of 30d (learned 12 Dec)");
		expect(
			formatLearned({ name: "24h", usedPercent: 60, learnedAt: Date.parse("2030-03-03T00:00:00Z"), quantity }),
		).toBe("~60% of 24h (learned 3 Mar)");
		// A level that is due is a lower bound: the level, its unit and its period, no share and no date.
		expect(formatLearned({ ...month, blocks: false })).toBe("at least 2,000 requests/30d, re-checking");
		expect(formatLearned({ ...month, blocks: false, usedPercent: 100 })).toBe(
			"at least 2,000 requests/30d, re-checking",
		);
		expect(
			formatLearned({ ...month, name: "5h", blocks: false, quantity: { unit: "tokens", limit: 1_234_567.4 } }),
		).toBe("at least 1,234,567 tokens/5h, re-checking");
		expect(formatLearned({ ...month, name: "24h", blocks: false, quantity: { unit: "requests", limit: 49 } })).toBe(
			"at least 49 requests/24h, re-checking",
		);
	});

	it("isLearnedWindow admits only a window that says when its level was learned and what it is", () => {
		const learnedAt = Date.parse("2030-12-12T23:59:59Z");
		const window = { name: "24h", scope: "provider", usedPercent: 60 } as const;
		expect(isLearnedWindow({ ...window, learnedAt, quantity: { unit: "requests", limit: 49 } })).toBe(true);
		expect(isLearnedWindow({ ...window, learnedAt, quantity: { unit: "requests", limit: 0 } })).toBe(true);
		expect(isLearnedWindow({ ...window, quantity: { unit: "requests", limit: 49 } })).toBe(false);
		expect(isLearnedWindow({ ...window, learnedAt, quantity: { unit: "requests" } })).toBe(false);
		expect(isLearnedWindow({ ...window, learnedAt })).toBe(false);
	});

	it("status never prints a learned window that states no level", async () => {
		const learnedAt = Date.parse("2030-12-12T23:59:59Z");
		const clock = new Clock();
		/** A ledger whose learned window lost its level: nothing the status line could print for it. */
		class Levelless extends VirtualUsageLedger {
			quantity: { unit: "requests"; limit?: number } = { unit: "requests" };
			override snapshotFor(): UsageSnapshot<"reported" | "assumed" | "inferred"> {
				const at = clock.now();
				return {
					provider: A.provider,
					status: "available",
					retrievedAt: at,
					expiresAt: at + VIRTUAL_SNAPSHOT_TTL_MS,
					windows: [
						{ name: "24h", scope: "provider", usedPercent: 60, blocks: false, learnedAt, quantity: this.quantity },
					],
				};
			}
		}
		const ledger = new Levelless(undefined, clock.now);
		const { pi, commands, handlers } = createRecordingPi({ overrides: { registerVirtualModel: vi.fn() } });
		await createSubscriptionRouter({
			config: { ok: true, auto: true, profiles: [{ id: "default", name: "default", chain: [A] }] },
			// No collector reads `provider-a`: its limit can only be learned.
			usage: new CachedUsage(clock),
			virtualUsage: ledger,
			now: clock.now,
		})(pi);
		const notify = vi.fn();
		const ctx = {
			scopedModels: [],
			ui: { notify },
			sessionManager: SessionManager.inMemory(),
			modelRegistry: {
				getAvailable: () => [modelOf(A)],
				find: () => modelOf(A),
				hasConfiguredAuth: () => true,
				isUsingOAuth: () => true,
				getProvider: () => ({ auth: { oauth: { isSubscription: true } } }),
			},
		} as unknown as ExtensionCommandContext;
		await handlers.get("session_start")?.[0]?.({ type: "session_start" }, ctx);
		const status = async (): Promise<string | undefined> => {
			await commands.get("router")?.handler("status", ctx);
			return String(notify.mock.calls.at(-1)?.[0])
				.split("\n")
				.find((line) => line.startsWith(`${A.provider}: `));
		};
		// Before the guard this read `at least NaN requests/24h, re-checking`.
		expect(await status()).toBe("provider-a: limit not observed; 0 requests, 0 tokens in 30d");
		ledger.quantity = { unit: "requests", limit: 49 };
		expect(await status()).toBe("provider-a: at least 49 requests/24h, re-checking");
	});

	it("formatCause says what decided, from the cause alone", () => {
		expect(formatCause({ kind: "ranked-first" })).toBe("ranked first");
		expect(formatCause({ kind: "switched" })).toBe("switched: ranked first");
		expect(formatCause({ kind: "exhausted" })).toBe("every model is unavailable");
		expect(formatCause({ kind: "kept", by: "session" })).toBe(
			"kept: this session stays on the model that last answered",
		);
		expect(formatCause({ kind: "kept", by: "direct" })).toBe(
			"kept: direct requests stay on the model that last answered",
		);
		expect(
			formatCause({ kind: "kept", by: "margin", incumbent: measured(0.5), best: measured(0.6), threshold: 0.61 }),
		).toBe("kept: within the switch margin (0.500 against 0.600, moves above 0.610)");
		// Unmeasured scores were not compared against a threshold, and none is printed.
		expect(formatCause({ kind: "kept", by: "margin", incumbent: unknown, best: unknown })).toBe(
			"kept: within the switch margin (fallback: usage missing against fallback: usage missing)",
		);
		// A placement heat moved off the best names both scores and where the band ends, moved session or not.
		const spread = { chosen: measured(0.5), best: measured(0.6), threshold: 0.61 };
		const text = "spread inside the switch margin (0.500 against 0.600, out above 0.610)";
		expect(formatCause({ kind: "spread", ...spread })).toBe(text);
		expect(formatCause({ kind: "switched", spread })).toBe(`switched: ${text}`);
	});

	it("formatDecision, formatProfile and forecastOf read one decision", async () => {
		const h = await extension({ chain: [A, B], policy: diversity });
		await h.turn("user");
		const record = h.entries[0] as RouteDecision;
		expect(formatDecision({ ...record, candidates: record.candidates.map(({ ageMs, ...rest }) => rest) })).toBe(
			[
				`${START} router/default user -> provider-a/model-x (diversity-balanced; ranked first)`,
				"    provider-a/model-x: score 0.600 (x spread 1.000 = 0.600), limiting weekly, no data",
				"    provider-b/model-y: score 0.500 (x spread 1.000 = 0.500), limiting weekly, no data",
			].join("\n"),
		);
		const blocked = { entry: B, reason: "weekly exhausted", quota: true };
		const exhausted = {
			profile: "default",
			strategy: "balanced" as const,
			reason: "user" as const,
			cause: { kind: "exhausted" as const },
			candidates: [],
			blocked: [blocked],
		};
		expect(formatProfile(exhausted)).toEqual([
			"router/default (balanced) -> exhausted",
			"  provider-b/model-y: weekly exhausted",
		]);
		expect(forecastOf(exhausted)).toEqual({ why: "every model is unavailable" });
		expect(
			forecastOf({ ...exhausted, chosen: { entry: A, model: modelOf(A) }, cause: { kind: "switched" }, blocked: [] }),
		).toEqual({ chosen: "provider-a/model-x", why: "switched: ranked first" });
	});
});
