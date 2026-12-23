/**
 * quota-admission.test.ts — router admission on the Agent tool and on
 * quota-parked scheduled jobs.
 *
 * The router is faked on a real EventEmitter with the reply envelope
 * pi-subscription-router uses, so the channel names and reply shape are pinned
 * here and not only in the router's repo.
 */
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.ts", async () => {
	const actual = await vi.importActual<typeof import("../src/agent-runner.ts")>("../src/agent-runner.ts");
	return { ...actual, runAgent: vi.fn(() => new Promise(() => {})) };
});

import { FakeClock } from "@nredd/pi-test-lib/clock";
import type { Clock } from "../src/clock.ts";
import subagentsExtension from "../src/index.ts";
import { setModelTiers } from "../src/model-tiers.ts";
import {
	ADMIT_CHANNEL,
	ADMIT_REFRESH_TIMEOUT_MS,
	admissionOutcome,
	checkAdmission,
	PARKED_RESUME_DELAY_MS,
	parkPlan,
	QUOTA_RESTART_GRACE_MS,
} from "../src/quota-admission.ts";
import { SubagentScheduler } from "../src/schedule.ts";
import { resolveStorePath, ScheduleStore } from "../src/schedule-store.ts";
import { bootPi, ctx, hermeticDir, textOf } from "./fixtures/boot-extension.ts";

type Verdict = { ok: boolean; resetAt?: number; waitMs?: number; wait?: boolean } | "error" | "silent" | "garbage";

/** `pi.events` backed by an EventEmitter, with a fake router answering admission. */
function routerBus(
	verdict: (model: string, request: { requestId: string; model: string; refresh?: boolean }) => Verdict,
) {
	const emitter = new EventEmitter();
	const asked: string[] = [];
	const requests: { requestId: string; model: string; refresh?: boolean }[] = [];
	const events = {
		emit: (channel: string, data: unknown) => emitter.emit(channel, data),
		on: (channel: string, handler: (data: unknown) => void) => {
			emitter.on(channel, handler);
			return () => emitter.off(channel, handler);
		},
	};
	emitter.on(ADMIT_CHANNEL, async (raw: { requestId: string; model: string; refresh?: boolean }) => {
		asked.push(raw.model);
		requests.push(raw);
		const answer = verdict(raw.model, raw);
		if (answer === "silent") return;
		await Promise.resolve();
		const reply =
			answer === "error"
				? { success: false, error: "boom" }
				: answer === "garbage"
					? "nonsense"
					: { success: true, data: answer };
		emitter.emit(`${ADMIT_CHANNEL}:reply:${raw.requestId}`, reply);
	});
	return { events, asked, requests };
}

const MODEL = { provider: "anthropic", id: "claude-sonnet-5-5", name: "Sonnet" };

describe("checkAdmission", () => {
	it("refuses an already cancelled admission without registering or emitting", async () => {
		const clock = new FakeClock();
		const controller = new AbortController();
		controller.abort();
		const events = { on: vi.fn(), emit: vi.fn() };
		await expect(checkAdmission(events, "fixture/model", { clock, signal: controller.signal })).rejects.toMatchObject({
			name: "AbortError",
		});
		expect(events.on).not.toHaveBeenCalled();
		expect(events.emit).not.toHaveBeenCalled();
		expect(clock.pending).toBe(0);
	});

	it("returns the block and its reset when the router refuses", async () => {
		const { events, asked } = routerBus(() => ({ ok: false, resetAt: 1234 }));
		expect(await checkAdmission(events, "anthropic/x")).toEqual({ model: "anthropic/x", resetAt: 1234 });
		expect(asked).toEqual(["anthropic/x"]);
	});

	it("carries the router's wait verdict and ignores a non-boolean one", async () => {
		const { events } = routerBus(() => ({ ok: false, resetAt: 1, wait: false }));
		expect(await checkAdmission(events, "anthropic/x")).toEqual({ model: "anthropic/x", resetAt: 1, wait: false });
		const bad = routerBus(() => ({ ok: false, resetAt: 1, wait: "yes" as never }));
		expect(await checkAdmission(bad.events, "anthropic/x")).toEqual({ model: "anthropic/x", resetAt: 1 });
	});

	it("admits on ok, router errors, malformed replies, and silence", async () => {
		for (const answer of [{ ok: true }, "error", "garbage", "silent"] as const) {
			const { events } = routerBus(() => answer);
			expect(await checkAdmission(events, "anthropic/x"), String(answer)).toBeUndefined();
		}
	});

	it("drops a non-numeric reset rather than trusting it", async () => {
		const { events } = routerBus(() => ({ ok: false, resetAt: "soon" as never }));
		expect(await checkAdmission(events, "anthropic/x")).toEqual({ model: "anthropic/x", resetAt: undefined });
	});

	it("carries a valid non-negative waitMs and ignores malformed waitMs values", async () => {
		const good = routerBus(() => ({ ok: false, resetAt: 2000, waitMs: 500 }));
		expect(await checkAdmission(good.events, "anthropic/x")).toEqual({
			model: "anthropic/x",
			resetAt: 2000,
			waitMs: 500,
		});
		const zero = routerBus(() => ({ ok: false, resetAt: 2000, waitMs: 0 }));
		expect(await checkAdmission(zero.events, "anthropic/x")).toEqual({
			model: "anthropic/x",
			resetAt: 2000,
			waitMs: 0,
		});
		for (const badWait of [-1, Number.NaN, Number.POSITIVE_INFINITY, "soon"] as unknown[]) {
			const bad = routerBus(() => ({ ok: false, resetAt: 2000, waitMs: badWait as number }));
			expect(await checkAdmission(bad.events, "anthropic/x")).toEqual({ model: "anthropic/x", resetAt: 2000 });
		}
	});

	it("sends refresh: true and waits up to ADMIT_REFRESH_TIMEOUT_MS when revalidating", async () => {
		const clock = new FakeClock();
		const silent = routerBus(() => "silent");
		const pending = checkAdmission(silent.events, "anthropic/x", { clock, refresh: true });
		expect(silent.requests).toEqual([expect.objectContaining({ model: "anthropic/x", refresh: true })]);
		expect(clock.timeoutDelays).toEqual([ADMIT_REFRESH_TIMEOUT_MS]);
		clock.advance(ADMIT_REFRESH_TIMEOUT_MS);
		expect(await pending).toBeUndefined();
	});
});

describe("parkPlan", () => {
	const block = (extra: object) => ({ model: "anthropic/x", ...extra });

	it("adds the restart grace to both the persisted reset and the relative wait", () => {
		expect(parkPlan(block({ resetAt: 10_000, waitMs: 4_000 }), 0)).toEqual({
			startAt: 10_000 + QUOTA_RESTART_GRACE_MS,
			waitMs: 4_000 + QUOTA_RESTART_GRACE_MS,
		});
	});

	it("falls back to resetAt - now for a router without waitMs", () => {
		expect(parkPlan(block({ resetAt: 10_000 }), 3_000)).toEqual({
			startAt: 10_000 + QUOTA_RESTART_GRACE_MS,
			waitMs: 7_000 + QUOTA_RESTART_GRACE_MS,
		});
	});

	it("refuses to park without a reset, when the router says fail now, or with no wait left", () => {
		expect(parkPlan(block({}), 0)).toBeUndefined();
		expect(parkPlan(block({ resetAt: 10_000, wait: false }), 0)).toBeUndefined();
		expect(parkPlan(block({ resetAt: 10_000, waitMs: 0 }), 0)).toBeUndefined();
		expect(parkPlan(block({ resetAt: 1_000 }), 5_000)).toBeUndefined();
	});
});

