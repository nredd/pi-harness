/**
 * A provider limit the router is never told, behind real sessions (#1882). `tests/hidden-limit.test.ts` feeds the
 * extension's outcome handler by hand; here every refusal crosses stock Pi first: the faux provider's stream, the
 * error message Pi keeps, its retry classifier and the router's own retry route.
 *
 * Each top-level session is `startRouter`: the production router and extension over stock `registerFauxProvider`.
 * The subscription needs no identity stub there: it registers a stock OAuth login marked `isSubscription` and stores
 * an OAuth credential, so the model runtime itself answers `isUsingOAuth`. The provider is `HiddenLimit` wrapped in
 * a `FauxResponseFactory`, and the refusal text is the fixture's, composed by stock `formatProviderError`.
 *
 * Two bursts, and what each proves:
 *
 * - Four top-level sessions prompted together. They are separate sessions that share one ledger, one cooldown
 *   store and one clock as objects, each with its own router instance. It proves concurrent admission against one
 *   ledger with a stock subscription login. It is not child dispatch: no parent turn starts them.
 * - Four children dispatched by one parent turn, through the real `Agent` tool (the subagents package's own
 *   `ScenarioSession` fixture, imported by path as `router-failover.test.ts` does; no package depends on another).
 *   Each child is a real session that loads the router from disk, routes its own `router/<profile>` and reports to
 *   its own router at `message_end`, while the parent's router hears the same response forwarded on
 *   `router:outcome`. A real child takes its providers from `models.json`, where a faux provider cannot be a
 *   subscription login, so here the identity is stubbed: `isUsingOAuth` and `getProvider` are spied on the stock
 *   `ModelRuntime` prototype. Parent and children get one response memory (`observedUsage`), as the sessions of a
 *   process share one, so a forwarded response is not counted twice.
 *
 * Neither burst shows several OS processes: the ledger is one object here, and the file merge between processes
 * is `tests/virtual-usage-merge.test.ts`. Arrival order at the provider is never assumed: each verdict is kept
 * with the actor it was given to, and outcomes are asserted per actor and as totals.
 *
 * Request counts only. Stock faux replaces scripted token usage with an estimate of the prompt, so nothing here
 * asserts a token count; token limits stay at the outcome seam. One fake clock dates every reply and every router
 * reading, `deferred` gates stand in for latency, and nothing sleeps.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { toolCalls } from "@nredd/pi-test-lib/faux";
import {
	type FauxProviderRegistration,
	type FauxResponseFactory,
	fauxAssistantMessage,
} from "@nredd/pi-test-lib/harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import { answer, ScenarioSession, spawn } from "../../../subagents/tests/fixtures/scenario-session.ts";
import { DiversityQueue } from "../../src/diversity.ts";
import { AllowanceCooldown, ProviderDenialLatch } from "../../src/exhaustion.ts";
import { parseAllowanceExhaustion } from "../../src/failure.ts";
import { createSubscriptionRouter, type SubscriptionRouterOptions } from "../../src/index.ts";
import { VirtualUsageLedger } from "../../src/virtual-usage.ts";
import { HIDDEN, type HiddenAdmission, HiddenLimit, LedgerFile, PAID } from "../fixtures/hidden-limit.ts";
import { ledgerHeadroom } from "../fixtures/measured.ts";
import { CachedUsage, Clock, prompt, type RouterScenario, startRouter } from "../fixtures/router.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const T0 = new Clock().now();
/** The refusal as the fixture words it. Stock Pi classes `quota exceeded` as a lasting limit and never retries it. */
const LASTING = (refusal: string): string => refusal;
/** The same refusal in a wording stock Pi does retry, on its leading 429. The router reads both alike. */
const RETRIED = (refusal: string): string => refusal.replace("quota exceeded", "limit reached");

type Session = RouterScenario<readonly FauxProviderRegistration[]>;
type Settings = Parameters<typeof startRouter>[3];

/** One session of the world: its own subscription and paid providers, so concurrent requests never share a queue. */
interface Actor {
	session: Session;
	subscription: FauxProviderRegistration;
	paid: FauxProviderRegistration;
	/** The verdicts this session's own requests were given, in its own order. */
	verdicts: HiddenAdmission[];
}

