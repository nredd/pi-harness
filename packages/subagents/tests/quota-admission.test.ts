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
import subagentsExtension from "../src/index.ts";
import { setModelTiers } from "../src/model-tiers.ts";
import {
	ADMIT_CHANNEL,
	ADMIT_REFRESH_TIMEOUT_MS,
	admissionOutcome,
	checkAdmission,
	PARKED_RESUME_DELAY_MS,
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
		await expect(checkAdmission(events, "fixture/model", undefined, clock, controller.signal)).rejects.toMatchObject({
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
			expect(await checkAdmission(events, "anthropic/x", 20), String(answer)).toBeUndefined();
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
		const pending = checkAdmission(silent.events, "anthropic/x", undefined, clock, undefined, true);
		expect(silent.requests).toEqual([expect.objectContaining({ model: "anthropic/x", refresh: true })]);
		expect(clock.timeoutDelays).toEqual([ADMIT_REFRESH_TIMEOUT_MS]);
		clock.advance(ADMIT_REFRESH_TIMEOUT_MS);
		expect(await pending).toBeUndefined();
	});
});

describe("admissionOutcome", () => {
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

	function start(verdict: (model: string) => Verdict) {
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
		scheduler.addJob({
			name: "long-park",
			description: "long-park",
			schedule: new Date(base + overMax).toISOString(),
			subagent_type: "general-purpose",
			prompt: "go",
			quotaParked: true,
			quotaWaitMs: overMax,
		});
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
		const job = scheduler.addJob({
			name: "same-schedule",
			description: "same-schedule",
			schedule: new Date(target).toISOString(),
			subagent_type: "general-purpose",
			prompt: "go",
			quotaParked: true,
			quotaWaitMs: 1_000,
		});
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

	it("forwards refresh: true through tier admission when revalidating a persisted tier quota park", async () => {
		setModelTiers({ cheap: ["anthropic/claude-sonnet-5-5"] }, undefined);
		try {
			const base = Date.now();
			store.add({
				id: "tier-parked",
				name: "tier-parked",
				description: "tier-parked",
				scheduleType: "once",
				schedule: new Date(base + 3_600_000).toISOString(),
				subagent_type: "general-purpose",
				prompt: "go",
				model: "@cheap",
				enabled: true,
				createdAt: new Date(base - 60_000).toISOString(),
				runCount: 0,
				quotaParked: true,
			} as any);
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
			expect(manager.spawn).toHaveBeenCalledTimes(1);
		} finally {
			setModelTiers(undefined, undefined);
		}
	});
});