describe("admissionOutcome", () => {
	it.each([
		[{ success: false }, "no valid admission reply"],
		[{ success: true, data: { ok: true, resolvedModel: "fixture/model" } }, "admission did not bind the pinned model"],
		[
			{ success: true, data: { ok: true, binding: true, resolvedModel: "fixture/other" } },
			"admission did not bind the pinned model",
		],
	])("does not substitute after acknowledgement when the final reply is %j", async (reply, reason) => {
		const { events } = routerBus(() => "silent");
		events.on(ADMIT_CHANNEL, (raw) => {
			const { requestId } = raw as { requestId: string };
			events.emit(`${ADMIT_CHANNEL}:pin:${requestId}`, { tier: "cheap", model: "fixture/model" });
			events.emit(`${ADMIT_CHANNEL}:reply:${requestId}`, reply);
		});
		await expect(admissionOutcome(events, "router/cheap")).resolves.toEqual({
			quotaSignal: true,
			block: { model: "router/cheap", wait: false, refusal: `Pinned tier @cheap -> fixture/model: ${reason}.` },
		});
	});

	it.each([
		undefined,
		{ tier: 0, model: "fixture/model" },
		{ tier: "cheap", model: 1 },
		{ tier: "other", model: "fixture/model" },
	])("ignores a malformed or mismatched pin acknowledgement (%j)", (ack) => {
		const { events } = routerBus(() => "silent");
		const clock = new FakeClock();
		events.on(ADMIT_CHANNEL, (raw) => {
			events.emit(`${ADMIT_CHANNEL}:pin:${(raw as { requestId: string }).requestId}`, ack);
		});
		const pending = admissionOutcome(events, "router/cheap", { clock });
		clock.advance(100);
		return expect(pending).resolves.toEqual({ quotaSignal: false });
	});

	it("uses the real clock and timeout when only events and a model are given", async () => {
		const { events } = routerBus(() => ({ ok: true }));
		expect(await admissionOutcome(events, "anthropic/x")).toEqual({ quotaSignal: true, resolvedModel: undefined });
	});
});

describe("Agent tool admission", () => {
	const SESSION_ID = "quota-admission-session";

	async function boot(verdict: (model: string) => Verdict) {
		const hermetic = hermeticDir();
		const { pi, tools, lifecycle } = bootPi();
		const bus = routerBus(verdict);
		pi.events = bus.events;
		subagentsExtension(pi);
		const c = ctx({
			model: MODEL,
			sessionManager: { getSessionId: vi.fn(() => SESSION_ID), getBranch: vi.fn(() => []) },
		});
		await lifecycle.get("session_start")?.({}, c);
		const run = (params: Record<string, unknown>) =>
			tools.get("Agent").execute("tc", { prompt: "go", description: "sweep", ...params }, undefined, undefined, c);
		const jobs = () => new ScheduleStore(resolveStorePath(c.cwd, SESSION_ID)).list();
		const done = async () => {
			await lifecycle.get("session_shutdown")?.();
			hermetic.restore();
		};
		return { run, jobs, done, asked: bus.asked };
	}

	it("parks a blocked background dispatch as a quota one-shot at the reset", async () => {
		const resetAt = Date.now() + 3_600_000;
		const { run, jobs, done, asked } = await boot(() => ({ ok: false, resetAt }));
		try {
			const reply = textOf(await run({ subagent_type: "general-purpose", run_in_background: true }));
			expect(asked).toEqual(["anthropic/claude-sonnet-5-5"]);
			expect(reply).toContain("is exhausted");
			expect(reply).toContain("Queued");
			const [job] = jobs();
			// No explicit request: do not freeze today's parent/configured selection.
			expect(job!.model).toBeUndefined();
			expect(job).toMatchObject({
				scheduleType: "once",
				schedule: new Date(resetAt + QUOTA_RESTART_GRACE_MS).toISOString(),
				prompt: "go",
				quotaParked: true,
				enabled: true,
			});
		} finally {
			await done();
		}
	});

	it("fails a blocked foreground dispatch with the reset instead of parking", async () => {
		const resetAt = Date.now() + 3_600_000;
		const { run, jobs, done } = await boot(() => ({ ok: false, resetAt }));
		try {
			await expect(run({ subagent_type: "general-purpose", run_in_background: false })).rejects.toThrow(
				new Date(resetAt).toISOString(),
			);
			expect(jobs()).toEqual([]);
		} finally {
			await done();
		}
	});

	it("fails a blocked background dispatch when the router's policy says not to wait", async () => {
		const resetAt = Date.now() + 3_600_000;
		const { run, jobs, done } = await boot(() => ({ ok: false, resetAt, wait: false }));
		try {
			await expect(run({ subagent_type: "general-purpose", run_in_background: true })).rejects.toThrow(
				new Date(resetAt).toISOString(),
			);
			expect(jobs()).toEqual([]);
		} finally {
			await done();
		}
	});

	it("fails a blocked background dispatch whose reset is unknown", async () => {
		const { run, jobs, done } = await boot(() => ({ ok: false }));
		try {
			await expect(run({ subagent_type: "general-purpose", run_in_background: true })).rejects.toThrow(/unknown time/);
			expect(jobs()).toEqual([]);
		} finally {
			await done();
		}
	});

	it("fails a blocked background dispatch whose waitMs is zero", async () => {
		const resetAt = Date.now() + 60_000;
		const { run, jobs, done } = await boot(() => ({ ok: false, resetAt, waitMs: 0 }));
		try {
			await expect(run({ subagent_type: "general-purpose", run_in_background: true })).rejects.toThrow(
				new Date(resetAt).toISOString(),
			);
			expect(jobs()).toEqual([]);
		} finally {
			await done();
		}
	});

	it("starts an admitted dispatch normally", async () => {
		const { run, jobs, done } = await boot(() => ({ ok: true }));
		try {
			const reply = textOf(await run({ subagent_type: "general-purpose", run_in_background: true }));
			expect(reply).toContain("Agent ID:");
			expect(jobs()).toEqual([]);
		} finally {
			await done();
		}
	});
});

