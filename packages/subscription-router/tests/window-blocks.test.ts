/** `UsageWindow.blocks`: "this window is full" and "this window blocks routing" are separate facts (#1876). */
import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import type { Profile, WindowConfig } from "../src/config.ts";
import { ProviderDenialLatch } from "../src/exhaustion.ts";
import { observeWindows, toKnowledge } from "../src/observation.ts";
import { type RouteEnv, Router } from "../src/router.ts";
import type { UsageSnapshot, UsageWindow } from "../src/usage.ts";
import { VirtualUsageLedger } from "../src/virtual-usage.ts";
import { CachedUsage, Clock } from "./fixtures/router.ts";

const A = { provider: "provider-a", id: "model-x" };
const B = { provider: "provider-b", id: "model-y" };
const HOUR = 3_600_000;

const modelOf = (entry: { provider: string; id: string }): Model<Api> =>
	({ ...entry, api: "test" }) as unknown as Model<Api>;
const env: RouteEnv = { resolve: modelOf, isSubscriptionOAuth: () => true };

function fixture() {
	const clock = new Clock();
	const usage = new CachedUsage(clock);
	const at = clock.now();
	const window = (over: Partial<UsageWindow>): UsageWindow => ({
		name: "weekly",
		scope: "provider",
		usedPercent: 100,
		resetAt: at + HOUR,
		durationMs: HOUR,
		...over,
	});
	const read = (provider: string, ...windows: UsageWindow[]): UsageSnapshot => {
		const snapshot: UsageSnapshot = {
			provider,
			status: "available",
			windows,
			retrievedAt: at,
			expiresAt: at + 60_000,
		};
		usage.snapshots.set(provider, snapshot);
		return snapshot;
	};
	return { at, usage, window, read, router: new Router(usage, new ProviderDenialLatch(), clock.now) };
}

describe("a window's blocks flag", () => {
	it.each<[string, Partial<UsageWindow>, boolean]>([
		["no flag at the limit", {}, true],
		["blocks: true at the limit", { blocks: true }, true],
		["blocks: false at the limit", { blocks: false }, false],
		["no flag under the limit", { usedPercent: 99.9 }, false],
		["blocks: true under the limit", { usedPercent: 99.9, blocks: true }, false],
	])("observes %s", (_label, over, blocks) => {
		const { at, window, read } = fixture();
		const snapshot = read(A.provider, window(over));
		const used = over.usedPercent ?? 100;
		expect(observeWindows(snapshot, A.id, at)).toMatchObject([{ used, active: true, blocks }]);
		expect(toKnowledge(snapshot, A.id, at, true).windows).toMatchObject([{ used, blocks }]);
	});

	it("does not call a full window that says blocks: false exhausted in the system prompt", () => {
		const { at, usage, window, read } = fixture();
		const prompt = (...windows: UsageWindow[]) => usage.formatForPrompt(read(A.provider, ...windows));
		expect(prompt(window({ blocks: false }))).toBe("weekly full, re-checking");
		// No reset is printed for it, so the text does not move as its usage ages out.
		expect(prompt(window({ blocks: false, resetAt: undefined }))).toBe("weekly full, re-checking");
		expect(prompt(window({ blocks: false, usedPercent: 99 }))).toBe("weekly 75-100%");
		expect(prompt(window({ blocks: false, usedPercent: 10 }), window({ name: "monthly", blocks: true }))).toBe(
			`weekly <25%; monthly exhausted until ${new Date(at + HOUR).toISOString().slice(0, 16)}Z`,
		);
		expect(prompt(window({}))).toMatch(/^weekly exhausted until /);
	});

	it("never blocks a dispatch on a full window that says blocks: false, and still blocks on the next one", () => {
		const { usage, window, read } = fixture();
		expect(usage.decisionFor(A, read(A.provider, window({ blocks: false })))).toEqual({ block: false });
		expect(usage.decisionFor(A, read(A.provider, window({})))).toMatchObject({ block: true, window: "weekly" });
		expect(usage.decisionFor(A, read(A.provider, window({ blocks: true })))).toMatchObject({ block: true });
		expect(
			usage.decisionFor(A, read(A.provider, window({ blocks: false }), window({ name: "monthly" }))),
		).toMatchObject({ block: true, window: "monthly" });
	});

	it.each<[string, Profile]>([
		["ordered", { id: "default", name: "default", chain: [A, B] }],
		["balanced", { id: "default", name: "default", strategy: "balanced", chain: [A, B] }],
		[
			"remaining-balanced",
			{ id: "default", name: "default", policy: { version: 1, kind: "remaining-balanced" }, chain: [A, B] },
		],
	])("keeps a member with a full non-blocking window eligible and ranked on its percentage (%s)", (kind, profile) => {
		const { window, read, router } = fixture();
		read(B.provider, window({ usedPercent: 50 }));

		// Under the limit the flag changes nothing: the same candidates, scores and choice.
		read(A.provider, window({ usedPercent: 80 }));
		const plain = router.decide(profile, env);
		read(A.provider, window({ usedPercent: 80, blocks: false }));
		expect(router.decide(profile, env)).toEqual(plain);

		// Full and blocking: ineligible. Full and non-blocking: a candidate, scored as the full window it is.
		read(A.provider, window({}));
		const blocked = router.decide(profile, env);
		expect(blocked.blocked.map((item) => item.entry)).toEqual([A]);
		expect(blocked.candidates.map((candidate) => candidate.entry)).toEqual([B]);
		read(A.provider, window({ blocks: false }));
		const open = router.decide(profile, env);
		expect(open.blocked).toEqual([]);
		expect(open.candidates.map((candidate) => candidate.entry).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
			A,
			B,
		]);
		expect(router.blockedBy(A, env)).toBeUndefined();
		// `ordered` takes the first eligible member; the others rank the emptier one first.
		expect(open.chosen?.entry).toBe(kind === "ordered" ? A : B);

		// With every other member blocked, the full non-blocking one is what answers.
		read(B.provider, window({}));
		const last = router.decide(profile, env);
		expect(last.chosen?.entry).toBe(A);
		expect(last.blocked.map((item) => item.entry)).toEqual([B]);
	});
});

