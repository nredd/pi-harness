/** Scheduled launches under override approval: provenance on disk, the claim in memory, one start. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentManager } from "../src/agent-manager.ts";
import { registerAgents } from "../src/agent-types.ts";
import type { OverrideClaim } from "../src/override-policy.ts";
import { QUOTA_RESTART_GRACE_MS } from "../src/quota-admission.ts";
import { type NewJobInput, type ScheduleChangeEvent, SubagentScheduler } from "../src/schedule.ts";
import { ScheduleStore } from "../src/schedule-store.ts";
import type { ScheduledSubagent } from "../src/types.ts";

const model = { provider: "fixture", id: "model", name: "Model" };
const registry = {
	find: (provider: string, id: string) => (provider === "fixture" && id === "model" ? model : undefined),
	getAll: () => [model],
	getAvailable: () => [model],
};
const claim = { request: { model: "fixture/model", thinking: "max" } } as OverrideClaim;
const DAY = 86_400_000;

let dir: string;
const schedulers: SubagentScheduler[] = [];

beforeEach(({ onTestFinished }) => {
	dir = makeTestTempDir("schedule-override-", onTestFinished);
	registerAgents(new Map());
});

afterEach(() => {
	for (const scheduler of schedulers.splice(0)) scheduler.stop();
});

function setup(enabled = true, file = "schedules.json", clock = new FakeClock()) {
	const events: ScheduleChangeEvent[] = [];
	const spawn = vi.fn((..._args: Parameters<AgentManager["spawn"]>) => "agent");
	const validate = vi.fn();
	const defer = vi.fn((value: OverrideClaim) => value);
	// The wording of `OverridePolicy.refuse`.
	const refuse = vi.fn(
		(_params: unknown, reason: string) =>
			new Error(`Agent model override refused: ${reason}. Request fresh owner confirmation or stop.`),
	);
	const selectionFailed = vi.fn();
	const notify = vi.fn();
	const overrides = {
		enabled,
		validate,
		defer,
		refuse,
		selectionFailed,
		admit: vi.fn().mockResolvedValue({ next: claim }),
	};
	const manager = {
		spawn,
		overrides,
		awaitStartup: async () => {},
		getRecord: () => ({ status: "completed", promise: Promise.resolve("done") }),
	} as unknown as AgentManager;
	const pi = {
		events: { emit: (_: string, event: ScheduleChangeEvent) => events.push(event), on: () => () => {} },
	} as unknown as ExtensionAPI;
	const ctx = { cwd: dir, model, modelRegistry: registry, ui: { notify } } as unknown as ExtensionContext;
	const path = join(dir, file);
	const scheduler = new SubagentScheduler({ clock, homeDir: dir });
	schedulers.push(scheduler);
	const store = new ScheduleStore(path);
	scheduler.start(pi, ctx, manager, store);
	const errors = () => events.flatMap((event) => (event.type === "error" ? [event.error] : []));
	const stored = (id: string) => new ScheduleStore(path).get(id) as ScheduledSubagent;
	return {
		scheduler,
		clock,
		spawn,
		validate,
		defer,
		refuse,
		selectionFailed,
		notify,
		overrides,
		errors,
		stored,
		path,
		store,
	};
}

function job(extra: Partial<NewJobInput> = {}): NewJobInput {
	return {
		name: "job",
		description: "job",
		schedule: "+1m",
		subagent_type: "general-purpose",
		prompt: "work",
		...extra,
	};
}

const explicit = { model: "fixture/model", thinking: "max" as const };

describe("scheduled override approval", () => {
	it("refuses an unapproved or recurring explicit field before any write", () => {
		const { scheduler, refuse, defer } = setup();
		expect(() => scheduler.addJob(job(explicit))).toThrow(/override refused: no approval/);
		expect(refuse).toHaveBeenLastCalledWith(explicit, expect.any(String), { caller: "root", type: "general-purpose" });
		expect(() => scheduler.addJob(job({ thinking: "low" }))).toThrow(/no approval/);
		expect(refuse).toHaveBeenLastCalledWith({ model: undefined, thinking: "low" }, expect.any(String), {
			caller: "root",
			type: "general-purpose",
		});
		expect(() => scheduler.addJob(job({ ...explicit, schedule: "5m" }), undefined, claim)).toThrow(/recurring/);
		expect(scheduler.list()).toEqual([]);
		expect(defer).not.toHaveBeenCalled();
	});

	it("starts an approved one-shot once with its claim, never writing the claim", async () => {
		const { scheduler, clock, spawn, validate, defer, stored, path } = setup();
		const marked = { ...claim, secret: "claim-marker" } as OverrideClaim;
		const { id } = scheduler.addJob(job(explicit), undefined, marked);
		expect(defer).toHaveBeenCalledExactlyOnceWith(marked, "work", explicit, stored(id).schedule);
		expect(stored(id).overrideFields).toEqual(["model", "thinking"]);
		expect(readFileSync(path, "utf8")).not.toContain("claim-marker");
		scheduler.updateJob(id, { name: "renamed" });
		await clock.advance(60_000);
		expect(validate).toHaveBeenCalledWith(marked, {
			type: "general-purpose",
			prompt: "work",
			selection: expect.anything(),
		});
		expect(spawn).toHaveBeenCalledOnce();
		expect(spawn.mock.calls[0]?.[4]).toMatchObject({
			thinkingLevel: "max",
			overrideClaim: marked,
			modelSelection: { source: "param" },
		});

		// Re-arming the spent job cannot replay it.
		scheduler.updateJob(id, { enabled: true, schedule: new Date(clock.now() + 1000).toISOString() });
		await clock.advance(DAY);
		expect(spawn).toHaveBeenCalledOnce();
		expect(stored(id).enabled).toBe(true);
	});

	it("drops captured configured values and needs no claim for them", async () => {
		const { scheduler, clock, spawn, validate } = setup();
		scheduler.addJob(job({ ...explicit, overrideFields: [] }));
		await clock.advance(60_000);
		expect(validate).not.toHaveBeenCalled();
		const options = spawn.mock.calls[0]?.[4];
		expect(options).toMatchObject({ modelSelection: { source: "parent" } });
		expect(options?.thinkingLevel).toBeUndefined();
		expect(options?.overrideClaim).toBeUndefined();
	});

	it.each([
		["model", { model: "fixture/model", thinking: "high" as const }, "param", undefined],
		["thinking", { model: "@captured", thinking: "low" as const }, "parent", "low"],
	])("sends only the explicit `%s`", async (field, values, source, thinking) => {
		const { scheduler, clock, spawn } = setup();
		scheduler.addJob(job({ ...values, overrideFields: [field as "model" | "thinking"] }), undefined, claim);
		await clock.advance(60_000);
		expect(spawn.mock.calls[0]?.[4]).toMatchObject({ modelSelection: { source } });
		expect(spawn.mock.calls[0]?.[4].thinkingLevel).toBe(thinking);
	});

	it.each([
		["restart", explicit],
		["changed field", explicit],
		["unknown provenance", { model: "fixture/model" }],
	])("refuses after a %s and says why", async (kind, values) => {
		const first = setup();
		const { id } = first.scheduler.addJob(job(values), undefined, claim);
		let run = first;
		if (kind === "changed field") first.scheduler.updateJob(id, { prompt: "other work" });
		else {
			first.scheduler.stop();
			if (kind === "unknown provenance") {
				const data = JSON.parse(readFileSync(first.path, "utf8")) as { jobs: ScheduledSubagent[] };
				delete data.jobs[0]?.overrideFields;
				writeFileSync(first.path, JSON.stringify(data));
			}
			run = setup(true, "schedules.json", first.clock);
		}
		await run.clock.advance(60_000);
		expect(run.spawn).not.toHaveBeenCalled();
		expect(run.errors()).toEqual([expect.stringContaining("override refused")]);
		expect(run.notify).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining("cancel it before recreating it"),
			"warning",
		);
		// Only the process that held the approval consumes the slot: another one may still hold it.
		expect(run.stored(id).enabled).toBe(kind !== "changed field");
		expect(run.stored(id).lastStatus).toBe(kind === "changed field" ? "error" : undefined);
		if (kind === "restart") {
			expect(run.scheduler.removeJob(id)).toBe(true);
			expect(run.scheduler.addJob(job(explicit), undefined, claim).id).not.toBe(id);
		}
	});

	it("leaves the slot for the approving process when another one fires first", async () => {
		const owner = setup();
		const { id } = owner.scheduler.addJob(job(explicit), undefined, claim);
		const other = setup(true, "schedules.json", owner.clock);
		owner.scheduler.updateJob(id, { name: "rearmed after the other process" });
		await owner.clock.advance(60_000);
		expect(other.errors()).toEqual([expect.stringContaining("override refused")]);
		expect(other.spawn).not.toHaveBeenCalled();
		expect(owner.spawn).toHaveBeenCalledOnce();
		expect(owner.errors()).toEqual([]);
	});

	it.each(["disable", "edit"])("voids another process's approval after an undone %s", async (kind) => {
		const owner = setup();
		const { id } = owner.scheduler.addJob(job(explicit), undefined, claim);
		const other = setup(true, "schedules.json", owner.clock);
		other.scheduler.updateJob(id, { name: "renamed" });
		expect(owner.stored(id).revision).toBeUndefined();
		other.scheduler.updateJob(id, kind === "disable" ? { enabled: false } : { prompt: "other work" });
		other.scheduler.updateJob(id, kind === "disable" ? { enabled: true } : { prompt: "work" });
		expect(owner.stored(id).revision).toBe(2);
		await owner.clock.advance(60_000);
		expect(owner.spawn).not.toHaveBeenCalled();
		expect(other.spawn).not.toHaveBeenCalled();
		expect(owner.errors()).toEqual([expect.stringContaining("override refused")]);
	});

	it("launches an unknown-provenance job with no stored fields", async () => {
		const first = setup();
		first.scheduler.addJob(job());
		first.scheduler.stop();
		const data = JSON.parse(readFileSync(first.path, "utf8")) as { jobs: ScheduledSubagent[] };
		delete data.jobs[0]?.overrideFields;
		writeFileSync(first.path, JSON.stringify(data));
		const second = setup(true, "schedules.json", first.clock);
		await second.clock.advance(60_000);
		expect(second.spawn).toHaveBeenCalledOnce();
	});

	it("refuses an on-disk reassignment before probing admission for a parked override", async () => {
		const { scheduler, clock, spawn, validate, errors, path, overrides } = setup();
		const { id } = scheduler.addJob(job({ ...explicit, quotaParked: true }), undefined, claim);
		new ScheduleStore(path).update(id, { prompt: "other work" });
		await clock.advance(60_000);
		expect(overrides.admit).not.toHaveBeenCalled();
		expect(validate).not.toHaveBeenCalled();
		expect(spawn).not.toHaveBeenCalled();
		expect(errors()).toEqual([expect.stringContaining("override refused")]);
	});

	const parked = { ...explicit, quotaParked: true };
	const refusal = (now: number) => ({ result: { model: "fixture/model", resetAt: now + 3 * DAY }, next: claim });
	const edits: Record<string, Partial<ScheduledSubagent>> = {
		quotaParked: { quotaParked: false },
		until: { until: "2099-01-01T00:00:00.000Z" },
	};

	it.each(Object.keys(edits))("refuses an on-disk `%s` edit without probing", async (field) => {
		const { scheduler, clock, spawn, errors, path, overrides } = setup();
		const { id } = scheduler.addJob(job(parked), undefined, claim);
		new ScheduleStore(path).update(id, edits[field] as Partial<ScheduledSubagent>);
		await clock.advance(DAY);
		expect(overrides.admit).not.toHaveBeenCalled();
		expect(spawn).not.toHaveBeenCalled();
		expect(errors()).toEqual([expect.stringContaining("override refused")]);
	});

	it("keeps the approval across its own re-park and starts once", async () => {
		const { scheduler, clock, spawn, errors, overrides, stored } = setup();
		const blocked = refusal(clock.now());
		const retryAt = blocked.result.resetAt + QUOTA_RESTART_GRACE_MS;
		overrides.admit.mockResolvedValueOnce(blocked);
		const { id } = scheduler.addJob(job(parked), undefined, claim);
		clock.advance(60_000);
		await new Promise((resolve) => setImmediate(resolve));
		expect(overrides.admit).toHaveBeenCalledOnce();
		expect(spawn).not.toHaveBeenCalled();
		expect(stored(id)).toMatchObject({ enabled: true, schedule: new Date(retryAt).toISOString() });

		// Stop at the retry so the admission settles before the clock can renew its lease.
		clock.advance(retryAt - clock.now());
		await new Promise((resolve) => setImmediate(resolve));
		expect(errors()).toEqual([]);
		expect(overrides.admit).toHaveBeenCalledTimes(2);
		expect(spawn).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.anything(),
			"general-purpose",
			"work",
			expect.objectContaining({ overrideClaim: claim }),
		);
		expect(stored(id)).toMatchObject({ enabled: false, lastStatus: "success", runCount: 1 });
		expect(clock.pending).toBe(0);
	});

	it.each(Object.keys(edits))("neither re-parks nor reauthorizes after an on-disk `%s` edit", async (field) => {
		const { scheduler, clock, spawn, errors, notify, path, overrides, stored } = setup();
		const { id, schedule } = scheduler.addJob(job(parked), undefined, claim);
		overrides.admit.mockImplementationOnce(async () => {
			new ScheduleStore(path).update(id, edits[field] as Partial<ScheduledSubagent>);
			return refusal(clock.now());
		});
		await clock.advance(60_000);
		await new Promise((resolve) => setImmediate(resolve));
		expect(errors()).toEqual([expect.stringContaining("changed during quota admission")]);
		expect(notify).toHaveBeenCalledOnce();
		expect(stored(id)).toMatchObject({ ...edits[field], schedule, enabled: false, lastStatus: "error" });
		await clock.advance(10 * DAY);
		expect(overrides.admit).toHaveBeenCalledOnce();
		expect(spawn).not.toHaveBeenCalled();
	});

	it("reports an unreadable schedule file at fire time and leaves it alone", async () => {
		const { scheduler, clock, spawn, errors, path } = setup();
		scheduler.addJob(job());
		writeFileSync(path, "{");
		await clock.advance(60_000);
		expect(spawn).not.toHaveBeenCalled();
		expect(errors()).toEqual([expect.stringContaining("Cannot read schedule file")]);
		expect(readFileSync(path, "utf8")).toBe("{");
	});

	it("reports an invalid stored model without probing, spawning or rewriting the file", async () => {
		const { scheduler, clock, spawn, errors, path } = setup();
		const { id } = scheduler.addJob(job());
		const data = JSON.parse(readFileSync(path, "utf8")) as { jobs: ScheduledSubagent[] };
		const raw = JSON.stringify({ ...data, jobs: [{ ...data.jobs[0], model: 42 }] });
		writeFileSync(path, raw);
		await clock.advance(60_000);
		expect(spawn).not.toHaveBeenCalled();
		expect(errors()).toEqual([expect.stringContaining("Cannot read schedule file")]);
		expect(readFileSync(path, "utf8")).toBe(raw);
		expect(scheduler.list().find((item) => item.id === id)?.model).toBeUndefined();
	});

	it("does not revive the cached assignment when the store disappears", async () => {
		const { scheduler, clock, spawn, validate, path } = setup();
		const { id } = scheduler.addJob(job(explicit), undefined, claim);
		const writer = new ScheduleStore(path);
		writer.remove(id);
		writer.deleteFileIfEmpty();
		await clock.advance(60_000);
		expect(validate).not.toHaveBeenCalled();
		expect(spawn).not.toHaveBeenCalled();
	});

	it("dispatches the fresh assignment for an ordinary job edited on disk", async () => {
		const { scheduler, clock, spawn, path } = setup();
		const { id } = scheduler.addJob(job());
		new ScheduleStore(path).update(id, { prompt: "other work" });
		await clock.advance(60_000);
		expect(spawn.mock.calls[0]?.[3]).toBe("other work");
	});

	it("records a missing route as an error instead of starting on a fallback", async () => {
		const { scheduler, clock, spawn, errors, stored, selectionFailed, notify } = setup(false);
		const { id } = scheduler.addJob(job({ model: "absent/missing" }));
		await clock.advance(60_000);
		expect(spawn).not.toHaveBeenCalled();
		expect(errors()).toEqual([expect.stringContaining("absent/missing")]);
		expect(selectionFailed).toHaveBeenCalledExactlyOnceWith(
			{ model: "absent/missing", thinking: undefined },
			{ caller: "root", type: "general-purpose", definitionModel: undefined },
			errors()[0],
		);
		expect(notify).not.toHaveBeenCalled();
		expect(stored(id)).toMatchObject({ enabled: false, lastStatus: "error" });
	});

	it("reports a stale approval without ever persisting a running claim", async () => {
		const { scheduler, clock, spawn, validate, errors, stored } = setup();
		const { id } = scheduler.addJob(job(explicit), undefined, claim);
		const before = stored(id);
		let during: ScheduledSubagent | undefined;
		validate.mockImplementation(() => {
			during = stored(id);
			throw new Error("stale approval");
		});
		await clock.advance(60_000);
		expect(during).toEqual(before);
		expect(stored(id)).toMatchObject({ enabled: false, lastStatus: "error" });
		expect(spawn).not.toHaveBeenCalled();
		expect(errors()).toEqual(["stale approval"]);
	});

	it.each(["removed", "expired", "failed start"])("never reuses the approval of a %s job", async (kind) => {
		const { scheduler, store, clock, spawn, errors } = setup();
		const added = scheduler.addJob(job(explicit), undefined, claim);
		const { id } = added;
		if (kind === "removed") {
			expect(scheduler.removeJob(id)).toBe(true);
			store.add(added);
		} else if (kind === "expired") scheduler.updateJob(id, { until: new Date(clock.now()).toISOString() });
		else {
			spawn.mockImplementationOnce(() => {
				throw new Error("start failed");
			});
			await clock.advance(60_000);
		}
		spawn.mockClear();
		scheduler.updateJob(id, {
			enabled: true,
			until: undefined,
			schedule: new Date(clock.now() + 60_000).toISOString(),
		});
		await clock.advance(60_000);
		expect(spawn).not.toHaveBeenCalled();
		expect(errors().at(-1)).toContain("override refused");
	});

	it.each(["past timestamp", "timer error"])("discards approval on arming failure: %s", async (kind) => {
		const { scheduler, clock, spawn, errors, stored } = setup();
		if (kind === "timer error") {
			vi.spyOn(clock, "setTimeout").mockImplementationOnce(() => {
				throw new Error("timer error");
			});
		}
		const schedule = kind === "past timestamp" ? "+0s" : "+1m";
		const { id } = scheduler.addJob(job({ ...explicit, schedule }), undefined, claim);
		expect(errors()).toEqual([expect.stringContaining(kind === "past timestamp" ? "in the past" : "timer error")]);
		if (kind === "past timestamp") expect(stored(id)).toMatchObject({ enabled: false, lastStatus: "error" });
		scheduler.updateJob(id, { enabled: true, schedule: new Date(clock.now() + 60_000).toISOString() });
		await clock.advance(60_000);
		expect(spawn).not.toHaveBeenCalled();
		expect(errors().at(-1)).toContain("override refused");
	});

	it.each(["reschedule", "disable", "reverted edit", "quota timing", "quota mode"])(
		"invalidates the original approval on %s",
		async (change) => {
			const { scheduler, clock, spawn, errors } = setup();
			const input = job({ ...explicit, quotaParked: change === "quota timing" });
			const { id } = scheduler.addJob(input, undefined, claim);
			if (change === "reschedule") scheduler.updateJob(id, { schedule: new Date(clock.now() + 1000).toISOString() });
			if (change === "disable") {
				scheduler.updateJob(id, { enabled: false });
				scheduler.updateJob(id, { enabled: true });
			}
			if (change === "reverted edit") {
				scheduler.updateJob(id, { prompt: "changed" });
				scheduler.updateJob(id, { prompt: input.prompt });
			}
			if (change === "quota timing") scheduler.updateJob(id, {}, { kind: "wait", waitMs: 1000 });
			if (change === "quota mode") scheduler.updateJob(id, { quotaParked: true });
			await clock.advance(60_000);
			expect(spawn).not.toHaveBeenCalled();
			expect(errors()).toEqual([expect.stringContaining("override refused")]);
		},
	);

	it("refuses an approved job whose fields were cleared", async () => {
		const { scheduler, clock, spawn, refuse, errors } = setup();
		const { id } = scheduler.addJob(job(explicit), undefined, claim);
		scheduler.updateJob(id, { overrideFields: [], model: undefined, thinking: undefined });
		await clock.advance(60_000);
		expect(spawn).not.toHaveBeenCalled();
		expect(errors()).toEqual([expect.stringContaining("override refused")]);
		expect(refuse).toHaveBeenLastCalledWith(claim.request, expect.any(String), {
			caller: "root",
			type: "general-purpose",
		});
	});

	it.each([
		["max", "max"],
		["off", "off"],
		["legacy", "off"],
	])("keeps stored effort %s when approval is off, and refuses it once on", async (thinking, expected) => {
		const off = setup(false);
		const { id } = off.scheduler.addJob(job({ ...explicit, schedule: "5m" }));
		off.scheduler.updateJob(id, { thinking });
		expect(off.stored(id).thinking).toBe(thinking);
		await off.clock.advance(300_000);
		expect(off.spawn.mock.calls[0]?.[4]).toMatchObject({
			thinkingLevel: expected,
			modelSelection: { source: "param" },
		});
		await new Promise((resolve) => setImmediate(resolve));
		off.overrides.enabled = true;
		await off.clock.advance(300_000);
		expect(off.spawn).toHaveBeenCalledOnce();
		expect(off.errors()).toEqual([expect.stringContaining("override refused")]);
		expect(off.stored(id)).toMatchObject({ enabled: false, lastStatus: "error" });
		await off.clock.advance(900_000);
		expect(off.errors()).toHaveLength(1);
		expect(off.notify).toHaveBeenCalledOnce();
		expect(off.spawn).toHaveBeenCalledOnce();
	});

	it("disables an unapproved persisted cron override after one refusal", async () => {
		const first = setup(false);
		const { id } = first.scheduler.addJob(job({ thinking: "max", schedule: "0 * * * * *" }));
		first.scheduler.stop();
		const next = setup(true, "schedules.json", first.clock);
		await next.clock.advance(60_000);
		expect(next.stored(id)).toMatchObject({ enabled: false, lastStatus: "error" });
		expect(next.errors()).toEqual([expect.stringContaining("override refused")]);
		await next.clock.advance(180_000);
		expect(next.errors()).toHaveLength(1);
		expect(next.notify).toHaveBeenCalledOnce();
		expect(next.spawn).not.toHaveBeenCalled();
	});
});
