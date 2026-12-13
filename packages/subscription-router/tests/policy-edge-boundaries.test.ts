/**
 * Boundary and retry receipts of the retired `policy-compatibility-edges` extension test (archived at `3a0df3a9`), kept
 * at the `Router` seam that stock still has. That test went through the extension with a requesterless context, so its
 * snapshot also froze behavior #1720 cut (registrant `router:decision` writes, requesterless retry switching) and cannot
 * be reused. These states are instead compared, state by state, with the byte-pinned merge-base oracle in
 * `tests/fixtures/legacy-oracle/` (never edited here): route outcome, decision JSON and text, confirmation calls,
 * tracker marks and admission must equal the legacy implementation's. Nothing is snapshotted or regenerated.
 */
import { type Api, fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { parseConfig } from "../src/config.ts";
import { ExhaustionTracker } from "../src/exhaustion.ts";
import { type ModelRef, refKey } from "../src/model-ref.ts";
import { formatDecision, type RouteDecision, type RouteEnv, Router } from "../src/router.ts";
import { UsageService, type UsageSnapshot } from "../src/usage.ts";
import { ExhaustionTracker as LegacyTracker } from "./fixtures/legacy-oracle/exhaustion.ts";
import { Router as LegacyRouter, formatDecision as legacyFormatDecision } from "./fixtures/legacy-oracle/router.ts";
import { UsageService as LegacyUsage } from "./fixtures/legacy-oracle/usage.ts";

const NOW = Date.parse("2030-01-01T00:00:00Z");
const HOUR = 3_600_000;
const STATES = [
	"hysteresis-below",
	"hysteresis-equal",
	"hysteresis-above",
	"roundoff-clamp",
	"roundoff-tiny",
	"missing-reset",
	"missing-duration",
	"reset-equal",
	"reset-past",
	"grace-before",
	"grace-equal",
	"grace-after",
	"stale-unlimited",
	"family-overlap",
	"all-blocked",
	"confirmed-retry",
	"partial-retry",
	"nonquota-retry",
	"cancelled",
	"cancelled-confirmation",
	"no-credentials",
] as const;
type State = (typeof STATES)[number];

const snapshot = (provider: string, usedPercent: number): UsageSnapshot => ({
	provider,
	status: "available",
	windows: [{ name: "weekly", usedPercent, scope: "provider", resetAt: NOW + HOUR, durationMs: HOUR }],
	retrievedAt: NOW,
	expiresAt: NOW + 60_000,
});

/** The usage observations of one state, as in the retired receipts. */
function snapshots(state: State): Record<string, UsageSnapshot> {
	const a = snapshot("a", 50);
	const b = snapshot("b", 40);
	const [wa, wb] = [a.windows[0], b.windows[0]];
	if (!wa || !wb) throw new Error("fixture windows missing");
	if (state === "hysteresis-below") wb.usedPercent = 40.000001;
	if (state === "hysteresis-above") wb.usedPercent = 39.999999;
	if (state === "roundoff-clamp") {
		wa.usedPercent = 99.99;
		wb.usedPercent = 99.988;
		wa.resetAt = wb.resetAt = NOW + 1;
	}
	if (state === "roundoff-tiny") {
		wa.usedPercent = 99.9999999999999;
		wb.usedPercent = 99.9999999999998;
	}
	if (state === "missing-reset") {
		delete wa.resetAt;
		delete wb.resetAt;
	}
	if (state === "missing-duration") {
		delete wa.durationMs;
		delete wb.durationMs;
	}
	if (state === "reset-equal" || state === "reset-past") wa.resetAt = NOW - (state === "reset-past" ? 1 : 0);
	if (state.startsWith("grace-")) {
		a.status = "stale";
		a.retrievedAt -= 900_000 + (state === "grace-before" ? -1 : state === "grace-after" ? 1 : 0);
		wa.usedPercent = 1;
	}
	if (state === "stale-unlimited") {
		a.status = "stale";
		a.windows = [];
		a.credits = { available: true, unlimited: true };
	}
	if (state === "family-overlap")
		a.windows.push(
			{ name: "sonnet-weekly", scope: "model", families: ["sonnet"], usedPercent: 100, resetAt: NOW + 120_000 },
			{ name: "opus-weekly", scope: "model", families: ["opus"], usedPercent: 60 },
		);
	if (state === "all-blocked") {
		wa.usedPercent = wb.usedPercent = 100;
		a.windows.push({ name: "later", scope: "provider", usedPercent: 100, resetAt: NOW + 7_200_000 });
	}
	return { a, b };
}

const model = (ref: ModelRef): Model<Api> => ({ ...ref, api: "test" }) as unknown as Model<Api>;

/** Independent current and legacy runs of one state, each with its own tracker, usage, abort and call log. */
function side(kind: "current" | "legacy", state: State) {
	const now = () => NOW;
	const transport = {
		now,
		fetch: async (): Promise<Response> => {
			throw new Error("boundary receipts must not fetch");
		},
		getAccessToken: async () => {
			throw new Error("boundary receipts must not authenticate");
		},
	};
	const usage = kind === "current" ? new UsageService(transport) : new LegacyUsage(transport);
	const tracker = kind === "current" ? new ExhaustionTracker(now, () => 0) : new LegacyTracker(now);
	const observed = snapshots(state);
	const calls: string[] = [];
	const decisions: RouteDecision[] = [];
	const decider = {
		observeResets: () => {},
		decisionFor: (ref: ModelRef) => {
			calls.push(`decision ${refKey(ref)}`);
			return usage.decisionFor(ref, observed[ref.provider] as UsageSnapshot);
		},
		peek: (provider: string) => {
			calls.push(`peek ${provider}`);
			return observed[provider];
		},
	};
	const controller = new AbortController();
	if (state === "cancelled") controller.abort(new Error("synthetic cancellation"));
	const env: RouteEnv = {
		resolve: (entry) => {
			calls.push(`resolve ${refKey(entry)}`);
			return state === "no-credentials" ? undefined : model(entry);
		},
		refresh: async (ref, signal, notBefore) => {
			calls.push(`refresh ${refKey(ref)} ${notBefore} ${signal?.aborted}`);
			if (state === "cancelled-confirmation") controller.abort(new Error("synthetic cancellation"));
			return { block: true, window: "weekly", scope: "provider", resetAt: NOW + 60_000 };
		},
	};
	const retry = state.endsWith("retry") || state === "cancelled-confirmation";
	const failed = model({ provider: "a", id: "sonnet" });
	const request: ModelRouteRequest = {
		model: model({ provider: "router", id: "edges" }),
		thinkingLevel: "low",
		reason: retry ? "retry" : "user",
		messages: [],
		previous: { model: failed },
		signal: controller.signal,
		failed: {
			model: failed,
			message: fauxAssistantMessage(state === "partial-retry" ? "visible partial" : [], {
				stopReason: "error",
				errorMessage: state === "nonquota-retry" ? "overloaded" : "429",
				timestamp: NOW,
			}),
		},
	};
	const router =
		kind === "current"
			? new Router(decider as never, tracker as ExhaustionTracker, now, (decision) => decisions.push(decision))
			: new LegacyRouter(decider as never, tracker as LegacyTracker, now, (decision) =>
					decisions.push(decision as never),
				);
	return {
		router,
		env,
		request,
		calls,
		decisions,
		tracker,
		format: kind === "current" ? formatDecision : legacyFormatDecision,
	};
}

/** The whole public outcome, so error payloads compare too and nothing relies on `instanceof` across copies. */
async function outcome(call: () => Promise<unknown>) {
	try {
		return { ok: true, value: await call() };
	} catch (error) {
		const failure = error as Error & { profile?: string; blocked?: unknown; resetAt?: number };
		return {
			ok: false,
			name: failure.name,
			message: failure.message,
			profile: failure.profile,
			blocked: failure.blocked,
			resetAt: failure.resetAt,
		};
	}
}

it("matches the merge-base oracle on every boundary, retry, partial-output, cancellation and credential state", async () => {
	for (const strategy of [undefined, "ordered", "balanced"] as const)
		for (const state of STATES) {
			const label = `${strategy ?? "default"}/${state}`;
			const profile = parseConfig({
				profiles: {
					edges: {
						strategy,
						chain: [{ model: "a/sonnet", thinking: "high" }, { model: "b/terra" }, { model: "a/opus" }],
						exhaustionPolicy: "wait",
						maxWaitMinutes: 90,
					},
				},
			})[0];
			if (!profile) throw new Error("fixture profile missing");
			const current = side("current", state);
			const legacy = side("legacy", state);
			const ran = {
				current: await outcome(() => current.router.route(profile, current.request, current.env)),
				legacy: await outcome(() => legacy.router.route(profile, legacy.request, legacy.env)),
			};
			expect(ran.current, label).toEqual(ran.legacy);
			expect(current.calls, label).toEqual(legacy.calls);
			expect(
				current.decisions.map((d) => current.format(d)),
				label,
			).toEqual(legacy.decisions.map((d) => legacy.format(d as never)));
			expect(JSON.stringify(current.decisions), label).toBe(JSON.stringify(legacy.decisions));
			expect(current.tracker.active(), label).toEqual(legacy.tracker.active());
			const profiles = new Map([[profile.id, profile]]);
			expect(current.router.admit("router/edges", profiles, current.env), label).toEqual(
				legacy.router.admit("router/edges", profiles, legacy.env),
			);
		}
});