describe("what the ledger reports for a declared window", () => {
	const declaredWindows: WindowConfig[] = [
		{ name: "5h", kind: "rolling", durationMinutes: 300, unit: "requests", scope: "provider", limits: 10 },
	];
	const at = Date.parse("2030-01-01T00:00:00Z");
	const read = (ledger: VirtualUsageLedger) =>
		ledger.snapshotFor({ provider: A.provider, quotaGroup: A.provider, declaredWindows, now: at });
	const usage = new CachedUsage(new Clock());

	it.each([
		["under", 9, 90, 1, "5h 90% used"],
		["at", 10, 100, 0, "5h 100% used"],
		["over", 25, 100, 0, "5h 100% used"],
	])(
		"%s its limit: the real count, a percentage that stops at 100, no flag",
		(_label, requests, percent, left, line) => {
			const ledger = new VirtualUsageLedger(undefined, () => at);
			ledger.record({ quotaGroup: A.provider, modelId: A.id, requests });
			const snapshot = read(ledger) as UsageSnapshot;
			expect(snapshot.windows).toEqual([
				{
					name: "5h",
					kind: "rolling",
					durationMs: 5 * HOUR,
					spanSource: "reported",
					basis: "observed",
					scope: "provider",
					usedPercent: percent,
					resetAt: at + 5 * HOUR,
					quantity: { unit: "requests", used: requests, limit: 10, remaining: left },
				},
			]);
			expect(usage.format(snapshot).replace(/, resets .*/, "")).toBe(line);
			expect(usage.decisionFor(A, snapshot).block).toBe(percent === 100);
		},
	);

	it("keeps a confirmed refusal blocking: the clamp window carries no blocks: false", () => {
		const ledger = new VirtualUsageLedger(undefined, () => at);
		ledger.clamp(A.provider, at, at + HOUR);
		const snapshot = ledger.snapshotFor({ provider: A.provider, quotaGroup: A.provider, now: at }) as UsageSnapshot;
		expect(snapshot.windows).toEqual([
			{
				name: "allowance",
				scope: "provider",
				usedPercent: 100,
				resetAt: at + HOUR,
				spanSource: "inferred",
				basis: "inferred",
			},
		]);
		expect(usage.decisionFor(A, snapshot)).toMatchObject({ block: true, window: "allowance", resetAt: at + HOUR });
	});
});