describe("SubagentScheduler — quota-parked jobs", () => {
	let tmp: string;
	let store: ScheduleStore;
	let scheduler: SubagentScheduler;
	let manager: any;
	let scheduled: { type: string; error?: string }[];

	function start(verdict: Parameters<typeof routerBus>[0]) {
		const bus = routerBus(verdict);
		const pi = { events: bus.events } as any;
		bus.events.on("subagents:scheduled", (e) => scheduled.push(e as { type: string; error?: string }));
		const c = {
			cwd: "/tmp",
			model: MODEL,
			modelRegistry: { find: vi.fn(), getAll: () => [], getAvailable: () => [] },
			sessionManager: { getSessionId: () => "sess-1" },
		} as any;
		scheduler.start(pi, c, manager, store);
		return bus;
	}

	function park(offsetMs = 1_000) {
		return scheduler.addJob({
			name: "parked",
			description: "parked",
			schedule: new Date(Date.now() + offsetMs).toISOString(),
			subagent_type: "general-purpose",
			prompt: "go",
			quotaParked: true,
		});
	}

	beforeEach(({ onTestFinished }) => {
		vi.useFakeTimers();
		scheduled = [];
		tmp = makeTestTempDir("scheduler-quota-", onTestFinished);
		store = new ScheduleStore(join(tmp, "s.json"));
		scheduler = new SubagentScheduler();
		manager = {
			spawn: vi.fn(() => "agent-1"),
			awaitStartup: vi.fn(async () => {}),
			getRecord: vi.fn(() => ({ promise: Promise.resolve("done") })),
		};
	});

	afterEach(() => {
		scheduler.stop();
		vi.useRealTimers();
	});

	it("starts once the router admits it", async () => {
		const bus = start(() => ({ ok: true }));
		const job = park();
		await vi.advanceTimersByTimeAsync(2_000);
		expect(bus.asked).toEqual(["anthropic/claude-sonnet-5-5"]);
		expect(manager.spawn).toHaveBeenCalledTimes(1);
		expect(store.get(job.id)?.enabled).toBe(false);
	});

	it("re-parks at the new reset while the model is still blocked, then starts", async () => {
		let resetAt: number | undefined = Date.now() + 10 * 60_000;
		start(() => (resetAt === undefined ? { ok: true } : { ok: false, resetAt }));
		const job = park();
		await vi.advanceTimersByTimeAsync(2_000);
		expect(manager.spawn).not.toHaveBeenCalled();
		expect(store.get(job.id)).toMatchObject({
			enabled: true,
			schedule: new Date(resetAt + QUOTA_RESTART_GRACE_MS).toISOString(),
		});

		resetAt = undefined;
		await vi.advanceTimersByTimeAsync(12 * 60_000);
		expect(manager.spawn).toHaveBeenCalledTimes(1);
	});

	it("errors instead of spawning or re-parking when the router's policy now says fail", async () => {
		start(() => ({ ok: false, resetAt: Date.now() + 10 * 60_000, wait: false }));
		const job = park();
		await vi.advanceTimersByTimeAsync(2_000);
		expect(manager.spawn).not.toHaveBeenCalled();
		expect(store.get(job.id)).toMatchObject({ enabled: false, lastStatus: "error" });
		expect(store.get(job.id)?.lastRun).toBeDefined();
		expect(scheduled.filter((e) => e.type === "error")).toHaveLength(1);
	});

	it("errors instead of spawning when the refusal carries no reset to park at", async () => {
		start(() => ({ ok: false }));
		const job = park();
		await vi.advanceTimersByTimeAsync(2_000);
		expect(manager.spawn).not.toHaveBeenCalled();
		expect(store.get(job.id)).toMatchObject({ enabled: false, lastStatus: "error" });
		expect(scheduled.filter((e) => e.type === "error")).toEqual([
			expect.objectContaining({ error: expect.stringContaining("unknown time") }),
		]);
	});

	it("errors instead of spawning when the refusal's reset is already past", async () => {
		start(() => ({ ok: false, resetAt: Date.now() - 1_000 }));
		const job = park();
		await vi.advanceTimersByTimeAsync(2_000);
		expect(manager.spawn).not.toHaveBeenCalled();
		expect(store.get(job.id)).toMatchObject({ enabled: false, lastStatus: "error" });
		expect(store.get(job.id)?.lastRun).toBeDefined();
		expect(scheduled.filter((e) => e.type === "error")).toEqual([
			expect.objectContaining({ error: expect.stringContaining("The agent was not started.") }),
		]);
	});

	it("starts anyway when the router is gone, since admission fails open", async () => {
		start(() => "silent");
		park();
		await vi.advanceTimersByTimeAsync(2_000);
		expect(manager.spawn).toHaveBeenCalledTimes(1);
	});

	it("re-admits a parked job whose reset passed while pi was closed", async () => {
		// Persisted by a previous process whose timer never fired.
		store.add({
			id: "parked-while-closed",
			name: "parked",
			description: "parked",
			scheduleType: "once",
			schedule: new Date(Date.now() - 60_000).toISOString(),
			subagent_type: "general-purpose",
			prompt: "go",
			enabled: true,
			createdAt: new Date(Date.now() - 3_600_000).toISOString(),
			runCount: 0,
			quotaParked: true,
		} as any);
		const bus = start(() => ({ ok: true }));
		expect(store.get("parked-while-closed")?.lastStatus).not.toBe("error");
		// Not at once: the router warms its usage cache on session_start first.
		await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS - 1);
		expect(manager.spawn).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(bus.asked).toEqual(["anthropic/claude-sonnet-5-5"]);
		expect(manager.spawn).toHaveBeenCalledTimes(1);
	});

	it("still errors an ordinary past one-shot on start", () => {
		store.add({
			id: "past",
			name: "past",
			description: "past",
			scheduleType: "once",
			schedule: new Date(Date.now() - 60_000).toISOString(),
			subagent_type: "general-purpose",
			prompt: "go",
			enabled: true,
			createdAt: new Date().toISOString(),
			runCount: 0,
		} as any);
		start(() => ({ ok: true }));
		expect(store.get("past")).toMatchObject({ enabled: false, lastStatus: "error" });
	});

	it("leaves ordinary jobs on the synchronous upstream path", () => {
		const bus = start(() => ({ ok: false, resetAt: Date.now() + 60_000 }));
		scheduler.addJob({
			name: "plain",
			description: "plain",
			schedule: "+1s",
			subagent_type: "general-purpose",
			prompt: "go",
		});
		vi.advanceTimersByTime(2_000);
		expect(bus.asked).toEqual([]);
		expect(manager.spawn).toHaveBeenCalledTimes(1);
	});

	it("keeps live quota parks bounded by elapsed time across wall-clock rollback and MAX_TIMER_MS chunks", async () => {
		const bus = start(() => ({ ok: true }));
		const base = Date.now();
		// Park with a relative wait budget larger than MAX_TIMER_MS (2^31 - 1 ms) so armRelative re-arms in steps.
		const overMax = 2_147_483_647 + 5_000;
		scheduler.addJob(
			{
				name: "long-park",
				description: "long-park",
				schedule: new Date(base + overMax).toISOString(),
				subagent_type: "general-purpose",
				prompt: "go",
				quotaParked: true,
			},
			{ kind: "wait", waitMs: overMax },
		);
		// Roll wall clock back 4 hours before the first chunk finishes; elapsed timer must not grow.
		vi.setSystemTime(base - 4 * 3_600_000);
		await vi.advanceTimersByTimeAsync(2_147_483_647);
		expect(manager.spawn).not.toHaveBeenCalled();
		// Roll wall clock back again before the final chunk fires.
		vi.setSystemTime(base - 8 * 3_600_000);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(bus.asked).toEqual(["anthropic/claude-sonnet-5-5"]);
		expect(manager.spawn).toHaveBeenCalledTimes(1);
	});

	it("re-parks from relative waitMs across wall-clock rollback and clears lastSlot when schedule is unchanged", async () => {
		const base = Date.now();
		const target = base + 5 * 60_000;
		let attempts = 0;
		start(() => {
			attempts++;
			if (attempts === 1) {
				// Roll wall clock back 3 hours right before repark runs; waitMs must still bound the timer to 5m + grace.
				vi.setSystemTime(base - 3 * 3_600_000);
				return { ok: false, resetAt: target - QUOTA_RESTART_GRACE_MS, waitMs: 5 * 60_000 - QUOTA_RESTART_GRACE_MS };
			}
			return { ok: true };
		});
		const job = scheduler.addJob(
			{
				name: "same-schedule",
				description: "same-schedule",
				schedule: new Date(target).toISOString(),
				subagent_type: "general-purpose",
				prompt: "go",
				quotaParked: true,
			},
			{ kind: "wait", waitMs: 1_000 },
		);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(attempts).toBe(1);
		expect(manager.spawn).not.toHaveBeenCalled();
		// Same schedule string as before, yet lastSlot was cleared and the timer is armed for 5m elapsed (not 3h5m).
		expect(store.get(job.id)).toMatchObject({
			enabled: true,
			schedule: new Date(target).toISOString(),
			lastSlot: undefined,
		});
		await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
		expect(manager.spawn).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(attempts).toBe(2);
		expect(manager.spawn).toHaveBeenCalledTimes(1);
	});

	it("revalidates a persisted quota park on restart after warm-up delay instead of firing early or waiting out a rollback", async () => {
		const base = Date.now();
		// Case 1: persisted schedule is 2s in the future (< PARKED_RESUME_DELAY_MS) — must not fire at 2s before warm-up.
		store.add({
			id: "near-future",
			name: "near-future",
			description: "near-future",
			scheduleType: "once",
			schedule: new Date(base + 2_000).toISOString(),
			subagent_type: "general-purpose",
			prompt: "go",
			enabled: true,
			createdAt: new Date(base - 60_000).toISOString(),
			runCount: 0,
			quotaParked: true,
		} as any);
		// Case 2: persisted schedule looks 10h away after a rollback — must revalidate at PARKED_RESUME_DELAY_MS and re-bound.
		store.add({
			id: "rolled-back",
			name: "rolled-back",
			description: "rolled-back",
			scheduleType: "once",
			schedule: new Date(base + 10 * 3_600_000).toISOString(),
			subagent_type: "general-purpose",
			prompt: "go",
			enabled: true,
			createdAt: new Date(base - 60_000).toISOString(),
			runCount: 0,
			quotaParked: true,
		} as any);
		let calls = 0;
		const bus = start(() => {
			calls++;
			if (calls <= 2) {
				return { ok: false, resetAt: Date.now() + 2 * 60_000, waitMs: 2 * 60_000 };
			}
			return { ok: true };
		});
		// At 2s (when near-future's wall timestamp passes), neither job has asked or spawned yet.
		await vi.advanceTimersByTimeAsync(2_000);
		expect(bus.requests).toEqual([]);
		expect(manager.spawn).not.toHaveBeenCalled();
		// At PARKED_RESUME_DELAY_MS, both persisted parks revalidate with refresh: true and re-park to 2m + grace.
		await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS - 2_000);
		expect(bus.requests).toHaveLength(2);
		expect(bus.requests.every((req) => req.refresh === true)).toBe(true);
		expect(manager.spawn).not.toHaveBeenCalled();
		// After 2m + QUOTA_RESTART_GRACE_MS elapsed, both fire and dispatch (neither waits 10h).
		await vi.advanceTimersByTimeAsync(2 * 60_000 + QUOTA_RESTART_GRACE_MS);
		expect(manager.spawn).toHaveBeenCalledTimes(2);
	});

	it("carries the remaining wait through a disable and re-enable of a live quota park, whatever the wall clock does", async () => {
		start(() => ({ ok: true }));
		const base = Date.now();
		const job = scheduler.addJob(
			{
				name: "toggled",
				description: "toggled",
				schedule: new Date(base + 10 * 60_000).toISOString(),
				subagent_type: "general-purpose",
				prompt: "go",
				quotaParked: true,
			},
			{ kind: "wait", waitMs: 10 * 60_000 },
		);
		await vi.advanceTimersByTimeAsync(2 * 60_000);
		scheduler.updateJob(job.id, { enabled: false });
		await vi.advanceTimersByTimeAsync(3 * 60_000);
		// A 6h wall rollback must not stretch the 5m left to 6h5m.
		vi.setSystemTime(Date.now() - 6 * 3_600_000);
		scheduler.updateJob(job.id, { enabled: true });
		await vi.advanceTimersByTimeAsync(5 * 60_000 - 1_000);
		expect(manager.spawn).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(manager.spawn).toHaveBeenCalledTimes(1);
	});

	it("carries the remaining wait through an edit of a live quota park, but not through a new schedule", async () => {
		start(() => ({ ok: true }));
		const base = Date.now();
		const job = scheduler.addJob(
			{
				name: "edited",
				description: "edited",
				schedule: new Date(base + 10 * 60_000).toISOString(),
				subagent_type: "general-purpose",
				prompt: "go",
				quotaParked: true,
			},
			{ kind: "wait", waitMs: 10 * 60_000 },
		);
		await vi.advanceTimersByTimeAsync(4 * 60_000);
		vi.setSystemTime(Date.now() - 6 * 3_600_000);
		scheduler.updateJob(job.id, { description: "renamed" });
		await vi.advanceTimersByTimeAsync(6 * 60_000 - 1_000);
		expect(manager.spawn).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(manager.spawn).toHaveBeenCalledTimes(1);
		// A rescheduled park is the owner's new target, armed from the wall clock.
		const other = scheduler.addJob(
			{
				name: "rescheduled",
				description: "rescheduled",
				schedule: new Date(Date.now() + 10 * 60_000).toISOString(),
				subagent_type: "general-purpose",
				prompt: "go",
				quotaParked: true,
			},
			{ kind: "wait", waitMs: 10 * 60_000 },
		);
		scheduler.updateJob(other.id, { schedule: new Date(Date.now() + 60_000).toISOString() });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(manager.spawn).toHaveBeenCalledTimes(2);
	});

	it("keeps a restart revalidation pending, not a wall-clock fire, when a restored park is edited", async () => {
		const target = savedPark("restored-edit", 2_000);
		const bus = start(() => ({ ok: true }));
		scheduler.updateJob("restored-edit", { description: "renamed" });
		await vi.advanceTimersByTimeAsync(2_000);
		expect(bus.requests).toEqual([]);
		await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS - 2_000);
		expect(bus.requests).toEqual([expect.objectContaining({ refresh: true })]);
		expect(target).toBeLessThan(Date.now());
		expect(manager.spawn).toHaveBeenCalledTimes(1);
	});

	it("does not carry a wait for a job that is not a quota park or has no recorded arming", async () => {
		start(() => ({ ok: true }));
		const plain = scheduler.addJob({
			name: "plain",
			description: "plain",
			schedule: new Date(Date.now() + 60_000).toISOString(),
			subagent_type: "general-purpose",
			prompt: "go",
		});
		scheduler.updateJob(plain.id, { description: "renamed" });
		savedPark("unrecorded", 60_000, { enabled: false });
		scheduler.updateJob("unrecorded", { enabled: true });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(manager.spawn).toHaveBeenCalledTimes(2);
	});

	describe("elapsed-time arming on the host's monotonic clock", () => {
		const MAX_TIMER_MS = 2_147_483_647;

		/** A scheduler on `clock` (the FakeClock, or a view of it) with an admitting router. */
		function startOn(clock: Clock) {
			const local = new SubagentScheduler({ clock });
			const bus = routerBus(() => ({ ok: true }));
			const c = {
				cwd: "/tmp",
				model: MODEL,
				modelRegistry: { find: vi.fn(), getAll: () => [], getAvailable: () => [] },
				sessionManager: { getSessionId: () => "sess-1" },
			} as any;
			local.start({ events: bus.events } as any, c, manager, store);
			return local;
		}

		function parkOn(local: SubagentScheduler, clock: { now(): number }, waitMs: number) {
			return local.addJob(
				{
					name: "mono",
					description: "mono",
					schedule: new Date(clock.now() + waitMs).toISOString(),
					subagent_type: "general-purpose",
					prompt: "go",
					quotaParked: true,
				},
				{ kind: "wait", waitMs },
			);
		}

		it("waits the full elapsed budget when the wall clock rolls back mid-wait", async () => {
			const fake = new FakeClock();
			const local = startOn(fake);
			parkOn(local, fake, 10 * 60_000);
			fake.advance(5 * 60_000);
			fake.rollBackWall(6 * 3_600_000);
			fake.advance(5 * 60_000 - 1);
			await vi.advanceTimersByTimeAsync(0);
			expect(manager.spawn).not.toHaveBeenCalled();
			fake.advance(1);
			await vi.advanceTimersByTimeAsync(0);
			expect(manager.spawn).toHaveBeenCalledTimes(1);
			local.stop();
		});

		it("counts monotonic time a late wake reports beyond the timer step", async () => {
			const fake = new FakeClock();
			let slept = 0;
			const local = startOn({
				now: fake.now,
				monotonicNow: () => fake.monotonicNow() + slept,
				setTimeout: (cb, ms) => fake.setTimeout(cb, ms),
				setInterval: (cb, ms) => fake.setInterval(cb, ms),
			});
			parkOn(local, fake, MAX_TIMER_MS + 10 * 60_000);
			// The host slept 8m through the first chunk: only 2m of the budget remain after it.
			slept = 8 * 60_000;
			fake.advance(MAX_TIMER_MS);
			fake.advance(2 * 60_000 - 1);
			await vi.advanceTimersByTimeAsync(0);
			expect(manager.spawn).not.toHaveBeenCalled();
			fake.advance(1);
			await vi.advanceTimersByTimeAsync(0);
			expect(manager.spawn).toHaveBeenCalledTimes(1);
			local.stop();
		});

		it("re-admits an edited live park whose elapsed wait ran out under a monotonic jump", async () => {
			const fake = new FakeClock();
			let slept = 0;
			const requests: unknown[] = [];
			const local = new SubagentScheduler({
				clock: {
					now: fake.now,
					monotonicNow: () => fake.monotonicNow() + slept,
					setTimeout: (cb, ms) => fake.setTimeout(cb, ms),
					setInterval: (cb, ms) => fake.setInterval(cb, ms),
				},
			});
			const bus = routerBus((_model, req) => {
				requests.push(req);
				return { ok: true };
			});
			const c = {
				cwd: "/tmp",
				model: MODEL,
				modelRegistry: { find: vi.fn(), getAll: () => [], getAvailable: () => [] },
				sessionManager: { getSessionId: () => "sess-1" },
			} as any;
			local.start({ events: bus.events } as any, c, manager, store);
			const job = parkOn(local, fake, 5 * 60_000);
			fake.advance(4 * 60_000);
			slept = 2 * 60_000;
			local.updateJob(job.id, { description: "renamed" });
			fake.advance(PARKED_RESUME_DELAY_MS - 1);
			await vi.advanceTimersByTimeAsync(0);
			expect(requests).toEqual([]);
			fake.advance(1);
			await vi.advanceTimersByTimeAsync(0);
			expect(requests).toEqual([expect.objectContaining({ refresh: true })]);
			// A spent live wait has no wall floor: the admit starts it even though the wall target is 1m ahead.
			expect(manager.spawn).toHaveBeenCalledTimes(1);
			local.stop();
		});

		it("falls back to the timer step on a clock without monotonicNow", async () => {
			const fake = new FakeClock();
			const local = startOn({
				now: fake.now,
				setTimeout: (cb, ms) => fake.setTimeout(cb, ms),
				setInterval: (cb, ms) => fake.setInterval(cb, ms),
			});
			const job = parkOn(local, fake, MAX_TIMER_MS + 5_000);
			fake.advance(MAX_TIMER_MS);
			expect(manager.spawn).not.toHaveBeenCalled();
			// The wall-time stamp still carries the wait through an edit.
			local.updateJob(job.id, { description: "renamed" });
			fake.advance(5_000);
			await vi.advanceTimersByTimeAsync(0);
			expect(manager.spawn).toHaveBeenCalledTimes(1);
			local.stop();
		});
	});

	/** A persisted, enabled quota park whose saved target is `offsetMs` from now. */
	function savedPark(id: string, offsetMs: number, extra: Record<string, unknown> = {}) {
		const base = Date.now();
		store.add({
			id,
			name: id,
			description: id,
			scheduleType: "once",
			schedule: new Date(base + offsetMs).toISOString(),
			subagent_type: "general-purpose",
			prompt: "go",
			enabled: true,
			createdAt: new Date(base - 60_000).toISOString(),
			runCount: 0,
			quotaParked: true,
			...extra,
		} as any);
		return base + offsetMs;
	}

	it("keeps a saved future park waiting for its target when the router admits after restart", async () => {
		const target = savedPark("far", 10 * 3_600_000);
		const bus = start(() => ({ ok: true }));
		await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS + 1_000);
		expect(bus.requests).toEqual([expect.objectContaining({ refresh: true })]);
		expect(manager.spawn).not.toHaveBeenCalled();
		expect(store.get("far")).toMatchObject({ enabled: true, quotaParked: true });
		await vi.advanceTimersByTimeAsync(9 * 3_600_000);
		expect(manager.spawn).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(target - Date.now() + 1_000);
		expect(manager.spawn).toHaveBeenCalledTimes(1);
		expect(store.get("far")?.enabled).toBe(false);
	});

	it("still starts a saved park whose target already passed when the router admits after restart", async () => {
		savedPark("due", -5_000);
		start(() => ({ ok: true }));
		await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS);
		expect(manager.spawn).toHaveBeenCalledTimes(1);
	});

	it("re-parks a saved future park from the router's refusal after restart", async () => {
		savedPark("refused", 10 * 3_600_000);
		let calls = 0;
		start(() => (++calls === 1 ? { ok: false, resetAt: Date.now() + 120_000, waitMs: 120_000 } : { ok: true }));
		await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS);
		expect(manager.spawn).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(120_000 + QUOTA_RESTART_GRACE_MS);
		expect(manager.spawn).toHaveBeenCalledTimes(1);
	});

	it.each([
		["a router error (refresh rejected)", "error"],
		["a garbage reply", "garbage"],
		["no answer within the refresh timeout", "silent"],
	] as const)("does not admit a saved future park early on %s", async (_label, verdict) => {
		const target = savedPark("noevidence", 3_600_000);
		start((_model, req) => (req.refresh ? verdict : { ok: true }));
		await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS + ADMIT_REFRESH_TIMEOUT_MS + 1_000);
		expect(manager.spawn).not.toHaveBeenCalled();
		expect(scheduled.filter((e) => e.type === "error")).toEqual([]);
		await vi.advanceTimersByTimeAsync(target - Date.now() + 1_000);
		expect(manager.spawn).toHaveBeenCalledTimes(1);
	});

	it("keeps a restored park with no resolvable model waiting for its saved target", async () => {
		const target = savedPark("modelless", 3_600_000);
		const bus = routerBus(() => ({ ok: true }));
		const c = {
			cwd: "/tmp",
			model: undefined,
			modelRegistry: { find: vi.fn(), getAll: () => [], getAvailable: () => [] },
			sessionManager: { getSessionId: () => "sess-1" },
		} as any;
		bus.events.on("subagents:scheduled", (e) => scheduled.push(e as { type: string; error?: string }));
		scheduler.start({ events: bus.events } as any, c, manager, store);
		await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS + 1_000);
		expect(manager.spawn).not.toHaveBeenCalled();
		expect(scheduled.filter((e) => e.type === "error")).toEqual([]);
		await vi.advanceTimersByTimeAsync(target - Date.now() + 1_000);
		expect(manager.spawn).toHaveBeenCalledTimes(1);
	});

	it("re-admits, never errors, a quota park re-enabled after its saved target passed", async () => {
		const bus = start(() => ({ ok: true }));
		savedPark("expired", -60_000, { enabled: false });
		scheduler.updateJob("expired", { enabled: true });
		expect(scheduled.filter((e) => e.type === "error")).toEqual([]);
		await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS - 1);
		expect(bus.requests).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(bus.requests).toEqual([expect.objectContaining({ refresh: true })]);
		expect(manager.spawn).toHaveBeenCalledTimes(1);
		expect(store.get("expired")?.lastStatus).not.toBe("error");
	});

	it("re-admits a re-enabled quota park whose carried wait ran out while it was disabled", async () => {
		const bus = start(() => ({ ok: true }));
		const job = scheduler.addJob(
			{
				name: "lapsed",
				description: "lapsed",
				schedule: new Date(Date.now() + 5 * 60_000).toISOString(),
				subagent_type: "general-purpose",
				prompt: "go",
				quotaParked: true,
			},
			{ kind: "wait", waitMs: 5 * 60_000 },
		);
		await vi.advanceTimersByTimeAsync(60_000);
		scheduler.updateJob(job.id, { enabled: false });
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		scheduler.updateJob(job.id, { enabled: true });
		await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS);
		expect(bus.requests).toEqual([expect.objectContaining({ refresh: true })]);
		expect(manager.spawn).toHaveBeenCalledTimes(1);
		expect(scheduled.filter((e) => e.type === "error")).toEqual([]);
	});

	it("does not let a wall rollback stretch a live park re-enabled after its wait was spent", async () => {
		const bus = start(() => ({ ok: true }));
		const job = scheduler.addJob(
			{
				name: "spent",
				description: "spent",
				schedule: new Date(Date.now() + 5 * 60_000).toISOString(),
				subagent_type: "general-purpose",
				prompt: "go",
				quotaParked: true,
			},
			{ kind: "wait", waitMs: 5 * 60_000 },
		);
		await vi.advanceTimersByTimeAsync(60_000);
		scheduler.updateJob(job.id, { enabled: false });
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		vi.setSystemTime(Date.now() - 6 * 3_600_000);
		scheduler.updateJob(job.id, { enabled: true });
		await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS);
		expect(bus.requests).toEqual([expect.objectContaining({ refresh: true })]);
		expect(manager.spawn).toHaveBeenCalledTimes(1);
	});

	it("keeps a live park's remaining wait across a same-process re-bind, whatever the wall clock does", async () => {
		start(() => ({ ok: true }));
		scheduler.addJob(
			{
				name: "rebound",
				description: "rebound",
				schedule: new Date(Date.now() + 10 * 60_000).toISOString(),
				subagent_type: "general-purpose",
				prompt: "go",
				quotaParked: true,
			},
			{ kind: "wait", waitMs: 10 * 60_000 },
		);
		await vi.advanceTimersByTimeAsync(2 * 60_000);
		scheduler.stop();
		vi.setSystemTime(Date.now() - 6 * 3_600_000);
		const bus = start(() => ({ ok: true }));
		await vi.advanceTimersByTimeAsync(8 * 60_000 - 1);
		expect(manager.spawn).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(bus.requests).toEqual([expect.not.objectContaining({ refresh: true })]);
		expect(manager.spawn).toHaveBeenCalledTimes(1);
	});

	it("re-admits without a wall floor when a live park's wait ran out across a same-process re-bind", async () => {
		start(() => ({ ok: true }));
		scheduler.addJob(
			{
				name: "rebound-spent",
				description: "rebound-spent",
				schedule: new Date(Date.now() + 5 * 60_000).toISOString(),
				subagent_type: "general-purpose",
				prompt: "go",
				quotaParked: true,
			},
			{ kind: "wait", waitMs: 5 * 60_000 },
		);
		await vi.advanceTimersByTimeAsync(60_000);
		scheduler.stop();
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		vi.setSystemTime(Date.now() - 6 * 3_600_000);
		const bus = start(() => ({ ok: true }));
		await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS);
		expect(bus.requests).toEqual([expect.objectContaining({ refresh: true })]);
		expect(manager.spawn).toHaveBeenCalledTimes(1);
	});

	it("leaves a restored park enabled and idle when the scheduler stops inside the refresh window", async () => {
		savedPark("p", 3_600_000);
		start(() => "silent");
		await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS + 1);
		scheduler.stop();
		expect(store.get("p")).toMatchObject({ enabled: true, quotaParked: true });
		expect(store.get("p")?.lastStatus).toBeUndefined();
		expect(store.get("p")?.runOwner).toBeUndefined();
		// The next session arms it again and still waits for the saved target.
		const bus = start(() => ({ ok: true }));
		await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS);
		expect(bus.requests).toEqual([expect.objectContaining({ refresh: true })]);
		expect(manager.spawn).not.toHaveBeenCalled();
	});

	it("keeps an edited restored park armed, and a disabled one disabled, when they change inside the refresh window", async () => {
		savedPark("edit", 3_600_000);
		savedPark("off", 3_600_000);
		start(() => "silent");
		await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS + 1);
		scheduler.updateJob("edit", { description: "renamed" });
		scheduler.updateJob("off", { enabled: false });
		expect(store.get("edit")).toMatchObject({ enabled: true, quotaParked: true });
		expect(store.get("off")?.enabled).toBe(false);
		expect(store.get("off")?.lastStatus).toBeUndefined();
		await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS + ADMIT_REFRESH_TIMEOUT_MS);
		expect(manager.spawn).not.toHaveBeenCalled();
		expect(store.get("edit")?.enabled).toBe(true);
	});

	it("keeps a saved future tier park waiting for its target after restart, revalidating with refresh: true", async () => {
		setModelTiers({ cheap: ["anthropic/claude-sonnet-5-5"] }, undefined);
		try {
			const target = savedPark("tier-parked", 3_600_000, { model: "@cheap" });
			const bus = routerBus(() => ({ ok: true }));
			const pi = { events: bus.events } as any;
			const c = {
				cwd: "/tmp",
				model: MODEL,
				modelRegistry: {
					find: (provider: string, id: string) =>
						provider === MODEL.provider && id === MODEL.id ? { ...MODEL, api: "anthropic-messages" } : undefined,
					getAll: () => [{ ...MODEL, api: "anthropic-messages" }],
					getAvailable: () => [{ ...MODEL, api: "anthropic-messages" }],
				},
				sessionManager: { getSessionId: () => "sess-1" },
			} as any;
			scheduler.start(pi, c, manager, store);
			await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS);
			expect(bus.requests).toEqual([expect.objectContaining({ model: "anthropic/claude-sonnet-5-5", refresh: true })]);
			expect(manager.spawn).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(target - Date.now() + 1_000);
			expect(manager.spawn).toHaveBeenCalledTimes(1);
		} finally {
			setModelTiers(undefined, undefined);
		}
	});

	const stubCtx = () =>
		({
			cwd: "/tmp",
			model: MODEL,
			modelRegistry: { find: vi.fn(), getAll: () => [], getAvailable: () => [] },
			sessionManager: { getSessionId: () => "sess-1" },
		}) as never;

	it("keeps a park enabled across two concurrent schedulers on one shared store (same-target re-park and stop-after-loss)", async () => {
		const target = savedPark("shared-park", 3_600_000);
		const storePath = store.path;
		const otherStore = new ScheduleStore(storePath);
		const otherScheduler = new SubagentScheduler();
		let pendingReply: ((data: { ok: boolean; resetAt?: number; waitMs?: number }) => void) | undefined;
		const busA = routerBus(() => "silent");
		busA.events.on(ADMIT_CHANNEL, (raw) => {
			const req = raw as { requestId: string };
			pendingReply = (data) => busA.events.emit(`${ADMIT_CHANNEL}:reply:${req.requestId}`, { success: true, data });
		});
		const c = stubCtx();
		const busB = routerBus(() => "silent");
		scheduler.start({ events: busA.events } as never, c, manager, store);
		otherScheduler.start({ events: busB.events } as never, c, manager, otherStore);
		try {
			// Scheduler A wins the claim at PARKED_RESUME_DELAY_MS; Scheduler B loses it.
			await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS);
			expect(pendingReply).toBeDefined();
			expect(busB.requests).toEqual([]);
			const afterContention = new ScheduleStore(storePath).get("shared-park");
			expect(afterContention).toMatchObject({ enabled: true, lastStatus: "running", quotaParked: true });

			// Same-target re-park from the winning scheduler keeps the park enabled and re-armed.
			pendingReply?.({
				ok: false,
				resetAt: target - QUOTA_RESTART_GRACE_MS,
				waitMs: target - Date.now() - QUOTA_RESTART_GRACE_MS,
			});
			await vi.advanceTimersByTimeAsync(0);
			const afterRepark = new ScheduleStore(storePath).get("shared-park");
			expect(afterRepark).toMatchObject({ enabled: true, quotaParked: true });
			expect(afterRepark?.lastStatus).toBeUndefined();
			expect(afterRepark?.lastSlot).toBeUndefined();

			// Stop-after-loss: a fresh contention where the winner stops after the loser fails to claim.
			scheduler.stop();
			otherScheduler.stop();
			const s1 = new SubagentScheduler();
			const s2 = new SubagentScheduler();
			const st1 = new ScheduleStore(storePath);
			const st2 = new ScheduleStore(storePath);
			s1.start({ events: routerBus(() => "silent").events } as never, c, manager, st1);
			s2.start({ events: routerBus(() => "silent").events } as never, c, manager, st2);
			await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS);
			s1.stop();
			s2.stop();
			const afterStop = new ScheduleStore(storePath).get("shared-park");
			expect(afterStop).toMatchObject({ enabled: true, quotaParked: true });
			expect(afterStop?.lastStatus).toBeUndefined();
		} finally {
			otherScheduler.stop();
		}
	});

	it("ignores stale revalidation outcomes (spawn, repark, error, abort) after another owner supersedes the claim", async () => {
		const runSuperseded = async (
			id: string,
			offsetMs: number,
			trigger: (reply: (raw: unknown) => void, rejectStop: () => void) => void,
		) => {
			savedPark(id, offsetMs);
			let replyFn: ((raw: unknown) => void) | undefined;
			const bus = routerBus(() => "silent");
			bus.events.on(ADMIT_CHANNEL, (raw) => {
				const req = raw as { requestId: string };
				replyFn = (payload) => bus.events.emit(`${ADMIT_CHANNEL}:reply:${req.requestId}`, payload);
			});
			const errors: unknown[] = [];
			bus.events.on("subagents:scheduled", (e) => {
				if ((e as { type?: string }).type === "error") errors.push(e);
			});
			scheduler.start({ events: bus.events } as never, stubCtx(), manager, store);
			await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS);
			expect(replyFn).toBeDefined();
			const foreignOwner = { pid: process.ppid, leaseUntil: Date.now() + 600_000, claimId: `foreign-${id}` };
			const ext = new ScheduleStore(store.path);
			ext.update(id, { runOwner: foreignOwner, lastStatus: "running" });
			trigger(replyFn!, () => scheduler.stop());
			await vi.advanceTimersByTimeAsync(0);
			const fresh = new ScheduleStore(store.path).get(id);
			expect(fresh).toMatchObject({ enabled: true, lastStatus: "running", runOwner: foreignOwner });
			expect(errors).toEqual([]);
			scheduler.stop();
		};

		// 1. Stale admit (would spawn)
		await runSuperseded("sup-spawn", -1_000, (reply) => reply({ success: true, data: { ok: true } }));
		expect(manager.spawn).not.toHaveBeenCalled();

		// 2. Stale refusal with valid reset (would re-park)
		await runSuperseded("sup-repark", 3_600_000, (reply) =>
			reply({ success: true, data: { ok: false, resetAt: Date.now() + 120_000, waitMs: 120_000 } }),
		);
		expect(manager.spawn).not.toHaveBeenCalled();

		// 3. Stale refusal with wait: false (would error)
		await runSuperseded("sup-error", 3_600_000, (reply) =>
			reply({ success: true, data: { ok: false, wait: false, resetAt: Date.now() + 120_000 } }),
		);
		expect(manager.spawn).not.toHaveBeenCalled();

		// 4. Stale abort rollback must not clear newer owner's claim
		await runSuperseded("sup-abort", 3_600_000, (_reply, stop) => stop());
		expect(manager.spawn).not.toHaveBeenCalled();
	});

	it("does not re-enable, spawn, or leave running a park disabled by another process mid-refresh", async () => {
		const runDisabledExternally = async (id: string, offsetMs: number, replyPayload: unknown) => {
			savedPark(id, offsetMs);
			let replyFn: ((raw: unknown) => void) | undefined;
			const bus = routerBus(() => "silent");
			bus.events.on(ADMIT_CHANNEL, (raw) => {
				const req = raw as { requestId: string };
				replyFn = (payload) => bus.events.emit(`${ADMIT_CHANNEL}:reply:${req.requestId}`, payload);
			});
			scheduler.start({ events: bus.events } as never, stubCtx(), manager, store);
			await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS);
			expect(replyFn).toBeDefined();
			const ext = new ScheduleStore(store.path);
			ext.update(id, { enabled: false });
			replyFn!(replyPayload);
			await vi.advanceTimersByTimeAsync(0);
			const fresh = new ScheduleStore(store.path).get(id);
			expect(fresh?.enabled).toBe(false);
			expect(fresh?.lastStatus).toBeUndefined();
			expect(fresh?.runOwner).toBeUndefined();
			expect(fresh?.lastSlot).toBeUndefined();
			scheduler.stop();
		};

		// Refusal would otherwise re-park with enabled: true
		await runDisabledExternally("ext-dis-repark", 3_600_000, {
			success: true,
			data: { ok: false, resetAt: Date.now() + 120_000, waitMs: 120_000 },
		});
		// Admit past target would otherwise spawn
		await runDisabledExternally("ext-dis-spawn", -1_000, { success: true, data: { ok: true } });
		// Unparkable refusal would otherwise mark error
		await runDisabledExternally("ext-dis-error", 3_600_000, {
			success: true,
			data: { ok: false, wait: false, resetAt: Date.now() + 120_000 },
		});
		expect(manager.spawn).not.toHaveBeenCalled();
	});

	it("arms an owner-edited quota park for its new target instead of a 10s revalidation", async () => {
		const bus = start(() => ({ ok: false, wait: false, resetAt: Date.now() + 60_000 }));
		const job = scheduler.addJob(
			{
				name: "owner-rescheduled",
				description: "owner-rescheduled",
				schedule: new Date(Date.now() + 10 * 60_000).toISOString(),
				subagent_type: "general-purpose",
				prompt: "go",
				quotaParked: true,
			},
			{ kind: "wait", waitMs: 10 * 60_000 },
		);
		const newTarget = new Date(Date.now() + 2 * 60_000).toISOString();
		scheduler.updateJob(job.id, { schedule: newTarget });
		await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS + 1_000);
		expect(bus.requests).toEqual([]);
		expect(store.get(job.id)).toMatchObject({ enabled: true, schedule: newTarget });
	});

	it("revalidates a saved-disabled park re-enabled after restart across wall-clock rollback and router warm-up", async () => {
		// 1. Wall-clock rollback before re-enable: re-parks from router's relative waitMs, not rolled-back wall clock.
		savedPark("disabled-rollback", 60_000, { enabled: false });
		const rollbackBus = start(() => ({
			ok: false,
			resetAt: Date.now() + 5 * 60_000,
			waitMs: 5 * 60_000,
		}));
		vi.setSystemTime(Date.now() - 6 * 3_600_000);
		scheduler.updateJob("disabled-rollback", { enabled: true });
		await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS - 1);
		expect(rollbackBus.requests).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(rollbackBus.requests).toEqual([expect.objectContaining({ refresh: true })]);
		expect(manager.spawn).not.toHaveBeenCalled();
		expect(store.get("disabled-rollback")).toMatchObject({ enabled: true, quotaParked: true });

		// 2. Target inside router warm-up (< PARKED_RESUME_DELAY_MS): waits for warm-up and asks with refresh: true.
		scheduler.stop();
		savedPark("disabled-warmup", 2_000, { enabled: false });
		const warmupBus = start(() => ({
			ok: false,
			resetAt: Date.now() + 10 * 60_000,
			waitMs: 10 * 60_000,
		}));
		scheduler.updateJob("disabled-warmup", { enabled: true });
		await vi.advanceTimersByTimeAsync(2_000);
		expect(warmupBus.requests).toEqual([]);
		expect(manager.spawn).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS - 2_000);
		expect(warmupBus.requests).toEqual([expect.objectContaining({ refresh: true })]);
		expect(manager.spawn).not.toHaveBeenCalled();
		expect(store.get("disabled-warmup")).toMatchObject({ enabled: true, quotaParked: true });

		// 3. Re-enabled saved-disabled park with future target respects saved floor when router admits.
		scheduler.stop();
		savedPark("disabled-floor", 60_000, { enabled: false });
		const floorBus = start(() => ({ ok: true }));
		scheduler.updateJob("disabled-floor", { enabled: true });
		await vi.advanceTimersByTimeAsync(PARKED_RESUME_DELAY_MS);
		expect(floorBus.requests).toEqual([expect.objectContaining({ refresh: true })]);
		expect(manager.spawn).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(60_000 - PARKED_RESUME_DELAY_MS);
		expect(manager.spawn).toHaveBeenCalledTimes(1);
	});

	it("preserves runOwner when an overlapping repeating fire fails admission with wait: false", async () => {
		setModelTiers({ cheap: ["anthropic/claude-sonnet-5-5"] }, undefined);
		try {
			let count = 0;
			const bus = routerBus(() =>
				++count === 1 ? { ok: true } : { ok: false, wait: false, resetAt: Date.now() + 60_000 },
			);
			const pi = { events: bus.events } as never;
			const c = {
				cwd: "/tmp",
				model: MODEL,
				modelRegistry: {
					find: (provider: string, id: string) =>
						provider === MODEL.provider && id === MODEL.id ? { ...MODEL, api: "anthropic-messages" } : undefined,
					getAll: () => [{ ...MODEL, api: "anthropic-messages" }],
					getAvailable: () => [{ ...MODEL, api: "anthropic-messages" }],
				},
				sessionManager: { getSessionId: () => "sess-1" },
			} as never;
			const neverSettles = new Promise<string>(() => {});
			const overlappingManager = {
				spawn: vi.fn().mockReturnValue("agent-1"),
				awaitStartup: vi.fn().mockResolvedValue(undefined),
				getRecord: vi.fn().mockReturnValue({ status: "running", promise: neverSettles }),
			} as never;
			scheduler.start(pi, c, overlappingManager, store);
			const job = scheduler.addJob({
				name: "overlap-tier",
				description: "overlap-tier",
				schedule: "1m",
				subagent_type: "general-purpose",
				prompt: "go",
				model: "@cheap",
			});
			await vi.advanceTimersByTimeAsync(60_000);
			expect((overlappingManager as { spawn: ReturnType<typeof vi.fn> }).spawn).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(60_000);
			expect((overlappingManager as { spawn: ReturnType<typeof vi.fn> }).spawn).toHaveBeenCalledTimes(1);
			expect(store.get(job.id)?.lastStatus).toBe("error");
			expect(store.get(job.id)?.runOwner?.pid).toBe(process.pid);
		} finally {
			setModelTiers(undefined, undefined);
		}
	});
});
