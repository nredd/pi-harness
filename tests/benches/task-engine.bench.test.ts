import { describe, expect, it } from "vitest";
import { type PersistedSchedule, TaskEngine } from "../../packages/session-kit/src/tasks/engine.ts";
import { recordBench } from "./bench-record.ts";

describe("task-engine durable schedule benchmarks", () => {
	it("persists and recovers 50 schedules across reload with zero lost or duplicate wakes", () => {
		const start = performance.now();
		let now = 1_700_000_000_000;
		const scheduledTimers = new Map<number, { fn: () => void; at: number }>();
		let nextTimerId = 1;
		const clock = {
			now: () => now,
			setTimeout: (fn: () => void, ms: number) => {
				const id = nextTimerId++;
				scheduledTimers.set(id, { fn, at: now + ms });
				return {
					cancel() {
						scheduledTimers.delete(id);
					},
				};
			},
		};

		let persisted: PersistedSchedule[] = [];
		const wakes: string[] = [];

		const engine1 = new TaskEngine({
			sessionId: "bench-session",
			clock: clock as never,
			onWakeup: (item) => {
				wakes.push(item.senderId);
			},
			onPublish: () => {},
			onPersistSchedules: (state) => {
				persisted = state.schedules.map((s) => ({ ...s }));
			},
		});

		for (let i = 0; i < 50; i++) {
			engine1.createSchedule({
				durationSeconds: 60 + i * 10,
				prompt: `Check task ${i}`,
			});
		}

		expect(persisted).toHaveLength(50);
		engine1.dispose();
		scheduledTimers.clear();

		// Simulate reload 10 minutes later: all 50 one-shot schedules are now overdue.
		now += 10 * 60_000;
		const engine2 = new TaskEngine({
			sessionId: "bench-session",
			clock: clock as never,
			onWakeup: (item) => {
				wakes.push(item.senderId);
			},
			onPublish: () => {},
			onPersistSchedules: (state) => {
				persisted = state.schedules.map((s) => ({ ...s }));
			},
		});

		engine2.restoreSchedules(persisted);
		const uniqueWakes = new Set(wakes);
		expect(wakes).toHaveLength(50);
		expect(uniqueWakes.size).toBe(50);
		expect(persisted).toHaveLength(0);
		engine2.dispose();

		recordBench({
			suite: "session-kit",
			case: "durable-schedule-recovery",
			metrics: {
				scheduledTasks: 50,
				recoveredWakes: wakes.length,
				duplicateFires: wakes.length - uniqueWakes.size,
				remainingActive: persisted.length,
			},
			elapsedMs: performance.now() - start,
		});
	});
});