const sessions: Session[] = [];
afterEach(() => {
	for (const session of sessions.splice(0)) session.cleanup();
});

/** Answer every request with `reply`: a faux script is consumed one step a request, so the step re-arms itself. */
function serve(provider: FauxProviderRegistration, reply: FauxResponseFactory): void {
	const step: FauxResponseFactory = (...request) => {
		provider.appendResponses([step]);
		return reply(...request);
	};
	provider.setResponses([step]);
}

/**
 * The backend both worlds share: one clock, one `HiddenLimit` (a daily request limit the router is not told), the
 * ledger over one in-memory file, and what a test reads back from them.
 */
function hiddenBackend(limit: number) {
	const clock = new Clock();
	const hidden = new HiddenLimit({ unit: "requests", limit, window: "rolling", periodMs: DAY_MS, now: clock.now });
	const file = new LedgerFile();
	const virtualUsage = new VirtualUsageLedger(file, clock.now);
	const backend = {
		clock,
		hidden,
		virtualUsage,
		/** Every verdict the hidden limit gave, in the order requests reached it: no session's order. */
		verdicts: [] as HiddenAdmission[],
		/** How long a verdict takes to come back; nothing unless a test gates it. */
		latency: async (_verdict: HiddenAdmission): Promise<void> => {},
		/** What the ledger last persisted for the subscription. */
		group: () => file.saved()?.groups[HIDDEN.provider],
		/** Requests the ledger counts for the subscription. */
		counted: (): number => file.requests(HIDDEN.provider),
		refusals: (): number => backend.verdicts.filter((verdict) => !verdict.ok).length,
	};
	return backend;
}

/**
 * One daily request limit the router is not told, and what the sessions that `join` share: the clock, the ledger,
 * the allowance cooldowns and the cached usage, which stays empty.
 */
function hiddenWorld(limit: number, wording = LASTING) {
	const backend = hiddenBackend(limit);
	const { clock, hidden, virtualUsage } = backend;
	const cooldowns = new AllowanceCooldown(clock.monotonicNow);
	const usage = new CachedUsage(clock);
	const world = {
		...backend,
		/** Start one more session on the shared state. */
		join: async (settings: Settings = {}): Promise<Actor> => {
			const session = await startRouter(usage, "balanced", [], settings, {
				physical: [{ ...HIDDEN, subscription: true }, PAID],
				auto: true,
				virtualUsage,
				cooldowns,
			});
			sessions.push(session);
			const [subscription, paid] = session.providers;
			if (!subscription || !paid) throw new Error("startRouter registered no physical providers");
			const verdicts: HiddenAdmission[] = [];
			serve(subscription, async (): Promise<AssistantMessage> => {
				// The verdict is taken at request start; only the reply waits.
				const verdict = hidden.admit();
				world.verdicts.push(verdict);
				verdicts.push(verdict);
				await world.latency(verdict);
				return verdict.ok
					? fauxAssistantMessage("answered", { timestamp: clock.now() })
					: fauxAssistantMessage([], {
							stopReason: "error",
							errorMessage: wording(verdict.refusal),
							timestamp: clock.now(),
						});
			});
			serve(paid, () => fauxAssistantMessage("paid", { timestamp: clock.now() }));
			// A minute passes before each retry, so a retried refusal is heard at a later time.
			session.harness.session.subscribe((event) => {
				if (event.type === "auto_retry_start") clock.advance(MINUTE_MS);
			});
			return { session, subscription, paid, verdicts };
		},
	};
	return world;
}

/** One user prompt a minute after the last: who gave the final response, and every failed response before it. */
async function turn(
	world: ReturnType<typeof hiddenWorld>,
	actor: Actor,
): Promise<{ provider: string | undefined; errors: string[] }> {
	const replies = await prompt(actor.session);
	world.clock.advance(MINUTE_MS);
	return {
		provider: replies.at(-1)?.provider,
		errors: replies.flatMap((reply) => (reply.stopReason === "error" ? [reply.errorMessage ?? ""] : [])),
	};
}

/** The `/router status` line of the subscription. */
async function status(actor: Actor): Promise<string | undefined> {
	await actor.session.harness.session.prompt("/router status");
	return actor.session.notifications.at(-1)?.split("\n")[0];
}

