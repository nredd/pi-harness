/** Coverage for the usage-limit scheduler's defensive paths: unparsable hints, stale timers, throwing managers and disposal races. */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "vitest";
import type { PersistedRunState } from "../src/run-persistence.js";
import {
	parseResetHintMs,
	type SchedulableWorkflowManager,
	UsageLimitScheduler,
} from "../src/usage-limit-scheduler.js";

function run(runId: string, extra: Partial<PersistedRunState> = {}): PersistedRunState {
	return {
		runId,
		workflowName: "wf",
		script: "s",
		status: "paused",
		pauseReason: "usage_limit",
		phases: [],
		agents: [],
		logs: [],
		startedAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		...extra,
	} as PersistedRunState;
}

class Manager extends EventEmitter implements SchedulableWorkflowManager {
	runs: PersistedRunState[] = [];
	preview: PersistedRunState | undefined;
	resumeImpl: (runId: string) => Promise<boolean> = async () => false;
	listThrows = false;
	loadThrows = false;
	recordThrows = false;
	recorded: [string, number][] = [];
	/** Keep listeners after dispose, to model an event racing teardown. */
	stickyListeners = false;

	override off(event: string, listener: Parameters<EventEmitter["off"]>[1]): this {
		if (!this.stickyListeners) super.off(event, listener);
		return this;
	}
	listAllRuns(): PersistedRunState[] {
		if (this.listThrows) throw new Error("list failed");
		return this.runs;
	}
	resume(runId: string): Promise<boolean> {
		return this.resumeImpl(runId);
	}
	getPersistence(): never {
		if (this.loadThrows) throw new Error("load failed");
		return { loadPreview: () => this.preview ?? null } as never;
	}
	recordAutoResumeAttempts(runId: string, attempts: number): void {
		if (this.recordThrows) throw new Error("record failed");
		this.recorded.push([runId, attempts]);
	}
}

function harness(options: { clear?: (handle: unknown) => void; manager?: Manager } = {}) {
	const manager = options.manager ?? new Manager();
	const timers: Array<{ fn: () => void; ms: number }> = [];
	const diagnostics: string[] = [];
	const build = () =>
		new UsageLimitScheduler(manager, {
			now: () => Date.parse("2026-01-01T00:10:00.000Z"),
			setTimer: (fn, ms) => timers.push({ fn, ms }),
			clearTimer: options.clear ?? (() => {}),
			jitterRatio: 0,
			onDiagnostic: (message) => diagnostics.push(message),
		});
	return { manager, timers, diagnostics, build };
}

const flush = async () => {
	for (let i = 0; i < 6; i++) await Promise.resolve();
};

describe("parseResetHintMs", () => {
	it("skips quantities too large to be finite", () => {
		const huge = `1${"0".repeat(400)}`;
		assert.equal(parseResetHintMs(`in ${huge}h`), undefined);
		assert.equal(parseResetHintMs(`in ${huge}h 5m`), 300_000);
		assert.equal(parseResetHintMs("in 3s"), 3000);
	});
});

describe("arming", () => {
	it("falls back to the persisted reset hint and ignores resume and terminal events without a run id", () => {
		const { manager, timers, build } = harness();
		manager.preview = run("r1", { resetHint: "Resets in 2h" });
		build();
		manager.emit("paused", { runId: "r1", reason: "usage_limit" });
		assert.equal(timers[0].ms, 2 * 3_600_000);
		manager.emit("complete", {});
		manager.emit("resumed", {});
		assert.deepEqual(manager.recorded.at(-1), ["r1", 1]);
	});

	it("reports a persistence read that throws and still arms", () => {
		const { manager, timers, diagnostics, build } = harness();
		manager.loadThrows = true;
		build();
		manager.emit("paused", { runId: "r2", reason: "usage_limit" });
		assert.equal(timers.length, 1);
		assert.ok(diagnostics.some((message) => message.includes("persistence load failed")));
	});

	it("reports a counter write that throws", () => {
		const { manager, diagnostics, build } = harness();
		manager.recordThrows = true;
		build();
		manager.emit("paused", { runId: "r3", reason: "usage_limit" });
		assert.ok(diagnostics.some((message) => message.includes("failed to persist autoResumeAttempts")));
	});

	it("survives a handler that throws", () => {
		const { manager, diagnostics, build } = harness({
			clear: () => {
				throw new Error("clear failed");
			},
		});
		build();
		manager.emit("paused", { runId: "r4", reason: "usage_limit" });
		manager.emit("complete", { runId: "r4" });
		assert.ok(diagnostics.some((message) => message.includes("handler error")));
	});
});

