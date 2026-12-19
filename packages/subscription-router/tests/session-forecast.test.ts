/** `/router status` names the route a continuing session uses, so it agrees with what dispatches (#1861). */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it, vi } from "vitest";
import type { Profile } from "../src/config.ts";
import { DiversityQueue } from "../src/diversity.ts";
import { ProviderDenialLatch } from "../src/exhaustion.ts";
import { createSubscriptionRouter } from "../src/index.ts";
import { type RouteEnv, Router } from "../src/router.ts";
import { CachedUsage, Clock } from "./fixtures/router.ts";

const NEW = { provider: "anthropic", id: "claude-sonnet-5-5" };
const OLD = { provider: "openai-codex", id: "gpt-6-terra" };
const STICKY = "kept: continuations stay on the model that last answered";
const MARGIN = "kept: no other model outranks it by the switch margin";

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
async function continuingSession(branch: () => unknown[] = () => answeredBy(OLD)) {
	const clock = new Clock();
	const usage = new CachedUsage(clock);
	usage.set(NEW.provider, 10);
	usage.set(OLD.provider, 20);
	const registerVirtualModel = vi.fn();
	const { pi, commands, handlers } = createRecordingPi({ overrides: { registerVirtualModel } });
	await createSubscriptionRouter({
		config: { ok: true, profiles: [profile, { id: "empty", name: "empty", chain: [] }] },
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
		sessionManager: { getBranch: () => branch() },
		modelRegistry: {
			getAvailable: () => [NEW, OLD].filter((entry) => signedIn.has(entry.provider)).map(modelOf),
			find: (provider: string, id: string) =>
				[NEW, OLD].some((entry) => entry.provider === provider && entry.id === id)
					? modelOf({ provider, id })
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
				messages: [],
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

function answeredBy(entry: { provider: string; id: string }, extra: unknown[] = []): unknown[] {
	return [
		{ type: "message", message: { role: "user", content: "first prompt" } },
		{ type: "message", message: { ...fauxAssistantMessage("answer"), provider: entry.provider, model: entry.id } },
		...extra,
	];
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

		// `/router reset` clears local denials, cooldowns and heat, not the session's last response.
		await h.status("reset");
		expect(h.session(await h.status()).slice(1)).toEqual([
			`  next prompt -> openai-codex/gpt-6-terra (${MARGIN})`,
			`  next tool continuation -> openai-codex/gpt-6-terra (${STICKY})`,
		]);
		expect(await h.dispatch("continuation", OLD)).toBe("openai-codex/gpt-6-terra");
		expect(await h.dispatch("user", OLD)).toBe("openai-codex/gpt-6-terra");
	});

	it("moves the next prompt, not a running continuation, once the new model clears the switch margin", async () => {
		const h = await continuingSession();
		h.signedIn.add(NEW.provider);
		h.usage.set(OLD.provider, 60);
		expect(h.session(await h.status()).slice(1)).toEqual([
			"  next prompt -> anthropic/claude-sonnet-5-5 (ranked first)",
			`  next tool continuation -> openai-codex/gpt-6-terra (${STICKY})`,
		]);
		expect(await h.dispatch("continuation", OLD)).toBe("openai-codex/gpt-6-terra");
		expect(await h.dispatch("user", OLD)).toBe("anthropic/claude-sonnet-5-5");

		// An exhausted previous model releases the continuation too.
		h.usage.set(OLD.provider, 100);
		expect(h.session(await h.status()).slice(1)).toEqual([
			"  next prompt -> anthropic/claude-sonnet-5-5 (ranked first)",
			"  next tool continuation -> anthropic/claude-sonnet-5-5 (ranked first)",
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
		const failedLater = await continuingSession(() =>
			answeredBy(OLD, [
				{ type: "custom", customType: "router:decision", data: {} },
				{
					type: "message",
					message: { ...fauxAssistantMessage([], { stopReason: "error" }), provider: NEW.provider, model: NEW.id },
				},
				{
					type: "message",
					message: { ...fauxAssistantMessage([], { stopReason: "aborted" }), provider: NEW.provider, model: NEW.id },
				},
			]),
		);
		failedLater.signedIn.add(NEW.provider);
		expect(failedLater.session(await failedLater.status())[0]).toContain("last answered by openai-codex/gpt-6-terra");

		// No response yet, an unregistered responder, or a selection that is not a routable profile: nothing to add.
		const fresh = await continuingSession(() => [{ type: "message", message: { role: "user", content: "hello" } }]);
		expect(fresh.session(await fresh.status())).toEqual([]);
		const unregistered = await continuingSession(() => answeredBy({ provider: "retired", id: "model" }));
		expect(unregistered.session(await unregistered.status())).toEqual([]);
		for (const model of [modelOf(OLD), modelOf({ provider: "router", id: "empty" }), undefined]) {
			const other = await continuingSession();
			other.selection.model = model;
			expect(other.session(await other.status())).toEqual([]);
		}
	});
});

describe("Router.forecast", () => {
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
		expect(router.forecast(session, "user", OLD, env)).toEqual({
			chosen: "openai-codex/gpt-6-terra",
			why: "kept: this session stays on the model that last answered",
		});
		expect(router.forecast(session, "continuation", OLD, env).why).toBe(STICKY);
		expect(router.forecast(session, "user", undefined, env)).toEqual({
			chosen: "anthropic/claude-sonnet-5-5",
			why: "ranked first",
		});

		// Legacy profiles keep an eligible previous model on a continuation without scoring.
		const ordered: Profile = { id: "ordered", name: "ordered", chain: [NEW, OLD] };
		expect(router.forecast(ordered, "continuation", OLD, env)).toEqual({
			chosen: "openai-codex/gpt-6-terra",
			why: STICKY,
		});
		expect(router.forecast(ordered, "user", OLD, env)).toEqual({
			chosen: "anthropic/claude-sonnet-5-5",
			why: "ranked first",
		});
		expect(router.forecast(ordered, "user", NEW, env).why).toBe(MARGIN);
	});
});
