/** Coverage for extension reload edges: stale timers, cwd-filtered takes and managers without listLiveRuns. */

import assert from "node:assert/strict";
import { afterEach, describe, it, vi } from "vitest";
import {
	discardWorkflowRuntime,
	handoffWorkflowRuntime,
	pauseStrandedWorkflowRuntime,
	takeWorkflowRuntime,
	WORKFLOW_EXTENSION_VERSION,
	type WorkflowReloadRuntime,
} from "../src/extension-reload.js";

const SLOT_KEY = Symbol.for("@quintinshaw/pi-dynamic-workflows:reload-handoff-slot");

function runtimeWith(manager: Record<string, unknown>, cwd = "/project/a"): WorkflowReloadRuntime {
	return {
		cwd,
		extensionVersion: WORKFLOW_EXTENSION_VERSION,
		manager: manager as unknown as WorkflowReloadRuntime["manager"],
		effort: { level: "high" },
	};
}

afterEach(() => {
	discardWorkflowRuntime();
	vi.useRealTimers();
});

describe("handoff timer", () => {
	it("does nothing when the slot no longer holds the staged runtime", () => {
		vi.useFakeTimers();
		const pause = vi.fn(() => true);
		handoffWorkflowRuntime(runtimeWith({ listLiveRuns: () => [{ runId: "r", status: "running" }], pause }), 10);
		const root = globalThis as unknown as Record<symbol, unknown>;
		const original = root[SLOT_KEY];
		root[SLOT_KEY] = null;
		vi.advanceTimersByTime(20);
		assert.equal(pause.mock.calls.length, 0);
		root[SLOT_KEY] = original;
	});
});

describe("takeWorkflowRuntime", () => {
	it("refuses a cwd that matches neither the staged project nor the launch directory", () => {
		const staged = runtimeWith({ getCwd: () => "/project/a" });
		handoffWorkflowRuntime(staged);
		assert.equal(takeWorkflowRuntime("/somewhere/else"), undefined);
		assert.equal(takeWorkflowRuntime("/project/a"), staged);
	});
});

describe("pauseStrandedWorkflowRuntime", () => {
	it("falls back to listRuns and getRun and skips runs that are gone", () => {
		const pause = vi.fn(() => true);
		const live = new Map([["a", { runId: "a", status: "running" }]]);
		const manager = {
			listRuns: () => [{ runId: "a" }, { runId: "gone" }],
			getRun: (id: string) => live.get(id),
			pause,
		};
		assert.equal(pauseStrandedWorkflowRuntime(runtimeWith(manager)), 1);
		assert.deepEqual(pause.mock.calls, [["a"]]);
	});

	it("pauses nothing when listing throws", () => {
		const manager = {
			listLiveRuns: () => {
				throw new Error("half constructed");
			},
		};
		assert.equal(pauseStrandedWorkflowRuntime(runtimeWith(manager)), 0);
	});

	it("pauses nothing when the manager exposes no listing", () => {
		assert.equal(pauseStrandedWorkflowRuntime(runtimeWith({})), 0);
	});
});