describe("a hidden request limit behind real sessions", () => {
	it("is a subscription login to stock Pi, with no identity stub", async () => {
		const actor = await hiddenWorld(3).join();
		const runtime = actor.session.harness.session.modelRuntime;
		expect([HIDDEN, PAID].map(({ provider }) => runtime.isUsingOAuth(provider))).toEqual([true, false]);
		expect(runtime.getProvider(HIDDEN.provider)?.auth.oauth?.isSubscription).toBe(true);
		expect(runtime.isUsingSubscription(HIDDEN.provider)).toBe(true);
	});

	it("learns the limit from one refused turn, then routes around it with no second refusal", async () => {
		const world = hiddenWorld(3);
		const actor = await world.join();
		expect(await status(actor)).toBe("provider-a: limit not observed; 0 requests, 0 tokens in 30d");
		for (let answered = 1; answered <= 3; answered++) {
			expect(await turn(world, actor)).toEqual({ provider: HIDDEN.provider, errors: [] });
			expect(world.counted()).toBe(answered);
		}
		expect(world.group()?.levels).toBeUndefined();

		// The fourth request is over the limit. The turn fails on the subscription: nothing fails over inside it.
		const refusedAt = world.clock.now();
		const refused = await turn(world, actor);
		expect(refused).toEqual({ provider: HIDDEN.provider, errors: ["429: daily quota exceeded, resets in 23h 57m"] });
		// Stock Pi kept the provider's text whole, so the router's parser read its period and its reset.
		expect(parseAllowanceExhaustion(refused.errors[0], refusedAt)).toEqual({ periodMs: DAY_MS, resetAt: T0 + DAY_MS });
		// The level is the three answered requests less the last one, and the refused request counted nothing.
		expect(world.group()?.levels).toMatchObject([{ periodMs: DAY_MS, requests: 2, at: refusedAt }]);
		expect(world.group()?.levels).toHaveLength(1);
		expect(world.group()?.clamp).toEqual({ resetAt: T0 + DAY_MS, hasReset: true });
		expect(world.counted()).toBe(3);
		expect(await status(actor)).toBe("provider-a: ~100% of 24h (learned 1 Jan)");

		for (let later = 1; later <= 3; later++)
			expect(await turn(world, actor)).toEqual({ provider: PAID.provider, errors: [] });
		expect(world.refusals()).toBe(1);
		expect([actor.subscription.state.callCount, actor.paid.state.callCount]).toEqual([4, 3]);
		expect(world.group()?.levels).toMatchObject([{ requests: 2, at: refusedAt }]);
	});

	// A retry stays on the member that failed (README cuts R2-R6), so every retry of a refusal is refused again.
	it.each([
		{ wording: LASTING, text: "quota exceeded", enabled: true, refusals: 1 },
		{ wording: LASTING, text: "quota exceeded", enabled: false, refusals: 1 },
		{ wording: RETRIED, text: "limit reached", enabled: true, refusals: 3 },
		{ wording: RETRIED, text: "limit reached", enabled: false, refusals: 1 },
	])("records $refusals refusal(s) for one over-limit turn worded `$text`, retry enabled: $enabled", async (row) => {
		const world = hiddenWorld(3, row.wording);
		const actor = await world.join({ retry: { enabled: row.enabled, maxRetries: 2, baseDelayMs: 0 } });
		for (let answered = 1; answered <= 3; answered++) await turn(world, actor);
		const refusedAt = world.clock.now();

		const refused = await turn(world, actor);
		expect(refused.provider).toBe(HIDDEN.provider);
		expect(refused.errors).toHaveLength(row.refusals);
		expect(refused.errors.every((error) => error.includes(row.text))).toBe(true);
		expect(world.refusals()).toBe(row.refusals);
		expect(actor.session.harness.eventsOfType("auto_retry_start")).toHaveLength(row.refusals - 1);
		expect([actor.subscription.state.callCount, actor.paid.state.callCount]).toEqual([3 + row.refusals, 0]);
		// Each refusal is learned again from the same usage: one level, the same measure, the time of the last one.
		const lastAt = refusedAt + (row.refusals - 1) * MINUTE_MS;
		expect(world.group()?.levels).toMatchObject([{ periodMs: DAY_MS, requests: 2, at: lastAt }]);
		expect(world.group()?.levels).toHaveLength(1);
		expect(world.group()?.clamp).toEqual({ resetAt: T0 + DAY_MS, hasReset: true });
		expect(world.counted()).toBe(3);

		expect(await turn(world, actor)).toEqual({ provider: PAID.provider, errors: [] });
		expect(world.refusals()).toBe(row.refusals);
	});

	// The sessions are prompted in a different order each row. Neither order is the order they reach the provider
	// in, which nothing promises, so each verdict is read from the actor it was given to.
	it.each([{ order: [0, 1, 2, 3] }, { order: [3, 1, 0, 2] }])(
		"a burst of four sessions prompted in order $order overshoots by the requests in flight, learns low, and late answers raise the level",
		async ({ order }) => {
			const LIMIT = 4;
			const world = hiddenWorld(LIMIT);
			const actors = [await world.join(), await world.join(), await world.join(), await world.join()];
			const [first] = actors as [Actor, ...Actor[]];
			for (let answered = 1; answered <= 2; answered++) await turn(world, first);
			const before = world.verdicts.length;

			// Four requests start before any outcome is heard. Refusals come back once all four are in flight; the
			// admitted answers are slower still.
			const inFlight = deferred();
			const answers = deferred();
			world.latency = async (verdict) => {
				if (world.verdicts.length - before === actors.length) inFlight.resolve();
				await inFlight.promise;
				if (verdict.ok) await answers.promise;
			};
			const turns = new Map(order.map((index) => [actors[index] as Actor, prompt((actors[index] as Actor).session)]));
			const admitted = (actor: Actor): boolean => actor.verdicts.at(-1)?.ok === true;
			try {
				// A request that never reaches the subscription never opens the gate; a turn that settles first says so.
				await Promise.race([inFlight.promise, ...turns.values()]);
				expect(world.verdicts.length - before, "requests that reached the subscription").toBe(actors.length);
				// Only the refused sessions can finish yet: wait for exactly those, whoever they are.
				await Promise.all(actors.filter((actor) => !admitted(actor)).map((actor) => turns.get(actor)));

				// A router that heard each outcome before the next request would be refused once. This one is refused twice.
				const overshoot = world.refusals();
				expect(overshoot).toBe(2);
				expect(overshoot).toBeLessThanOrEqual(actors.length);
				expect(actors.filter(admitted)).toHaveLength(LIMIT - 2);
				// Only the two answers before the burst are counted yet, so both refusals measure one: a level learned low.
				expect(world.counted()).toBe(2);
				expect(world.group()?.levels).toMatchObject([{ periodMs: DAY_MS, requests: 1 }]);
				expect(world.group()?.clamp).toBeDefined();
			} finally {
				// Whatever failed above, no session is left waiting on the gate or on its answer.
				inFlight.resolve();
				answers.resolve();
			}

			// Each late answer started above the level and raises it, up to the level a serial run learns: limit - 1.
			for (const actor of actors) {
				const replies = await turns.get(actor);
				expect(replies?.map(({ provider, stopReason }) => `${provider} ${stopReason}`)).toEqual([
					admitted(actor) ? "provider-a stop" : "provider-a error",
				]);
			}
			expect(world.counted()).toBe(LIMIT);
			expect(world.group()?.levels).toMatchObject([{ periodMs: DAY_MS, requests: LIMIT - 1 }]);
			expect(world.group()?.levels).toHaveLength(1);
			// An answer clears the clamp, so from here the level alone keeps every session off the subscription.
			expect(world.group()?.clamp).toBeUndefined();
			expect(await status(first)).toBe("provider-a: ~100% of 24h (learned 1 Jan)");
			world.latency = async () => {};
			for (const actor of actors) expect(await turn(world, actor)).toEqual({ provider: PAID.provider, errors: [] });
			expect(world.refusals()).toBe(2);
			expect(actors.map((actor) => actor.paid.state.callCount)).toEqual([1, 1, 1, 1]);
		},
	);
});

