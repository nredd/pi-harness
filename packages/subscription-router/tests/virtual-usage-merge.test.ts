/** Several ledgers on one store: each reloads what the others wrote and writes one change onto it (#1876). */
import { utimesSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, expect, it } from "vitest";
import type { WindowConfig } from "../src/config.ts";
import { DEFAULT_ALLOWANCE_COOLDOWN_MS } from "../src/exhaustion.ts";
import {
	FileVirtualUsageStore,
	VirtualUsageLedger,
	type VirtualUsagePersisted,
	type VirtualUsageStore,
} from "../src/virtual-usage.ts";

const START = Date.parse("2030-01-01T00:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GROUP = "provider-a";
const MODEL = "model-x";

/** One stored state that any number of ledgers read and replace whole, as processes do with the state file. */
class SharedStore implements VirtualUsageStore {
	state: VirtualUsagePersisted | undefined;
	loads = 0;
	writes = 0;
	/** Runs once, inside the next `save` and before it lands: where another process wins a race. */
	beforeSave: (() => void) | undefined;

	load(): VirtualUsagePersisted | undefined {
		this.loads++;
		return structuredClone(this.state);
	}

	save(state: VirtualUsagePersisted): void {
		const race = this.beforeSave;
		this.beforeSave = undefined;
		race?.();
		this.state = structuredClone(state);
		this.writes++;
	}

	revision(): string {
		return String(this.writes);
	}

	requests(group = GROUP): number {
		return (this.state?.groups[group]?.buckets ?? []).reduce((sum, bucket) => sum + bucket.r, 0);
	}
}

function pair(store: VirtualUsageStore = new SharedStore()) {
	const clock = new FakeClock(START);
	const one = new VirtualUsageLedger(store, clock.now);
	const two = new VirtualUsageLedger(store, clock.now);
	const record = (ledger: VirtualUsageLedger, tokens = 100): void => {
		ledger.record({ quotaGroup: GROUP, modelId: MODEL, requests: 1, tokens, usd: 0.5 });
	};
	return { clock, store, one, two, record };
}

const declaredWindows: WindowConfig[] = [
	{ name: "5h", kind: "rolling", durationMinutes: 300, unit: "requests", scope: "provider", limits: 10 },
];

describe("two ledgers on one store", () => {
	it.each([
		["ledger 1 first", "11122"],
		["ledger 2 first", "22111"],
		["alternating", "12121"],
		["alternating from ledger 2", "21211"],
	])("hold the sum of both writers' usage (%s)", (_label, order) => {
		const store = new SharedStore();
		const { clock, one, two, record } = pair(store);
		for (const writer of order) {
			record(writer === "1" ? one : two);
			clock.advance(MINUTE);
		}
		expect(store.requests()).toBe(5);
		const buckets = store.state?.groups[GROUP]?.buckets ?? [];
		expect(buckets.map((bucket) => bucket.t)).toEqual([0, 1, 2, 3, 4].map((minute) => START + minute * MINUTE));
		expect(
			buckets.every((bucket) => bucket.m === MODEL && bucket.r === 1 && bucket.k === 100 && bucket.u === 0.5),
		).toBe(true);

		// Each writer, and a ledger opened afterwards, reads the same five requests.
		const used = (ledger: VirtualUsageLedger) =>
			ledger.snapshotFor({ provider: GROUP, quotaGroup: GROUP, declaredWindows })?.windows[0]?.quantity?.used;
		expect([used(one), used(two), used(new VirtualUsageLedger(store, clock.now))]).toEqual([5, 5, 5]);
	});

	it("adds both writers' usage into one minute bucket", () => {
		const store = new SharedStore();
		const { one, two, record } = pair(store);
		record(one, 100);
		record(two, 30);
		record(one, 7);
		expect(store.state).toEqual({
			version: 1,
			groups: { [GROUP]: { buckets: [{ t: START, m: MODEL, r: 3, k: 137, u: 1.5 }] } },
		});
	});

	it("shows one writer's usage to the other without a write of its own", () => {
		const store = new SharedStore();
		const { one, two, record } = pair(store);
		const percent = (ledger: VirtualUsageLedger) =>
			ledger.snapshotFor({ provider: GROUP, quotaGroup: GROUP, declaredWindows })?.windows[0]?.usedPercent;
		expect(percent(two)).toBe(0);
		record(one);
		record(one);
		expect(percent(two)).toBe(20);
		expect(store.writes).toBe(2);
		// Nothing changed since: the store is asked for its revision, not read again.
		const loads = store.loads;
		expect(percent(two)).toBe(20);
		expect(store.loads).toBe(loads);
	});

	it("shows a clamp set by one writer to the other, and its end", () => {
		const store = new SharedStore();
		const { clock, one, two } = pair(store);
		one.clamp(GROUP, clock.now(), START + 2 * HOUR);
		const clamp = { resetAt: START + 2 * HOUR, hasReset: true };
		expect(two.activeClamps()).toEqual([{ quotaGroup: GROUP, ...clamp }]);
		expect(two.activeClamp(GROUP)).toEqual(clamp);
		expect(two.snapshotFor({ provider: GROUP, quotaGroup: GROUP })?.windows).toMatchObject([
			{ name: "allowance", usedPercent: 100, resetAt: START + 2 * HOUR },
		]);

		// A reset between writes (`/router reset` in one process) is not undone by the other's next write.
		one.clearClamp();
		two.record({ quotaGroup: GROUP, modelId: MODEL, requests: 1 });
		expect(store.state?.groups[GROUP]).toEqual({ buckets: [{ t: START, m: MODEL, r: 1, k: 0, u: 0 }] });
		expect([one.activeClamp(GROUP), two.activeClamp(GROUP)]).toEqual([undefined, undefined]);
		expect([one.activeClamps(), two.activeClamps()]).toEqual([[], []]);

		// A success in one process clears a clamp it has not read yet, for both; so does a reset of every clamp.
		one.clamp(GROUP, clock.now(), START + HOUR);
		two.clearClamp(GROUP);
		expect(store.state?.groups[GROUP]?.clamp).toBeUndefined();
		expect(one.activeClamp(GROUP)).toBeUndefined();
		expect(one.snapshotFor({ provider: GROUP, quotaGroup: GROUP })).toBeUndefined();
		two.clamp("provider-b", clock.now(), START + HOUR);
		one.clearClamp();
		expect(store.state?.groups["provider-b"]).toBeUndefined();
		expect(two.activeClamps()).toEqual([]);
	});

	it.each([
		["later reset second", [1, 2]],
		["later reset first", [2, 1]],
	])("keep the clamp with the latest reset in either order (%s)", (_label, hours) => {
		const store = new SharedStore();
		const { clock, one, two } = pair(store);
		one.clamp(GROUP, clock.now(), START + (hours[0] as number) * HOUR);
		two.clamp(GROUP, clock.now(), START + (hours[1] as number) * HOUR);
		const latest = { resetAt: START + 2 * HOUR, hasReset: true };
		expect(store.state?.groups[GROUP]?.clamp).toEqual(latest);
		expect([one.activeClamp(GROUP), two.activeClamp(GROUP)]).toEqual([latest, latest]);
	});

	it("lets a stated reset win a tie, an unstated one never shorten a clamp, and a new clamp follow an ended one", () => {
		const store = new SharedStore();
		const { clock, one, two } = pair(store);
		const cooldownEnd = START + DEFAULT_ALLOWANCE_COOLDOWN_MS;
		one.clamp(GROUP, clock.now());
		expect(two.activeClamp(GROUP)).toEqual({ resetAt: cooldownEnd, hasReset: false });
		two.clamp(GROUP, clock.now(), cooldownEnd);
		expect(one.activeClamp(GROUP)).toEqual({ resetAt: cooldownEnd, hasReset: true });
		one.clamp(GROUP, clock.now());
		expect(store.state?.groups[GROUP]?.clamp).toEqual({ resetAt: cooldownEnd, hasReset: true });
		two.clamp(GROUP, clock.now(), START + MINUTE);
		expect(store.state?.groups[GROUP]?.clamp).toEqual({ resetAt: cooldownEnd, hasReset: true });

		clock.advance(HOUR);
		two.clamp(GROUP, clock.now(), clock.now() + MINUTE);
		expect(one.activeClamp(GROUP)).toEqual({ resetAt: START + HOUR + MINUTE, hasReset: true });
	});

	it("loses exactly the one request of a writer that loses a race, and nothing after it", () => {
		const store = new SharedStore();
		const { clock, one, two, record } = pair(store);
		record(one);
		record(two);
		clock.advance(MINUTE);

		// Both have read the same state. Ledger 2's write lands while ledger 1 is between its read and its write.
		store.beforeSave = () => record(two, 999);
		record(one);
		expect(store.requests()).toBe(3);
		expect(store.state?.groups[GROUP]?.buckets).toEqual([
			{ t: START, m: MODEL, r: 2, k: 200, u: 1 },
			{ t: START + MINUTE, m: MODEL, r: 1, k: 100, u: 0.5 },
		]);

		// The loser reads the winner's state before its next change: four later requests all count.
		clock.advance(MINUTE);
		record(two);
		record(one);
		record(two);
		record(one);
		expect(store.requests()).toBe(7);
		const used = (ledger: VirtualUsageLedger) =>
			ledger.snapshotFor({ provider: GROUP, quotaGroup: GROUP, declaredWindows })?.windows[0]?.quantity?.used;
		expect([used(one), used(two)]).toEqual([7, 7]);
	});

	it("loses a clamp reset that loses a race: the clamp is written back by the other writer", () => {
		const store = new SharedStore();
		const { clock, one, two, record } = pair(store);
		const clamp = { resetAt: START + HOUR, hasReset: true };
		one.clamp(GROUP, clock.now(), clamp.resetAt);
		expect(two.activeClamp(GROUP)).toEqual(clamp);

		// Ledger 2 clears the clamp after ledger 1 read it and before ledger 1's write lands.
		store.beforeSave = () => two.clearClamp(GROUP);
		record(one);
		expect(store.state?.groups[GROUP]).toEqual({ buckets: [{ t: START, m: MODEL, r: 1, k: 100, u: 0.5 }], clamp });
		expect(two.activeClamp(GROUP)).toEqual(clamp);
		// It is still an ordinary clamp: the next reset, or its own end, removes it for both.
		two.clearClamp(GROUP);
		expect([one.activeClamp(GROUP), two.activeClamp(GROUP)]).toEqual([undefined, undefined]);
	});

	it("reloads before a change even when the revision did not move", () => {
		const store = new SharedStore();
		const { one, two, record } = pair(store);
		record(one);
		expect(two.activeClamp(GROUP)).toBeUndefined();
		// A change the signal missed, as when a new state file reuses an inode within one timestamp tick.
		store.state = { version: 1, groups: { [GROUP]: { buckets: [{ t: START, m: MODEL, r: 4, k: 0, u: 0 }] } } };
		record(two);
		expect(store.requests()).toBe(5);
	});

	it("keeps what it holds when the store changed and cannot be read", () => {
		const store = new SharedStore();
		const { one, two, record } = pair(store);
		record(one);
		record(one);
		expect(two.snapshotFor({ provider: GROUP, quotaGroup: GROUP, declaredWindows })?.windows[0]?.usedPercent).toBe(20);
		store.state = undefined;
		store.writes++;
		record(two);
		expect(store.requests()).toBe(3);
	});

	it("reads a store without a revision once: such a store belongs to one ledger", () => {
		const shared = new SharedStore();
		const store: VirtualUsageStore = { load: () => shared.load(), save: (state) => shared.save(state) };
		const { one, two, record } = pair(store);
		record(one);
		record(one);
		record(one);
		record(two);
		record(two);
		expect(shared.loads).toBe(2);
		expect(shared.requests()).toBe(2);
	});
});

describe("FileVirtualUsageStore.revision", () => {
	it("is absent without a state file and moves with every write, so two processes' ledgers converge", ({
		onTestFinished,
	}) => {
		const dir = makeTestTempDir("pi-virtual-usage-merge-", onTestFinished);
		const first = new FileVirtualUsageStore(dir);
		const second = new FileVirtualUsageStore(dir);
		expect(first.revision()).toBeUndefined();
		const clock = new FakeClock(START);
		const one = new VirtualUsageLedger(first, clock.now);
		const two = new VirtualUsageLedger(second, clock.now);

		// Each write is a new file, so it never shares a revision with the write before it.
		let last = second.revision();
		for (const ledger of [one, one, one, two, two]) {
			ledger.record({ quotaGroup: GROUP, modelId: MODEL, requests: 1, tokens: 10 });
			const next = second.revision();
			expect(next).toEqual(expect.any(String));
			expect(next).not.toBe(last);
			last = next;
		}
		expect(first.revision()).toBe(second.revision());
		expect(first.load()).toEqual({
			version: 1,
			groups: { [GROUP]: { buckets: [{ t: START, m: MODEL, r: 5, k: 50, u: 0 }] } },
		});

		two.clamp(GROUP, clock.now(), START + HOUR);
		expect(one.activeClamp(GROUP)).toEqual({ resetAt: START + HOUR, hasReset: true });

		// The modification time alone moves it: a writer that replaced the file in place is still noticed.
		const before = first.revision();
		utimesSync(join(dir, "router-state", "v1", "virtual-usage.json"), new Date(START), new Date(START));
		expect(first.revision()).not.toBe(before);
	});
});

/**
 * A learned level has one copy, the stored one (#1877). Each ledger reloads it before a refusal or a success,
 * applies its one rule to what is stored and writes: a refusal at or below the level replaces it, a success above
 * it raises it. Two refusals where one is at or below the other therefore leave the lower level in either order,
 * with the later time; two writes in one instant keep the later one, as for usage.
 */
describe("a learned level on one store", () => {
	const PERIOD = 5 * HOUR;
	const send = (ledger: VirtualUsageLedger, count: number): void => {
		for (let index = 0; index < count; index++)
			ledger.record({ quotaGroup: GROUP, modelId: MODEL, requests: 1, tokens: 100, learns: true });
	};
	const windowOf = (ledger: VirtualUsageLedger) =>
		ledger.snapshotFor({ provider: GROUP, quotaGroup: GROUP })?.windows[0];
	const levels = (store: SharedStore) => store.state?.groups[GROUP]?.levels;

	it("is learned from both writers' usage and read by the other", () => {
		const { store, one, two } = pair(new SharedStore());
		send(one, 3);
		send(two, 2);
		two.learn(GROUP, START, PERIOD);
		// Five sent between them, less the last: neither writer's own count would have given four.
		expect(levels(store as SharedStore)).toEqual([{ periodMs: PERIOD, requests: 4, tokens: 400, at: START }]);
		expect(windowOf(one)).toEqual(windowOf(two));
		expect(windowOf(one)).toMatchObject({ usedPercent: 100, quantity: { used: 5, limit: 4 }, learnedAt: START });
		// A success in the other process raises it, and clearing the clamp there leaves it.
		send(one, 1);
		one.clearClamp(GROUP);
		expect(levels(store as SharedStore)).toEqual([{ periodMs: PERIOD, requests: 5, tokens: 500, at: START }]);
		expect(windowOf(two)).toMatchObject({ quantity: { used: 6, limit: 5 } });
	});

	it.each([
		["the lower refusal first", ["low", "high"]],
		["the higher refusal first", ["high", "low"]],
	] as const)("converges on the lower of two refusals, with the later time: %s", (_name, order) => {
		const { clock, store, one, two } = pair(new SharedStore());
		send(one, 4);
		clock.advance(3 * HOUR);
		send(two, 4);
		const refusals = {
			// States a reset: its period began two hours ago, so four were sent in it, less the last.
			low: (ledger: VirtualUsageLedger) => ledger.learn(GROUP, clock.now(), PERIOD, clock.now() + 3 * HOUR),
			// States none: the last five hours hold all eight, less the last.
			high: (ledger: VirtualUsageLedger) => ledger.learn(GROUP, clock.now(), PERIOD),
		};
		refusals[order[0]](one);
		expect(levels(store as SharedStore)?.[0]?.requests).toBe(order[0] === "low" ? 3 : 7);
		clock.advance(MINUTE);
		refusals[order[1]](two);
		expect(levels(store as SharedStore)).toEqual([{ periodMs: PERIOD, requests: 3, tokens: 300, at: clock.now() }]);
		expect(windowOf(one)).toEqual(windowOf(two));
	});

	it("forgets what the other writer learned, and keeps the usage it wrote since", () => {
		const { store, one, two } = pair(new SharedStore());
		const shared = store as SharedStore;
		send(one, 3);
		one.learn(GROUP, START, PERIOD);
		// `two` has read nothing since the level was stored, and `one` sends once more before the reset.
		send(one, 1);
		two.forget();
		expect(shared.state?.groups[GROUP]).toEqual({ buckets: [{ t: START, m: MODEL, r: 4, k: 400, u: 0 }] });
		expect(windowOf(one)).toBeUndefined();
		expect(windowOf(two)).toBeUndefined();
		// It reloads first even when the change signal did not move: a level it never read is forgotten too, and
		// usage it never read is kept.
		shared.state = {
			version: 1,
			groups: {
				[GROUP]: {
					buckets: [{ t: START, m: MODEL, r: 9, k: 900, u: 0 }],
					levels: [{ periodMs: PERIOD, requests: 8, tokens: 800, at: START }],
				},
			},
		};
		two.forget();
		expect(shared.state?.groups[GROUP]).toEqual({ buckets: [{ t: START, m: MODEL, r: 9, k: 900, u: 0 }] });
	});

	it("loses a reset that loses a race: the other writer's change writes the levels back", () => {
		const { store, one, two } = pair(new SharedStore());
		const shared = store as SharedStore;
		send(one, 3);
		one.learn(GROUP, START, PERIOD);
		// A success in `two` read the level, the reset in `one` lands, then the success is written over it.
		shared.beforeSave = () => one.forget();
		send(two, 1);
		expect(levels(shared)).toEqual([{ periodMs: PERIOD, requests: 3, tokens: 300, at: START }]);
		// Lost once, not for good: the next reset forgets it.
		two.forget();
		expect(levels(shared)).toBeUndefined();
		expect(shared.state?.groups[GROUP]).not.toHaveProperty("last");
		expect(shared.requests()).toBe(4);
	});

	it("costs one refusal between two writers whose clocks disagree, not one each", () => {
		const WEEK = 7 * 24 * HOUR;
		const SKEW = 10 * MINUTE;
		const store = new SharedStore();
		const clock = new FakeClock(START);
		const one = new VirtualUsageLedger(store, clock.now);
		const ahead = new VirtualUsageLedger(store, () => clock.now() + SKEW);
		send(one, 3);
		one.learn(GROUP, START, PERIOD);
		const blocks = (ledger: VirtualUsageLedger) => windowOf(ledger)?.blocks !== false;
		// Five minutes short of seven days by the true clock, five past by the fast one.
		clock.advance(WEEK - SKEW / 2);
		send(one, 2);
		expect([blocks(one), blocks(ahead)]).toEqual([true, false]);
		expect(windowOf(ahead)).toMatchObject({ usedPercent: 100, quantity: { used: 2, limit: 2 } });
		// The fast writer re-checks: its request is answered, the next refused, and it dates the level by its clock.
		const refusedAt = clock.now() + SKEW;
		ahead.record({ quotaGroup: GROUP, modelId: MODEL, at: refusedAt, requests: 1, tokens: 100, learns: true });
		ahead.learn(GROUP, refusedAt, PERIOD);
		expect(levels(store)).toEqual([{ periodMs: PERIOD, requests: 2, tokens: 200, at: refusedAt }]);
		// That refusal serves both. The other writer reads a level dated ahead of its own clock as blocking, also
		// once its own clock passes the seven days of the first refusal: it never pays a refusal of its own.
		expect([blocks(one), blocks(ahead)]).toEqual([true, true]);
		clock.advance(SKEW);
		expect(clock.now() - START).toBeGreaterThan(WEEK);
		expect([blocks(one), blocks(ahead)]).toEqual([true, true]);
		// Each then stops blocking seven days after the refusal by its own clock: the fast one first.
		clock.advance(WEEK - SKEW);
		expect([blocks(one), blocks(ahead)]).toEqual([true, true]);
		clock.advance(1);
		expect([blocks(one), blocks(ahead)]).toEqual([true, false]);
		clock.advance(SKEW);
		expect([blocks(one), blocks(ahead)]).toEqual([false, false]);
	});

	it("loses only the earlier of two changes made in one instant", () => {
		const { store, one, two } = pair(new SharedStore());
		const shared = store as SharedStore;
		send(one, 4);
		// A refusal and a success race, both reading before either writes: the success lands last.
		shared.beforeSave = () => one.learn(GROUP, START, PERIOD);
		send(two, 1);
		expect(levels(shared)).toBeUndefined();
		expect(shared.requests()).toBe(5);
		// The refusal was the lost change. Nothing else was: the next one learns from all five.
		one.learn(GROUP, START, PERIOD);
		expect(levels(shared)).toEqual([{ periodMs: PERIOD, requests: 4, tokens: 400, at: START }]);
		expect(windowOf(two)).toMatchObject({ quantity: { used: 5, limit: 4 } });
	});
});
