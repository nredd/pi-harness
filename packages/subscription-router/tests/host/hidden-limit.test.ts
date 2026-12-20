/**
 * A provider limit the router is never told, behind real sessions (#1882). `tests/hidden-limit.test.ts` feeds the
 * extension's outcome handler by hand; here every refusal crosses stock Pi first: the faux provider's stream, the
 * error message Pi keeps, its retry classifier and the router's own retry route.
 *
 * Each session is `startRouter`: the production router and extension over stock `registerFauxProvider`. The
 * subscription needs no identity stub: it registers a stock OAuth login marked `isSubscription` and stores an OAuth
 * credential, so the model runtime itself answers `isUsingOAuth`. The provider is `HiddenLimit` wrapped in a
 * `FauxResponseFactory`, and the refusal text is the fixture's, composed by stock `formatProviderError`.
 *
 * Request counts only. Stock faux replaces scripted token usage with an estimate of the prompt, so nothing here
 * asserts a token count; token limits stay at the outcome seam. One fake clock dates every reply and every router
 * reading, `deferred` gates stand in for latency, and nothing sleeps.
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { deferred } from "@nredd/pi-test-lib/deferred";
import {
	type FauxProviderRegistration,
	type FauxResponseFactory,
	fauxAssistantMessage,
} from "@nredd/pi-test-lib/harness";
import { afterEach, describe, expect, it } from "vitest";
import { AllowanceCooldown } from "../../src/exhaustion.ts";
import { parseAllowanceExhaustion } from "../../src/failure.ts";
import { VirtualUsageLedger, type VirtualUsagePersisted } from "../../src/virtual-usage.ts";
import { HIDDEN, type HiddenAdmission, HiddenLimit, PAID } from "../fixtures/hidden-limit.ts";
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
 * One daily request limit the router is not told, and what the sessions that `join` share: the clock, the ledger,
 * the allowance cooldowns and the cached usage, which stays empty.
 */
function hiddenWorld(limit: number, wording = LASTING) {
	const clock = new Clock();
	const hidden = new HiddenLimit({ unit: "requests", limit, window: "rolling", periodMs: DAY_MS, now: clock.now });
	let saved: VirtualUsagePersisted | undefined;
	const virtualUsage = new VirtualUsageLedger(
		{
			load: () => undefined,
			save: (state) => {
				saved = structuredClone(state);
			},
		},
		clock.now,
	);
	const cooldowns = new AllowanceCooldown(clock.monotonicNow);
	const usage = new CachedUsage(clock);
	const world = {
		clock,
		/** Every verdict the hidden limit gave, in request-start order. */
		verdicts: [] as HiddenAdmission[],
		/** How long a verdict takes to come back; nothing unless a test gates it. */
		latency: async (_verdict: HiddenAdmission): Promise<void> => {},
		/** What the ledger last persisted for the subscription. */
		group: () => saved?.groups[HIDDEN.provider],
		/** Requests the ledger counts for the subscription. */
		counted: (): number => (world.group()?.buckets ?? []).reduce((sum, bucket) => sum + bucket.r, 0),
		refusals: (): number => world.verdicts.filter((verdict) => !verdict.ok).length,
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
			serve(subscription, async (): Promise<AssistantMessage> => {
				// The verdict is taken at request start; only the reply waits.
				const verdict = hidden.admit();
				world.verdicts.push(verdict);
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
			return { session, subscription, paid };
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

	it("a burst overshoots by the requests in flight, learns low, and late answers raise the level", async () => {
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
		const turns = actors.map((actor) => prompt(actor.session));
		await inFlight.promise;
		const burst = world.verdicts.slice(before);
		const refused = turns.filter((_, index) => !burst[index]?.ok);
		await Promise.all(refused);

		// A router that heard each outcome before the next request would be refused once. This one is refused twice.
		const overshoot = world.refusals();
		expect(overshoot).toBe(2);
		expect(overshoot).toBeLessThanOrEqual(actors.length);
		expect(burst.filter((verdict) => verdict.ok)).toHaveLength(LIMIT - 2);
		// Only the two answers before the burst are counted yet, so both refusals measure one: a level learned low.
		expect(world.counted()).toBe(2);
		expect(world.group()?.levels).toMatchObject([{ periodMs: DAY_MS, requests: 1 }]);
		expect(world.group()?.clamp).toBeDefined();

		// Each late answer started above the level and raises it, up to the level a serial run learns: limit - 1.
		answers.resolve();
		const replies = await Promise.all(turns);
		expect(replies.map((reply) => reply.map(({ provider, stopReason }) => `${provider} ${stopReason}`))).toEqual([
			["provider-a stop"],
			["provider-a stop"],
			["provider-a error"],
			["provider-a error"],
		]);
		expect(world.counted()).toBe(LIMIT);
		expect(world.group()?.levels).toMatchObject([{ periodMs: DAY_MS, requests: LIMIT - 1 }]);
		expect(world.group()?.levels).toHaveLength(1);
		// An answer clears the clamp, so from here the level alone keeps every session off the subscription.
		expect(world.group()?.clamp).toBeUndefined();
		expect(await status(first)).toBe("provider-a: ~100% of 24h (learned 1 Jan)");
		world.latency = async () => {};
		for (const actor of actors) expect(await turn(world, actor)).toEqual({ provider: PAID.provider, errors: [] });
		expect(world.refusals()).toBe(overshoot);
		expect(actors.map((actor) => actor.paid.state.callCount)).toEqual([1, 1, 1, 1]);
	});
});
