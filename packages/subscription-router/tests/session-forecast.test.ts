/** `/router status` names the route a continuing session uses, so it agrees with what dispatches (#1861). */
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
import type { Profile } from "../src/config.ts";
import { DEFAULTS } from "../src/defaults.ts";
import { DiversityQueue } from "../src/diversity.ts";
import { ProviderDenialLatch } from "../src/exhaustion.ts";
import { forecastOf } from "../src/explain.ts";
import { createSubscriptionRouter } from "../src/index.ts";
import { type RouteEnv, Router } from "../src/router.ts";
import { optedIn } from "./fixtures/consumer-collectors.ts";
import { CachedUsage, Clock } from "./fixtures/router.ts";

const NEW = { provider: "anthropic", id: "claude-sonnet-5-5" };
const OLD = { provider: "openai-codex", id: "gpt-6-terra" };
const STICKY = "kept: continuations stay on the model that last answered";
/** A session answered within the warm span holds inside the margin: 0.8 against the new model's 0.9. */
const MARGIN = "kept: within the switch margin (0.800 against 0.900, moves above 0.970)";

const modelOf = (entry: { provider: string; id: string }): Model<Api> =>
	({ ...entry, api: "test" }) as unknown as Model<Api>;

const profile: Profile = {
	id: "default",
	name: "default",
	chain: [NEW, OLD],
	policy: { version: 1, kind: "diversity-balanced", switchMargin: 0.2, stickiness: "continuation" },
};

type Route = (request: ModelRouteRequest, ctx: unknown) => Promise<ModelRoute>;

/** A real extension whose session last answered on `OLD`, before `NEW` has credentials. */
async function continuingSession(
	record: (session: SessionManager) => void = (session) => answeredBy(session, OLD),
	promptCache?: Model<Api>["promptCache"],
) {
	const sessionManager = SessionManager.inMemory();
	record(sessionManager);
	const clock = new Clock();
	const usage = new CachedUsage(clock);
	usage.set(NEW.provider, 10);
	usage.set(OLD.provider, 20);
	const registerVirtualModel = vi.fn();
	const { pi, commands, handlers } = createRecordingPi({ overrides: { registerVirtualModel } });
	await createSubscriptionRouter({
		config: { ok: true, profiles: [optedIn(profile), { id: "empty", name: "empty", chain: [] }] },
		usage,
		now: clock.now,
	})(pi);
	const signedIn = new Set([OLD.provider]);
	const selection = { model: modelOf({ provider: "router", id: "default" }) as Model<Api> | undefined };
	const notify = vi.fn();
	const ctx = {
		scopedModels: [],
		ui: { notify },
		get model() {
			return selection.model;
		},
		sessionManager,
		modelRegistry: {
			getAvailable: () => [NEW, OLD].filter((entry) => signedIn.has(entry.provider)).map(modelOf),
			find: (provider: string, id: string) =>
				[NEW, OLD].some((entry) => entry.provider === provider && entry.id === id)
					? { ...modelOf({ provider, id }), ...(promptCache ? { promptCache } : {}) }
					: undefined,
			hasConfiguredAuth: (model: Model<Api>) => signedIn.has(model.provider),
		},
	} as unknown as ExtensionCommandContext;
	await handlers.get("session_start")?.[0]?.({ type: "session_start" }, ctx);
	const route = registerVirtualModel.mock.calls[0]?.[0].route as Route;
	const dispatch = async (reason: "user" | "continuation", previous?: { provider: string; id: string }) => {
		const routed = await route(
			{
				model: modelOf({ provider: "router", id: "default" }),
				thinkingLevel: "medium",
				reason,
				// What the host routes with: the session's projected context (prompts and answers only here), the last
				// response's time included.
				messages: previous ? (buildSessionContext(sessionManager.getBranch()).messages as Message[]) : [],
				...(previous ? { previous: { model: modelOf(previous) } } : {}),
			},
			ctx,
		);
		return `${routed.model.provider}/${routed.model.id}`;
	};
	const status = async (action = "status"): Promise<string> => {
		await commands.get("router")?.handler(action, ctx);
		return notify.mock.calls.at(-1)?.[0] as string;
	};
	const session = (text: string): string[] => {
		const lines = text.split("\n");
		const start = lines.findIndex((line) => line.startsWith("this session"));
		return start === -1 ? [] : lines.slice(start, start + 3);
	};
	return { clock, usage, signedIn, selection, dispatch, status, session };
}