describe("cold start", () => {
	it("skips a run listed twice and tolerates an unparsable update time", () => {
		const { manager, timers, build } = harness();
		manager.runs = [run("c1", { updatedAt: "not a date" }), run("c1")];
		build();
		assert.equal(timers.length, 1);
	});
});

describe("timer firing", () => {
	it("ignores a timer that fires after disposal or after its run was cleaned up", async () => {
		const { manager, timers, build } = harness();
		let resumes = 0;
		manager.resumeImpl = async () => {
			resumes++;
			return true;
		};
		const scheduler = build();
		manager.emit("paused", { runId: "t1", reason: "usage_limit" });
		manager.emit("paused", { runId: "t2", reason: "usage_limit" });
		manager.emit("complete", { runId: "t2" });
		scheduler.dispose();
		scheduler.dispose();
		for (const timer of timers) timer.fn();
		await flush();
		assert.equal(resumes, 0);
	});

	it("keeps polling after resume throws, using the entry when the run was cleaned up mid-resume", async () => {
		const { manager, timers, diagnostics, build } = harness();
		build();
		manager.runs = [run("t3")];
		manager.emit("paused", { runId: "t3", reason: "usage_limit" });
		manager.resumeImpl = async () => {
			throw new Error("resume exploded");
		};
		timers[0].fn();
		await flush();
		assert.ok(diagnostics.some((message) => message.includes("resume() threw")));
		assert.equal(timers.length, 2);

		manager.resumeImpl = async () => {
			manager.emit("complete", { runId: "t3" });
			return false;
		};
		timers[1].fn();
		await flush();
		assert.equal(timers.length, 3);
	});

	it("ignores a timer left over from a run that gave up", async () => {
		const { manager, timers, build } = harness();
		let resumes = 0;
		manager.resumeImpl = async () => {
			resumes++;
			return true;
		};
		build();
		for (let i = 0; i < 6; i++) manager.emit("paused", { runId: "g1", reason: "usage_limit" });
		timers[0].fn();
		await flush();
		assert.equal(resumes, 0);
	});

	it("stops quietly when disposed while a resume is pending", async () => {
		const { manager, timers, build } = harness();
		const scheduler = build();
		manager.runs = [run("t4")];
		manager.emit("paused", { runId: "t4", reason: "usage_limit" });
		manager.resumeImpl = async () => {
			scheduler.dispose();
			return false;
		};
		timers[0].fn();
		await flush();
		assert.equal(timers.length, 1);
	});

	it("reports a status lookup that throws and treats the run as gone", async () => {
		const { manager, timers, diagnostics, build } = harness();
		build();
		manager.runs = [run("t5")];
		manager.emit("paused", { runId: "t5", reason: "usage_limit" });
		manager.listThrows = true;
		timers[0].fn();
		await flush();
		assert.ok(diagnostics.some((message) => message.includes("listAllRuns() failed")));
		assert.equal(timers.length, 1);
	});

	it("reports an async failure inside the timer callback", async () => {
		const { manager, timers, diagnostics } = harness();
		manager.runs = [run("t6")];
		let calls = 0;
		const scheduler = new UsageLimitScheduler(manager, {
			now: () => Date.parse("2026-01-01T00:10:00.000Z"),
			setTimer: (fn, ms) => {
				calls++;
				if (calls > 1) throw new Error("timer refused");
				timers.push({ fn, ms });
				return calls;
			},
			clearTimer: () => {},
			jitterRatio: 0,
			onDiagnostic: (message) => diagnostics.push(message),
		});
		manager.emit("paused", { runId: "t6", reason: "usage_limit" });
		timers[0].fn();
		await flush();
		assert.ok(diagnostics.some((message) => message.includes("async handler error")));
		scheduler.dispose();
	});
});
