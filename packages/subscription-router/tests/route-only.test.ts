/**
 * Route-only definition (#1720). Imports only plain modules: nothing here loads the Pi host runtime,
 * a fork or a stock build, and no scenario or session is started. These are synthetic checks of the
 * definition's own contract; the stock behavior they assume (route order, `request.failed`, branch
 * state persistence) is NOT measured.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { Profile } from "../src/config.ts";
import { ExhaustionTracker, PROVIDER_DENIED } from "../src/exhaustion.ts";
import { SHARED_KEY } from "../src/route-env.ts";
import { createRouteOnly, type RouteOnlyHost, scopedApiKeys } from "../src/route-only.ts";
import { buildRouteSnapshot, type RouteSnapshot } from "../src/route-snapshot.ts";
import { UsageService } from "../src/usage.ts";

const host = globalThis as typeof globalThis & { [SHARED_KEY]?: unknown };
const T0 = 1_700_000_000_000;

const profileOf = (chain = ["synthetic-a/one", "synthetic-b/two"], extra: Partial<Profile> = {}): Profile => ({
	id: "owned",
	name: "Owned",
	chain: chain.map((ref) => {
		const [provider, id] = ref.split("/") as [string, string];
		return { provider, id };
	}),
	...extra,
});
const snapshotOf = (profile = profileOf(), declarations = {}) => buildRouteSnapshot(profile, declarations);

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
	const built = await createRouteOnly({ snapshot: snapshotOf(), host: h.value, sessionManager: manager(), ...over });
	return { ...built, h };
}

const state = (route: { state?: unknown }) => route.state as { authority: string; decisions: unknown[] };

describe("createRouteOnly", () => {
	it("returns the definition and the exact ordered targets, claiming no identity beyond the profile", async () => {
		evidence();
		const { definition, targets } = await build();
		expect(targets).toEqual([
			{ provider: "synthetic-a", id: "one" },
			{ provider: "synthetic-b", id: "two" },
		]);
		expect(definition).toMatchObject({ provider: "router", id: "owned", name: "Owned" });
		expect(Object.keys(definition).sort()).toEqual(["id", "name", "provider", "route", "thinkingLevels"]);
	});

	it("refuses a tampered snapshot: same targets, changed policy, old digest", async () => {
		evidence();
		const forged = JSON.parse(JSON.stringify(snapshotOf())) as RouteSnapshot;
		forged.profile.strategy = "balanced";
		await expect(build({ snapshot: forged })).rejects.toThrow(/digest does not match/);
		await expect(build({ snapshot: undefined as never })).rejects.toThrow(/not a snapshot/);
	});

	it("refuses when this process has no shared quota evidence", async () => {
		await expect(build()).rejects.toThrow(/no shared quota evidence/);
	});
});

describe("route", () => {
	it("routes only among the exact targets", async () => {
		evidence();
		const { definition, h } = await build();
		const route = await definition.route(request(), {} as never);
		expect(route.model).toMatchObject({ provider: "synthetic-a", id: "one" });
		expect(new Set(h.resolved)).toEqual(new Set(["synthetic-a/one", "synthetic-b/two"]));
	});

	it("throws, instead of substituting, when a target is unauthorized or missing in this session", async () => {
		evidence();
		const h = hostOf(["synthetic-b/two"]);
		const { definition } = await createRouteOnly({ snapshot: snapshotOf(), host: h.value, sessionManager: manager() });
		await expect(definition.route(request(), {} as never)).rejects.toThrow(/synthetic-a\/one is unavailable/);
	});

	it("carries the authority and bounded decisions in branch state; a rebuilt definition from a persisted snapshot resumes them", async () => {
		evidence();
		const snapshot = snapshotOf();
		const first = await build({ snapshot });
		const a = await first.definition.route(request(), {} as never);
		expect(state(a)).toMatchObject({ v: 1, authority: snapshot.digest, decisions: [{ chosen: "synthetic-a/one" }] });
		// Reload or resume: the snapshot persisted by the host (JSON), a fresh definition, the stored state.
		const persisted = JSON.parse(JSON.stringify(snapshot)) as RouteSnapshot;
		const second = await build({ snapshot: persisted });
		const b = await second.definition.route(request({ state: a.state }), {} as never);
		expect(state(b).decisions).toHaveLength(2);
		let carried = a.state;
		for (let i = 0; i < 8; i++)
			carried = (await second.definition.route(request({ state: carried }), {} as never)).state;
		expect(state({ state: carried }).decisions).toHaveLength(5);
	});

	it("refuses state from a different snapshot, even with the same targets: changed policy, reorder, duplicate registration", async () => {
		evidence();
		const original = await build();
		const stored = (await original.definition.route(request(), {} as never)).state;
		const variants: Profile[] = [
			profileOf(undefined, { strategy: "balanced" }),
			profileOf(undefined, { policy: { version: 1, kind: "strict-priority" } as never }),
			profileOf(["synthetic-b/two", "synthetic-a/one"]),
		];
		for (const profile of variants) {
			const other = await build({ snapshot: snapshotOf(profile) });
			await expect(other.definition.route(request({ state: stored }), {} as never)).rejects.toThrow(
				/different profile snapshot/,
			);
		}
		// Foreign state is refused too, never silently replaced.
		await expect(original.definition.route(request({ state: { v: 2 } }), {} as never)).rejects.toThrow(
			/not route-only state/,
		);
		await expect(original.definition.route(request({ state: null }), {} as never)).rejects.toThrow(
			/not route-only state/,
		);
	});

	it("keeps siblings apart: separate sessions share no state, only evidence", async () => {
		const { tracker } = evidence();
		const one = await build({ sessionManager: manager(["m1"]) });
		const two = await build({
			snapshot: snapshotOf(profileOf(undefined, { strategy: "balanced" })),
			sessionManager: manager(["x1"]),
		});
		const a = await one.definition.route(request(), {} as never);
		const b = await two.definition.route(request(), {} as never);
		expect(state(a).authority).not.toBe(state(b).authority);
		expect(state(a).decisions).toHaveLength(1);
		expect(state(b).decisions).toHaveLength(1);
		// Shared evidence: one sibling's denial is visible to the other.
		tracker.deny("synthetic-a");
		expect(tracker.isDenied("synthetic-a")).toBe(true);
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

	it("keeps the failed model on an unconfirmed retry, and records the authority", async () => {
		evidence();
		const { definition } = await build();
		const route = await definition.route(
			request({ reason: "retry", failed: failed("429 Too Many Requests") }),
			{} as never,
		);
		expect(route.model).toMatchObject({ provider: "synthetic-a", id: "one" });
		expect(state(route).decisions).toHaveLength(0);
		// With state already stored on the branch, an unchanged retry leaves it as it is.
		const again = await definition.route(
			request({ reason: "retry", failed: failed("429 Too Many Requests"), state: route.state }),
			{} as never,
		);
		expect(again.state).toBeUndefined();
	});

	it("refuses a retry whose durable selection changed while it was routed, or whose manager went stale", async () => {
		evidence();
		const own = manager(["m1"]);
		const { definition } = await build({ sessionManager: own });
		const pending = definition.route(request({ reason: "retry", failed: failed("429") }), {} as never);
		own.branch.push({ id: "m2", type: "model_change" });
		await expect(pending).rejects.toThrow(/selection changed or was cancelled/);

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