/** The settings file and the global a disk-loaded child router reads its options from (`fixtures/tier-router.ts`). */
const CHILD_ROUTER = fileURLToPath(new URL("./fixtures/tier-router.ts", import.meta.url));
const CHILD_OPTIONS = Symbol.for("pi-harness:tier-router");

/**
 * One parent session whose turns dispatch children with the real `Agent` tool. Child `k` routes `router/child-<k>`,
 * whose chain is its own `sub-<k>` and `paid-<k>` faux providers, so requests in flight together never share a
 * script; the config puts every `sub-<k>` in one quota group, which makes them one subscription to the ledger.
 */
async function childWorld(limit: number, count: number) {
	const numbers = Array.from({ length: count }, (_, index) => index + 1);
	const fixture = new ScenarioSession();
	const backend = hiddenBackend(limit);
	const { clock, hidden, virtualUsage } = backend;
	const options: SubscriptionRouterOptions = {
		config: {
			ok: true,
			auto: true,
			providers: Object.fromEntries(numbers.map((k) => [`sub-${k}`, { quotaGroup: HIDDEN.provider }])),
			profiles: numbers.map((k) => ({
				id: `child-${k}`,
				name: `Child ${k}`,
				strategy: "balanced" as const,
				chain: [
					{ provider: `sub-${k}`, id: HIDDEN.id },
					{ provider: `paid-${k}`, id: PAID.id },
				],
			})),
		},
		usage: new CachedUsage(clock),
		tracker: new ProviderDenialLatch(),
		virtualUsage,
		cooldowns: new AllowanceCooldown(clock.monotonicNow),
		// One memory of ledgered responses for the parent's router and every child's, as in one process.
		observedUsage: new WeakMap(),
		now: clock.now,
	};
	Reflect.set(globalThis, CHILD_OPTIONS, options);
	writeFileSync(
		join(fixture.agentDir, "settings.json"),
		JSON.stringify({ extensions: [CHILD_ROUTER], retry: { enabled: false } }),
	);
	const world = {
		...backend,
		/** The verdicts child `k`'s own requests were given. */
		given: new Map(numbers.map((k) => [k, [] as HiddenAdmission[]])),
	};
	const paid = numbers.map((k) => {
		const provider = fixture.physical(`paid-${k}`, PAID.id);
		serve(provider, () => fauxAssistantMessage("paid", { timestamp: clock.now() }));
		return provider;
	});
	for (const k of numbers) {
		serve(fixture.physical(`sub-${k}`, HIDDEN.id), async (): Promise<AssistantMessage> => {
			const verdict = hidden.admit();
			world.verdicts.push(verdict);
			world.given.get(k)?.push(verdict);
			await world.latency(verdict);
			return verdict.ok
				? fauxAssistantMessage("answered", { timestamp: clock.now() })
				: fauxAssistantMessage([], { stopReason: "error", errorMessage: verdict.refusal, timestamp: clock.now() });
		});
	}
	// A child's providers come from `models.json`, which cannot hold a subscription login: stub the identity.
	const stock = ModelRuntime.prototype.getProvider;
	const spies = [
		vi.spyOn(ModelRuntime.prototype, "isUsingOAuth").mockImplementation((provider) => provider.startsWith("sub-")),
		vi.spyOn(ModelRuntime.prototype, "getProvider").mockImplementation(function (this: ModelRuntime, provider) {
			return provider.startsWith("sub-")
				? ({ auth: { oauth: { isSubscription: true } } } as ReturnType<typeof stock>)
				: stock.call(this, provider);
		}),
	];
	const dispose = async (): Promise<void> => {
		await fixture.dispose();
		for (const spy of spies) spy.mockRestore();
		Reflect.deleteProperty(globalThis, CHILD_OPTIONS);
		Reflect.deleteProperty(globalThis, Symbol.for("pi-subagents:manager"));
	};
	try {
		const parent = await fixture.start({ noRouter: true, factories: [createSubscriptionRouter(options)] });
		// The parent answers a prompt with its next scripted reply, and every completion notice with a word.
		const script: AssistantMessage[] = [];
		serve(parent.faux, () => script.shift() ?? answer("noted"));
		// One object: the provider scripts above read `latency` from it when a test replaces it.
		return Object.assign(world, {
			paid,
			dispose,
			/** One parent turn that dispatches these children together; each child's record, by its number. */
			dispatch: async (children: readonly number[]) => {
				await parent.session.agent.waitForIdle();
				script.push(
					toolCalls(...children.map((k) => spawn(`child ${k}`, { model: `router/child-${k}` }))),
					answer("dispatched"),
				);
				const before = parent.session.messages.length;
				await parent.session.prompt("dispatch the children");
				const records = parent.session.messages
					.slice(before)
					.flatMap((message) => (message.role === "toolResult" && message.toolName === "Agent" ? message.content : []))
					.flatMap((part) => (part.type === "text" ? [part.text.match(/Agent ID: (\S+)/)?.[1]] : []))
					.map((id) => fixture.record(id ?? "the Agent tool returned no child"));
				return new Map(
					children.map((k) => {
						const record = records.find(({ description }) => description === `child ${k}`);
						if (!record) throw new Error(`child ${k} was not dispatched`);
						return [k, record] as const;
					}),
				);
			},
		});
	} catch (error) {
		await dispose();
		throw error;
	}
}

