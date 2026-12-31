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
	const refuse = vi.fn((_params: unknown, reason: string) => new Error(`override refused: ${reason}`));
	const overrides = { enabled, validate, defer, refuse };
	const manager = {
		spawn,
		overrides,
		awaitStartup: async () => {},
		getRecord: () => ({ status: "completed", promise: Promise.resolve("done") }),
	} as unknown as AgentManager;
	const pi = {
		events: { emit: (_: string, event: ScheduleChangeEvent) => events.push(event), on: () => () => {} },
	} as unknown as ExtensionAPI;
	const ctx = { cwd: dir, model, modelRegistry: registry } as unknown as ExtensionContext;
	const path = join(dir, file);
	const scheduler = new SubagentScheduler({ clock, homeDir: dir });
	schedulers.push(scheduler);
	const store = new ScheduleStore(path);
	scheduler.start(pi, ctx, manager, store);
	const errors = () => events.flatMap((event) => (event.type === "error" ? [event.error] : []));
	const stored = (id: string) => new ScheduleStore(path).get(id) as ScheduledSubagent;
	return { scheduler, clock, spawn, validate, defer, refuse, overrides, errors, stored, path, store };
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
		expect(refuse).toHaveBeenLastCalledWith(explicit, expect.any(String), "root", "general-purpose");
		expect(() => scheduler.addJob(job({ thinking: "low" }))).toThrow(/no approval/);
		expect(refuse).toHaveBeenLastCalledWith(
			{ model: undefined, thinking: "low" },
			expect.any(String),
			"root",
			"general-purpose",
		);
		expect(() => scheduler.addJob(job({ ...explicit, schedule: "5m" }), undefined, claim)).toThrow(/recurring/);
		expect(scheduler.list()).toEqual([]);
		expect(defer).not.toHaveBeenCalled();
	});

	it("starts an approved one-shot once with its claim, never writing the claim", async () => {
		const { scheduler, clock, spawn, validate, defer, stored, path } = setup();
		const marked = { ...claim, secret: "claim-marker" } as OverrideClaim;
		const { id } = scheduler.addJob(job(explicit), undefined, marked);
		expect(defer).toHaveBeenCalledExactlyOnceWith(marked, "work", explicit);
		expect(stored(id).overrideFields).toEqual(["model", "thinking"]);
		expect(readFileSync(path, "utf8")).not.toContain("claim-marker");
		await clock.advance(60_000);
		expect(validate).toHaveBeenCalledWith(marked, "general-purpose", "work", expect.anything());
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
		expect(stored(id)).toMatchObject({ enabled: false, lastStatus: "error" });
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
		expect(run.stored(id)).toMatchObject({ enabled: false, lastStatus: "error" });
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

	it("reports a stale approval from the policy without starting", async () => {
		const { scheduler, clock, spawn, validate, errors } = setup();
		validate.mockImplementation(() => {
			throw new Error("stale approval");
		});
		scheduler.addJob(job(explicit), undefined, claim);
		await clock.advance(60_000);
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

	it("refuses an approved job whose fields were cleared", async () => {
		const { scheduler, clock, spawn, refuse, errors } = setup();
		const { id } = scheduler.addJob(job(explicit), undefined, claim);
		scheduler.updateJob(id, { overrideFields: [], model: undefined, thinking: undefined });
		await clock.advance(60_000);
		expect(spawn).not.toHaveBeenCalled();
		expect(errors()).toEqual([expect.stringContaining("override refused")]);
		expect(refuse).toHaveBeenLastCalledWith(claim.request, expect.any(String), "root", "general-purpose");
	});

	it("keeps the stored values and behaviour when approval is off, and refuses them once it is on", async () => {
		const off = setup(false);
		off.scheduler.addJob(job({ ...explicit, schedule: "5m" }));
		await off.clock.advance(300_000);
		expect(off.spawn.mock.calls[0]?.[4]).toMatchObject({
			thinkingLevel: "max",
			modelSelection: { source: "param" },
		});
		off.overrides.enabled = true;
		await off.clock.advance(300_000);
		expect(off.spawn).toHaveBeenCalledOnce();
		expect(off.errors()).toEqual([expect.stringContaining("override refused")]);
	});
});