type Answer = Parameters<typeof fauxAssistantMessage>;

/** Append a response from `entry`, ended as the fixture clock starts, and return its entry id. */
function respond(
	session: SessionManager,
	entry: { provider: string; id: string },
	content: Answer[0] = "answer",
	options?: Answer[1],
): string {
	return session.appendMessage({
		...fauxAssistantMessage(content, options),
		provider: entry.provider,
		model: entry.id,
		timestamp: new Clock().now() - 1_000,
		durationMs: 1_000,
	});
}

function prompt(session: SessionManager, text: string): string {
	return session.appendMessage({ role: "user", content: text, timestamp: 0 });
}

function answeredBy(session: SessionManager, entry: { provider: string; id: string }): void {
	prompt(session, "first prompt");
	respond(session, entry);
}

describe("/router status for a continuing session", () => {
	it("keeps the previous model after a sign-in and says so, matching what dispatches", async () => {
		const h = await continuingSession();
		expect(await h.dispatch("user")).toBe("openai-codex/gpt-6-terra");

		// Sign in to the provider ranked first, as `/login` then `/reload` would.
		h.signedIn.add(NEW.provider);
		const text = await h.status();
		expect(text).toContain("router/default (diversity-balanced) -> anthropic/claude-sonnet-5-5");
		expect(h.session(text)).toEqual([
			"this session (router/default, last answered by openai-codex/gpt-6-terra; lines above forecast a new session):",
			`  next prompt -> openai-codex/gpt-6-terra (${MARGIN})`,
			`  next tool continuation -> openai-codex/gpt-6-terra (${STICKY})`,
		]);
		// Status forecasts without recording dispatch heat, and the requests go where it said.
		expect(await h.dispatch("continuation", OLD)).toBe("openai-codex/gpt-6-terra");
		expect(await h.dispatch("user", OLD)).toBe("openai-codex/gpt-6-terra");
		// A new session and a subagent admitted from this one carry no previous response: both rank afresh.
		expect(await h.dispatch("user")).toBe("anthropic/claude-sonnet-5-5");

		// `/router reset` clears local denials, cooldowns and heat, not the session's last response: warmth is the
		// response's, so the session still holds.
		await h.status("reset");
		expect(h.session(await h.status()).slice(1)).toEqual([
			`  next prompt -> openai-codex/gpt-6-terra (${MARGIN})`,
			`  next tool continuation -> openai-codex/gpt-6-terra (${STICKY})`,
		]);
		expect(await h.dispatch("continuation", OLD)).toBe("openai-codex/gpt-6-terra");
		expect(await h.dispatch("user", OLD)).toBe("openai-codex/gpt-6-terra");

		// Past the warm span of its last response the cache is gone: the next prompt is placed like a new session's.
		h.clock.advance(DEFAULTS.warmSessionMs);
		expect(h.session(await h.status()).slice(1)).toEqual([
			"  next prompt -> anthropic/claude-sonnet-5-5 (switched: ranked first)",
			`  next tool continuation -> openai-codex/gpt-6-terra (${STICKY})`,
		]);
		expect(await h.dispatch("user", OLD)).toBe("anthropic/claude-sonnet-5-5");
	});

	it("forecasts and routes a session refused since its last answer as warm, and a silent one as cold", async () => {
		const MINUTE = 60_000;
		/** A session answered as the clock starts, then refused at each of `refusedAfter`, now six minutes on. */
		const refused = async (...refusedAfter: number[]) => {
			const h = await continuingSession((session) => {
				answeredBy(session, OLD);
				for (const after of refusedAfter) {
					prompt(session, "again");
					session.appendMessage({
						...fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 quota exceeded" }),
						provider: OLD.provider,
						model: OLD.id,
						timestamp: new Clock().now() + after,
					});
				}
			});
			h.signedIn.add(NEW.provider);
			h.clock.advance(6 * MINUTE);
			return { next: h.session(await h.status())[1], routed: await h.dispatch("user", OLD) };
		};
		// Six minutes after its answer the session is cold; a refusal three minutes in carried its warmth on.
		expect(await refused()).toEqual({
			next: "  next prompt -> anthropic/claude-sonnet-5-5 (switched: ranked first)",
			routed: "anthropic/claude-sonnet-5-5",
		});
		expect(await refused(3 * MINUTE)).toEqual({
			next: expect.stringContaining("  next prompt -> openai-codex/gpt-6-terra (kept: within the switch margin"),
			routed: "openai-codex/gpt-6-terra",
		});
		// A refusal a whole span after the answer found the session cold, and leaves it cold.
		expect(await refused(DEFAULTS.warmSessionMs)).toEqual({
			next: "  next prompt -> anthropic/claude-sonnet-5-5 (switched: ranked first)",
			routed: "anthropic/claude-sonnet-5-5",
		});
	});

	it("forecasts a session on the long cache tier as warm past the five minute span", async () => {
		vi.stubEnv("PI_CACHE_RETENTION", "long");
		try {
			const h = await continuingSession(undefined, { short: 300, long: 3600 });
			h.signedIn.add(NEW.provider);
			h.clock.advance(40 * 60_000);
			expect(h.session(await h.status())[1]).toContain("  next prompt -> openai-codex/gpt-6-terra (kept");
			h.clock.advance(21 * 60_000);
			expect(h.session(await h.status())[1]).toContain("  next prompt -> anthropic/claude-sonnet-5-5 (switched");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("moves the next prompt, not a running continuation, once the new model clears the switch margin", async () => {
		const h = await continuingSession();
		h.signedIn.add(NEW.provider);
		h.usage.set(OLD.provider, 60);
		expect(h.session(await h.status()).slice(1)).toEqual([
			"  next prompt -> anthropic/claude-sonnet-5-5 (switched: ranked first)",
			`  next tool continuation -> openai-codex/gpt-6-terra (${STICKY})`,
		]);
		expect(await h.dispatch("continuation", OLD)).toBe("openai-codex/gpt-6-terra");
		expect(await h.dispatch("user", OLD)).toBe("anthropic/claude-sonnet-5-5");

		// An exhausted previous model releases the continuation too.
		h.usage.set(OLD.provider, 100);
		expect(h.session(await h.status()).slice(1)).toEqual([
			"  next prompt -> anthropic/claude-sonnet-5-5 (switched: ranked first)",
			"  next tool continuation -> anthropic/claude-sonnet-5-5 (switched: ranked first)",
		]);
		expect(await h.dispatch("continuation", OLD)).toBe("anthropic/claude-sonnet-5-5");

		// With every model exhausted the forecast says so instead of naming a route.
		h.usage.set(NEW.provider, 100);
		expect(h.session(await h.status()).slice(1)).toEqual([
			"  next prompt -> exhausted (every model is unavailable)",
			"  next tool continuation -> exhausted (every model is unavailable)",
		]);
		await expect(h.dispatch("continuation", OLD)).rejects.toThrow("every model is unavailable");
	});

	it("reads the last successful response the way the host does", async () => {
		const failedLater = await continuingSession((session) => {
			answeredBy(session, OLD);
			session.appendCustomEntry("router:decision", {});
			respond(session, NEW, [], { stopReason: "error" });
			respond(session, NEW, [], { stopReason: "aborted" });
		});
		failedLater.signedIn.add(NEW.provider);
		expect(failedLater.session(await failedLater.status())[0]).toContain("last answered by openai-codex/gpt-6-terra");

		// No response yet, an unregistered responder, or a selection that is not a routable profile: nothing to add.
		const fresh = await continuingSession((session) => {
			prompt(session, "hello");
		});
		expect(fresh.session(await fresh.status())).toEqual([]);
		const unregistered = await continuingSession((session) =>
			answeredBy(session, { provider: "retired", id: "model" }),
		);
		expect(unregistered.session(await unregistered.status())).toEqual([]);
		for (const model of [modelOf(OLD), modelOf({ provider: "router", id: "empty" }), undefined]) {
			const other = await continuingSession();
			other.selection.model = model;
			expect(other.session(await other.status())).toEqual([]);
		}
	});
});

describe("/router status after a compaction", () => {
	it("forecasts from the compacted context the host routes with, not the raw branch", async () => {
		// The compaction summarizes the only successful response away: the host passes the route no previous
		// model, so the session ranks as a new one and status must not claim it keeps the old model.
		const summarized = await continuingSession((session) => {
			answeredBy(session, OLD);
			const kept = prompt(session, "second prompt");
			respond(session, OLD, [], { stopReason: "aborted" });
			session.appendCompaction("summary", kept, 1000);
		});
		summarized.signedIn.add(NEW.provider);
		expect(summarized.session(await summarized.status())).toEqual([]);
		expect(await summarized.dispatch("user")).toBe("anthropic/claude-sonnet-5-5");

		// A compaction that keeps the response, or one answered after it, still names that model.
		const kept = await continuingSession((session) => {
			prompt(session, "first prompt");
			const first = respond(session, NEW);
			session.appendCompaction("summary", first, 1000);
		});
		kept.signedIn.add(NEW.provider);
		expect(kept.session(await kept.status())[0]).toContain("last answered by anthropic/claude-sonnet-5-5");
		const later = await continuingSession((session) => {
			prompt(session, "first prompt");
			const first = respond(session, NEW);
			session.appendCompaction("summary", first, 1000);
			answeredBy(session, OLD);
		});
		expect(later.session(await later.status())[0]).toContain("last answered by openai-codex/gpt-6-terra");
	});
});

describe("forecastOf", () => {
	const env: RouteEnv = { resolve: modelOf, quotaGroup: (model) => model.provider };
	const routerFor = (usage: CachedUsage, clock: Clock) =>
		new Router(usage, new ProviderDenialLatch(), clock.now, undefined, undefined, new DiversityQueue(clock.now));

	it("explains session stickiness, legacy affinity and a missing previous response", () => {
		const clock = new Clock();
		const usage = new CachedUsage(clock);
		usage.set(NEW.provider, 10);
		usage.set(OLD.provider, 90);
		const router = routerFor(usage, clock);
		const session: Profile = {
			...profile,
			policy: { version: 1, kind: "diversity-balanced", stickiness: "session" },
		};
		expect(forecastOf(router.decide(session, env, { reason: "user", previous: OLD }))).toEqual({
			chosen: "openai-codex/gpt-6-terra",
			why: "kept: this session stays on the model that last answered",
		});
		expect(forecastOf(router.decide(session, env, { reason: "continuation", previous: OLD })).why).toBe(STICKY);
		expect(forecastOf(router.decide(session, env, { reason: "user", previous: undefined }))).toEqual({
			chosen: "anthropic/claude-sonnet-5-5",
			why: "ranked first",
		});

		// Legacy profiles keep an eligible previous model on a continuation without scoring.
		const ordered: Profile = { id: "ordered", name: "ordered", chain: [NEW, OLD] };
		expect(forecastOf(router.decide(ordered, env, { reason: "continuation", previous: OLD }))).toEqual({
			chosen: "openai-codex/gpt-6-terra",
			why: STICKY,
		});
		expect(forecastOf(router.decide(ordered, env, { reason: "user", previous: OLD }))).toEqual({
			chosen: "anthropic/claude-sonnet-5-5",
			why: "switched: ranked first",
		});
		// A previous model that simply ranks first is not "kept".
		expect(forecastOf(router.decide(ordered, env, { reason: "user", previous: NEW })).why).toBe("ranked first");
		const balanced: Profile = { ...ordered, strategy: "balanced" };
		expect(forecastOf(router.decide(balanced, env, { reason: "direct", previous: OLD })).why).toBe(
			"kept: direct requests stay on the model that last answered",
		);
		usage.set(NEW.provider, 100);
		usage.set(OLD.provider, 100);
		expect(forecastOf(router.decide(ordered, env, { reason: "user", previous: OLD }))).toEqual({
			why: "every model is unavailable",
		});
	});
});