describe("diversity-balanced behind real sessions", () => {
	it("keeps a warm session on a member through its refusal, then moves it to the other subscription within five minutes", async () => {
		const other = { provider: "provider-c", id: "model-x" };
		async function world() {
			const clock = new Clock();
			const hidden = new HiddenLimit({
				unit: "requests",
				limit: 1,
				window: "rolling",
				periodMs: DAY_MS,
				now: clock.now,
			});
			const virtualUsage = new VirtualUsageLedger(new LedgerFile(), clock.now);
			const diversity = new DiversityQueue(clock.now);
			const usage = new CachedUsage(clock);
			usage.set(other.provider, 20);
			async function join() {
				const session = await startRouter(
					usage,
					{ version: 1, kind: "diversity-balanced" },
					[],
					{},
					{
						physical: [{ ...HIDDEN, subscription: true }, { ...other, subscription: true }, PAID],
						auto: true,
						virtualUsage,
						diversity,
					},
				);
				sessions.push(session);
				const [subscription, second, paid] = session.providers;
				if (!subscription || !second || !paid) throw new Error("startRouter registered no physical providers");
				serve(subscription, () => {
					const verdict = hidden.admit();
					return verdict.ok
						? fauxAssistantMessage("answered", { timestamp: clock.now() })
						: fauxAssistantMessage([], { stopReason: "error", errorMessage: verdict.refusal, timestamp: clock.now() });
				});
				serve(second, () => fauxAssistantMessage("second", { timestamp: clock.now() }));
				serve(paid, () => fauxAssistantMessage("paid", { timestamp: clock.now() }));
				return { session, subscription, second, paid };
			}
			const warm = await join();
			const fresh = await join();
			const ask = async (actor: typeof warm) => {
				const replies = await prompt(actor.session);
				clock.advance(MINUTE_MS);
				return replies.map((reply) => `${reply.provider}:${reply.stopReason}`);
			};
			return { hidden, warm, fresh, ask };
		}

		ledgerHeadroom(HIDDEN.provider, 20);
		const warmWorld = await world();
		const control = await world();
		for (const w of [warmWorld, control]) expect(await w.ask(w.warm)).toEqual([`${HIDDEN.provider}:stop`]);
		// Same clock, headroom, ledger and dispatch heat; only the control's stock-Pi session has no history.
		expect(await control.ask(control.fresh)).toEqual([`${other.provider}:stop`]);
		expect(await warmWorld.ask(warmWorld.warm)).toEqual([`${HIDDEN.provider}:error`]);
		expect(await warmWorld.ask(warmWorld.warm)).toEqual([`${other.provider}:stop`]);
		expect(warmWorld.hidden.admit().ok).toBe(false);
		expect(
			[warmWorld.warm.subscription, warmWorld.warm.second, warmWorld.warm.paid].map((p) => p.state.callCount),
		).toEqual([2, 1, 0]);
	});
});

