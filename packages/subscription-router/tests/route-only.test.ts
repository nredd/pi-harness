/**
 * Route-only definition (#1720). Imports only plain modules: nothing here loads the Pi host runtime,
 * a fork or a stock build, and no scenario or session is started. These are synthetic checks of the
 * definition's own contract; the stock behavior they assume (route order, `request.failed`, branch
 * state persistence) is NOT measured.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { ConfigResult } from "../src/config.ts";
import { ExhaustionTracker, PROVIDER_DENIED } from "../src/exhaustion.ts";
import { SHARED_KEY } from "../src/route-env.ts";
import { createRouteOnly, ROUTE_ONLY_NAME_SUFFIX, type RouteOnlyHost, scopedApiKeys } from "../src/route-only.ts";
import { UsageService } from "../src/usage.ts";

const host = globalThis as typeof globalThis & { [SHARED_KEY]?: unknown };
const T0 = 1_700_000_000_000;

const config = (chain = ["synthetic-a/one", "synthetic-b/two"]): ConfigResult => ({
	ok: true,
	profiles: [
		{
			id: "owned",
			name: "Owned",
			chain: chain.map((ref) => {
				const [provider, id] = ref.split("/") as [string, string];
				return { provider, id };
			}),
		},
	],
});

const model = (provider: string, id: string) => ({ provider, id, api: "test" }) as never;

function hostOf(available = ["synthetic-a/one", "synthetic-b/two"]) {
	const resolved: string[] = [];
	const value: RouteOnlyHost = {
		resolve: (provider, id) => {
			resolved.push(`${provider}/${id}`);
			return available.includes(`${provider}/${id}`) ? model(provider, id) : undefined;
		},
		apiKey: async () => "synthetic-key",
	};
	return { value, resolved };
}

const manager = (ids: string[] = []) => {
	const branch = ids.map((id) => ({ id, type: "model_change" }));
	return { branch, getBranch: () => branch };
};

const request = (extra: object = {}) =>
	({ reason: "user", thinkingLevel: "off", messages: [], model: {}, ...extra }) as never;

function evidence() {
	const usage = new UsageService({
		fetch: async () => {
			throw new Error("synthetic: no network");
		},
		now: () => T0,
		getAccessToken: async () => undefined,
	});
	const tracker = new ExhaustionTracker(() => T0);
	host[SHARED_KEY] = { usage, tracker };
	return { usage, tracker };
}

afterEach(() => {
	delete host[SHARED_KEY];
});

async function build(over: Partial<Parameters<typeof createRouteOnly>[0]> = {}) {
	const h = hostOf();
	const built = await createRouteOnly({
		profile: "owned",
		config: config(),
		host: h.value,
		sessionManager: manager(),
		...over,
	});
	return { ...built, h };
}

describe("createRouteOnly", () => {
	it("returns the definition and the exact ordered targets, with a name a full router never has", async () => {
		evidence();
		const { definition, targets } = await build();
		expect(targets).toEqual([
			{ provider: "synthetic-a", id: "one" },
			{ provider: "synthetic-b", id: "two" },
		]);
		expect(definition).toMatchObject({ provider: "router", id: "owned", name: `Owned${ROUTE_ONLY_NAME_SUFFIX}` });
		expect(Object.keys(definition).sort()).toEqual(["id", "name", "provider", "route", "thinkingLevels"]);
	});

	it.each([
		["no config source", { config: undefined }, /needs `config` or `agentDir`/],
		["an unusable config", { config: { ok: false, error: "bad json" } as ConfigResult }, /config unusable. bad json/],
		["a missing profile", { profile: "other" }, /no usable profile 'other'/],
		[
			"an empty chain",
			{ config: { ok: true, profiles: [{ id: "owned", name: "Owned", chain: [] }] } as ConfigResult },
			/no usable profile/,
		],
		["a changed chain", { expected: [{ provider: "synthetic-a", id: "one" }] }, /differs from the expected targets/],
		[
			"a reordered chain",
			{
				expected: [
					{ provider: "synthetic-b", id: "two" },
					{ provider: "synthetic-a", id: "one" },
				],
			},
			/differs from the expected targets/,
		],
	])("refuses %s and builds nothing", async (_name, over, message) => {
		evidence();
		await expect(build(over as never)).rejects.toThrow(message);
	});

	it("accepts an expected chain that matches exactly, in order", async () => {
		evidence();
		const { targets } = await build({
			expected: [
				{ provider: "synthetic-a", id: "one" },
				{ provider: "synthetic-b", id: "two" },
			],
		});
		expect(targets).toHaveLength(2);
	});

	it("loads the profile from an agent directory, and refuses when it has none", async () => {
		evidence();
		await expect(build({ config: undefined, agentDir: "/nonexistent-synthetic-agent-dir" })).rejects.toThrow(
			/no usable profile 'owned'/,
		);
	});

	it("uses the config's provider declarations when it has them", async () => {
		evidence();
		const { definition } = await build({ config: { ...config(), providers: {} } as ConfigResult });
		expect((await definition.route(request(), {} as never)).model).toMatchObject({ provider: "synthetic-a" });
	});

	it("refuses when this process has no shared quota evidence", async () => {
		await expect(build()).rejects.toThrow(/no shared quota evidence/);
	});
});

describe("route", () => {
	it("routes only among the exact targets and never reads a model the host did not name", async () => {
		evidence();
		const { definition, h } = await build();
		const route = await definition.route(request(), {} as never);
		expect(route.model).toMatchObject({ provider: "synthetic-a", id: "one" });
		expect(new Set(h.resolved)).toEqual(new Set(["synthetic-a/one", "synthetic-b/two"]));
	});

	it("throws, instead of substituting, when any target is unavailable to this session", async () => {
		evidence();
		const h = hostOf(["synthetic-b/two"]);
		const { definition } = await createRouteOnly({
			profile: "owned",
			config: config(),
			host: h.value,
			sessionManager: manager(),
		});
		await expect(definition.route(request(), {} as never)).rejects.toThrow(/synthetic-a\/one is unavailable/);
	});

	it("carries bounded decisions in branch state, and a rebuilt definition continues them", async () => {
		evidence();
		const first = await build();
		const a = await first.definition.route(request(), {} as never);
		expect(a.state).toMatchObject({ v: 1, decisions: [{ profile: "owned", chosen: "synthetic-a/one" }] });
		// Reload or resume: a fresh definition, the same stored state.
		const second = await build();
		const b = await second.definition.route(request({ state: a.state }), {} as never);
		expect((b.state as { decisions: unknown[] }).decisions).toHaveLength(2);
		// Foreign or malformed state is ignored, never trusted.
		const c = await second.definition.route(request({ state: { v: 2, decisions: "x" } }), {} as never);
		expect((c.state as { decisions: unknown[] }).decisions).toHaveLength(1);
		let carried = a.state;
		for (let i = 0; i < 8; i++)
			carried = (await second.definition.route(request({ state: carried }), {} as never)).state;
		expect((carried as { decisions: unknown[] }).decisions).toHaveLength(5);
	});

	it("shares no session state between definitions: only request state flows", async () => {
		evidence();
		const one = await build();
		const two = await build();
		const a = await one.definition.route(request(), {} as never);
		const b = await two.definition.route(request(), {} as never);
		expect((a.state as { decisions: unknown[] }).decisions).toHaveLength(1);
		expect((b.state as { decisions: unknown[] }).decisions).toHaveLength(1);
	});
});

describe("scopedApiKeys", () => {
	it("answers only for its providers and never looks anything else up", async () => {
		const asked: string[] = [];
		const keys = scopedApiKeys(["synthetic-a"], async (provider) => {
			asked.push(provider);
			return "synthetic-key";
		});
		expect(await keys("synthetic-a")).toBe("synthetic-key");
		expect(await keys("other")).toBeUndefined();
		expect(asked).toEqual(["synthetic-a"]);
	});
});

describe("retry", () => {
	const failed = (errorMessage: string) => ({
		model: model("synthetic-a", "one"),
		message: { role: "assistant", content: [], stopReason: "error", errorMessage, timestamp: T0 },
	});

	it("refuses a retry after provider denial: latches the provider and never returns a route", async () => {
		const { tracker } = evidence();
		const { definition } = await build();
		const denial = '{"error":{"code":403,"message":"Access to the service has been denied for your credential."}}';
		await expect(definition.route(request({ reason: "retry", failed: failed(denial) }), {} as never)).rejects.toThrow(
			PROVIDER_DENIED,
		);
		expect(tracker.isDenied("synthetic-a")).toBe(true);
		// The latch is shared evidence: the next request is refused without a second dispatch.
		await expect(definition.route(request({ reason: "retry", failed: failed("429") }), {} as never)).rejects.toThrow();
	});

	it("keeps the failed model on an unconfirmed retry", async () => {
		evidence();
		const { definition } = await build();
		const route = await definition.route(
			request({ reason: "retry", failed: failed("429 Too Many Requests") }),
			{} as never,
		);
		expect(route.model).toMatchObject({ provider: "synthetic-a", id: "one" });
	});

	it("refuses a retry whose durable selection changed while it was routed, or whose manager went stale", async () => {
		evidence();
		const own = manager(["m1"]);
		const { definition } = await build({ sessionManager: own });
		// The selection moves (pin, other profile, away-and-back all append a new model_change) mid-route.
		const moving = request({ reason: "retry", failed: failed("429") });
		const pending = definition.route(moving, {} as never);
		own.branch.push({ id: "m2", type: "model_change" });
		await expect(pending).rejects.toThrow(/selection changed or was cancelled/);

		// A manager that dies after the route began (session replacement) fails closed too, as does one dead at the start.
		let reads = 0;
		const dying = await build({
			sessionManager: {
				getBranch: () => {
					if (++reads > 1) throw new Error("stale manager");
					return [];
				},
			},
		});
		await expect(
			dying.definition.route(request({ reason: "retry", failed: failed("429") }), {} as never),
		).rejects.toThrow(/selection changed or was cancelled/);
		const dead = await build({
			sessionManager: {
				getBranch: () => {
					throw new Error("stale manager");
				},
			},
		});
		await expect(
			dead.definition.route(request({ reason: "retry", failed: failed("429") }), {} as never),
		).rejects.toThrow("stale manager");
	});

	it("refuses an aborted request", async () => {
		evidence();
		const { definition } = await build();
		const controller = new AbortController();
		controller.abort(new Error("synthetic cancel"));
		await expect(definition.route(request({ signal: controller.signal }), {} as never)).rejects.toThrow(
			"synthetic cancel",
		);
	});
});