describe("a hidden request limit behind children dispatched in one parent turn", () => {
	let world: Awaited<ReturnType<typeof childWorld>> | undefined;
	afterEach(async () => {
		await world?.dispose();
		world = undefined;
	});

	it("overshoots by the children in flight, learns low, counts each response once, and late answers raise the level", async () => {
		const LIMIT = 4;
		const CHILDREN = [1, 2, 3, 4];
		const w = await childWorld(LIMIT, CHILDREN.length);
		world = w;
		/** Where a settled child ran and how it ended. */
		const outcome = (record: ReturnType<ScenarioSession["record"]>) =>
			`${record.invocation?.modelId} ${record.status}${record.error ? `: ${record.error}` : ""}`;

		// One turn dispatches two children, and both are answered: two of the four are used.
		const warm = await w.dispatch([1, 2]);
		await Promise.all([...warm.values()].map((record) => record.promise));
		expect([...warm.values()].map(outcome)).toEqual(["sub-1/model-x completed", "sub-2/model-x completed"]);
		// Each answer reached the ledger twice, from the child and forwarded by its parent, and counts once.
		expect(w.counted()).toBe(2);
		expect(w.group()?.levels).toBeUndefined();
		w.clock.advance(MINUTE_MS);
		const before = w.verdicts.length;

		// The next turn dispatches four. Refusals come back once all four are in flight; the answers are slower.
		const inFlight = deferred();
		const answers = deferred();
		w.latency = async (verdict) => {
			if (w.verdicts.length - before === CHILDREN.length) inFlight.resolve();
			await inFlight.promise;
			if (verdict.ok) await answers.promise;
		};
		const burst = await w.dispatch(CHILDREN);
		const admitted = (k: number): boolean => w.given.get(k)?.at(-1)?.ok === true;
		try {
			// A request that never reaches the subscription never opens the gate; a child that settles first says so.
			await Promise.race([inFlight.promise, ...[...burst.values()].map((record) => record.promise)]);
			expect(w.verdicts.length - before, "requests that reached the subscription").toBe(CHILDREN.length);
			// Only the refused children can settle yet: wait for exactly those, whichever they are.
			const refused = CHILDREN.filter((k) => !admitted(k));
			await Promise.all(refused.map((k) => burst.get(k)?.promise));

			// Two were left, four were sent: two refusals, at most the four in flight, whichever children they hit.
			const overshoot = w.refusals();
			expect(overshoot).toBe(2);
			expect(overshoot).toBeLessThanOrEqual(CHILDREN.length);
			expect(refused).toHaveLength(2);
			for (const k of refused)
				expect(outcome(burst.get(k) as never)).toBe(
					`sub-${k}/model-x error: 429: daily quota exceeded, resets in 23h 59m`,
				);
			// Both refusals measure the two answers of the first turn less the last: a level learned low.
			expect(w.counted()).toBe(2);
			expect(w.group()?.levels).toMatchObject([{ periodMs: DAY_MS, requests: 1 }]);
			expect(w.group()?.levels).toHaveLength(1);
			expect(w.group()?.clamp).toBeDefined();
		} finally {
			inFlight.resolve();
			answers.resolve();
		}

		// The two late answers each started above the level and raise it to what a serial run learns: limit - 1.
		await Promise.all([...burst.values()].map((record) => record.promise));
		for (const k of CHILDREN.filter(admitted))
			expect(outcome(burst.get(k) as never)).toBe(`sub-${k}/model-x completed`);
		expect(w.counted()).toBe(LIMIT);
		expect(w.group()?.levels).toMatchObject([{ periodMs: DAY_MS, requests: LIMIT - 1 }]);
		expect(w.group()?.clamp).toBeUndefined();

		// From here the level alone keeps every child off the subscription: a third turn of four is all paid.
		w.latency = async () => {};
		w.clock.advance(MINUTE_MS);
		const later = await w.dispatch(CHILDREN);
		await Promise.all([...later.values()].map((record) => record.promise));
		expect([...later.values()].map(outcome)).toEqual(CHILDREN.map((k) => `paid-${k}/model-x completed`));
		expect(w.refusals()).toBe(2);
		expect(w.counted()).toBe(LIMIT);
		expect(w.paid.map((provider) => provider.state.callCount)).toEqual([1, 1, 1, 1]);
	});
});
