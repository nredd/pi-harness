import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { toolCalls } from "@nredd/pi-test-lib/faux";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentManager } from "../../src/agent-manager.ts";
import type { Clock, TimerHandle } from "../../src/clock.ts";
import { type OutboxMessage, tryForwardWakeup } from "../../src/completion-outbox.ts";
import {
	type ExternalTaskControls,
	type ExternalTaskSnapshot,
	isLiveExternalTaskStatus,
	isStepsSnapshot,
	isTasksChangedPayload,
	isUiOpenPayload,
	STEPS_CHANGED_EVENT,
	STEPS_QUERY_EVENT,
	type StepItem,
	type StepsQueryPayload,
	type StepsSnapshot,
	SUBAGENT_COMPLETED_EVENT,
	TASKS_CHANGED_EVENT,
	TASKS_QUERY_EVENT,
	type TasksQueryPayload,
	UI_OPEN_EVENT,
	WAKEUP_ENQUEUE_EVENT,
	type WakeupEnqueuePayload,
} from "../../src/events.ts";
import { createSubagentsExtension } from "../../src/index.ts";
import type { AgentRecord } from "../../src/types.ts";
import {
	FLEET_COLLAPSE_KEY,
	FleetList,
	type FleetScheduledAgent,
	type FleetUICtx,
	renderFleetSummary,
	STOP_ALL_KEY,
} from "../../src/ui/fleet-list.ts";
import { FLEET_STATE_ENTRY } from "../../src/ui/fleet-state.ts";
import { bootPi } from "../fixtures/boot-extension.ts";
import { perfHost } from "../fixtures/perf-fixtures.ts";
import { answer, ScenarioSession, spawn } from "../fixtures/scenario-session.ts";

const theme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
};

class ManualClock implements Clock {
	t = 10_000;
	intervals: Array<{ fn: () => void; ms: number; cancelled: boolean; unrefed: boolean }> = [];
	now(): number {
		return this.t;
	}
	setTimeout(_fn: () => void, _ms: number): TimerHandle {
		return { cancel() {} };
	}
	setInterval(fn: () => void, ms: number): TimerHandle {
		const entry = { fn, ms, cancelled: false, unrefed: false };
		this.intervals.push(entry);
		return {
			cancel() {
				entry.cancelled = true;
			},
			unref() {
				entry.unrefed = true;
			},
		};
	}
}

function makeAgent(id: string, status: AgentRecord["status"] = "running"): AgentRecord {
	return {
		id,
		type: "worker",
		description: `Agent ${id}`,
		status,
		startedAt: 1_000,
		toolUses: 0,
		compactionCount: 0,
		depth: 1,
		lifetimeUsage: { input: 0, output: 0, cacheWrite: 0, cost: 0 },
		session: {} as AgentRecord["session"],
	};
}

function makeTask(id: string, overrides: Partial<ExternalTaskSnapshot> = {}): ExternalTaskSnapshot {
	return {
		id,
		kind: "command",
		title: `task ${id}`,
		status: "running",
		startedAt: 1_000,
		summary: "running",
		...overrides,
	};
}

function createFleetHarness(agents: AgentRecord[] = []) {
	const clock = new ManualClock();
	const manager = {
		listAgents: () => agents,
		abort: vi.fn(() => true),
		steer: vi.fn(),
	} as unknown as AgentManager;
	const fleet = new FleetList(
		perfHost,
		manager,
		new Map(),
		() => false,
		undefined,
		undefined,
		() => false,
		() => [],
		clock,
	);

	let widgetFactory:
		| ((tui: unknown, th: typeof theme) => { render(w: number): string[]; invalidate(): void; dispose?(): void })
		| undefined;
	let inputHandler: ((data: string) => { consume?: boolean; data?: string } | undefined) | undefined;
	const customCalls: Array<{
		factory: (
			tui: unknown,
			th: typeof theme,
			kb: unknown,
			done: (r: undefined) => void,
		) => {
			render(w: number): string[];
			invalidate(): void;
			dispose?(): void;
		};
		resolve: () => void;
		reject: () => void;
	}> = [];
	const notify = vi.fn();
	// The prompt editor holds the keyboard, as it does at an idle host prompt.
	const tui = {
		requestRender: vi.fn(),
		terminal: { rows: 24 },
		mode: "regular",
		getFocusedComponent: () => ({ getText: () => "", setText: () => {} }),
	};
	const ui: FleetUICtx = {
		// Like the host, build the widget as it is mounted.
		setWidget(_key, content) {
			widgetFactory = typeof content === "function" ? content : undefined;
			widgetFactory?.(tui, theme);
		},
		onTerminalInput(handler) {
			inputHandler = handler;
			return () => {
				inputHandler = undefined;
			};
		},
		getEditorText: () => "",
		notify,
		custom(factory, options) {
			if (typeof options?.overlayOptions === "function") options.overlayOptions();
			return new Promise((resolve, reject) => {
				customCalls.push({
					factory: factory as (typeof customCalls)[number]["factory"],
					resolve: () => resolve(undefined as never),
					reject: () => reject(new Error("closed")),
				});
			});
		},
	};
	fleet.setUICtx(ui);
	const render = (width = 120) => {
		if (!widgetFactory) return undefined;
		return widgetFactory(tui, theme).render(width);
	};
	return { fleet, clock, ui, notify, customCalls, render, sendKey: (data: string) => inputHandler?.(data) };
}

describe("event contract boundary guards", () => {
	it("validates StepsSnapshot and TasksChangedPayload shapes", () => {
		expect(isStepsSnapshot(undefined)).toBe(false);
		expect(isStepsSnapshot("nope")).toBe(false);
		expect(isStepsSnapshot({ version: 2, sessionId: "s", steps: [] })).toBe(false);
		expect(isStepsSnapshot({ version: 1, sessionId: 1, steps: [] })).toBe(false);
		expect(isStepsSnapshot({ version: 1, sessionId: "s", steps: "bad" })).toBe(false);
		expect(isStepsSnapshot({ version: 1, sessionId: "s", steps: [], updatedAt: 1 })).toBe(true);

		expect(isTasksChangedPayload(null)).toBe(false);
		expect(isTasksChangedPayload({ version: 2, sessionId: "s", tasks: [], getControls: () => undefined })).toBe(false);
		expect(isTasksChangedPayload({ version: 1, sessionId: "s", tasks: [], getControls: "no" })).toBe(false);
		expect(isTasksChangedPayload({ version: 1, sessionId: "s", tasks: [], getControls: () => undefined })).toBe(true);

		expect(isLiveExternalTaskStatus("running")).toBe(true);
		expect(isLiveExternalTaskStatus("matched")).toBe(true);
		expect(isLiveExternalTaskStatus("completed")).toBe(false);
		expect(isLiveExternalTaskStatus("failed")).toBe(false);
		expect(isLiveExternalTaskStatus("stopped")).toBe(false);

		expect(isUiOpenPayload(null)).toBe(false);
		expect(isUiOpenPayload("bad")).toBe(false);
		expect(isUiOpenPayload({ version: 2, target: "steps" })).toBe(false);
		expect(isUiOpenPayload({ version: 1, target: "other" })).toBe(false);
		expect(isUiOpenPayload({ version: 1, target: "steps", sessionId: 123 })).toBe(false);
		expect(isUiOpenPayload({ version: 1, target: "task", taskId: 42 })).toBe(false);
		expect(isUiOpenPayload({ version: 1, target: "tasks", handled: "no" })).toBe(false);
		expect(isUiOpenPayload({ version: 1, target: "steps" })).toBe(true);
		expect(isUiOpenPayload({ version: 1, target: "task", taskId: "t1", sessionId: "s1", handled: () => {} })).toBe(
			true,
		);
		expect(isUiOpenPayload({ version: 1, target: "tasks" })).toBe(true);
	});
});

describe("settled checklist", () => {
	const complete: StepsSnapshot = {
		version: 1,
		sessionId: "s1",
		updatedAt: 1,
		steps: [{ title: "Test", status: "done" }],
	};

	it("folds into status only while collapsed and the checklist is the sole item", () => {
		const h = createFleetHarness();
		const setStatus = vi.fn();
		h.fleet.setSteps(complete);
		h.fleet.update();
		expect(h.render()?.[0]).toContain("[1/1] steps");
		Object.assign(h.ui, { setStatus });
		h.fleet.update();
		h.fleet.update();
		expect(setStatus).toHaveBeenCalledTimes(1);
		expect(setStatus).toHaveBeenLastCalledWith("fleet", `✓ 1/1 ${FLEET_COLLAPSE_KEY}`);
		expect(h.render()).toEqual([]);
		h.fleet.toggleCollapse();
		expect(setStatus).toHaveBeenLastCalledWith("fleet", undefined);
		expect(h.render()?.join("\n")).toContain("steps");
		h.fleet.toggleCollapse();
		expect(h.render()).toEqual([]);
		expect(h.sendKey("\x1b[B")?.consume).toBe(true);
		expect(h.render()?.join("\n")).toContain("steps");
		h.sendKey("\x1b");
		expect(h.render()).toEqual([]);
		h.fleet.setParkedSource(() => 1);
		h.fleet.update();
		expect(setStatus).toHaveBeenLastCalledWith("fleet", undefined);
		expect(h.render()?.[0]).toContain("parked");
		h.fleet.setParkedSource(() => 0);
		h.fleet.setSteps({ ...complete, steps: Array.from({ length: 12 }, () => ({ title: "Task", status: "done" })) });
		h.fleet.update();
		expect(setStatus).toHaveBeenLastCalledWith("fleet", "✓ 12/12 ctrl+shift+a");
		expect(h.render()).toEqual([]);
		h.fleet.setSteps(undefined);
		h.fleet.update();
		expect(setStatus).toHaveBeenLastCalledWith("fleet", undefined);
		expect(h.render()).toBeUndefined();
	});

	it("keeps an unacknowledged failure and a live task on the bar", () => {
		const h = createFleetHarness();
		const setStatus = vi.fn();
		Object.assign(h.ui, { setStatus });
		h.fleet.setSteps(complete);
		h.fleet.ingestFailure({
			id: "a",
			type: "worker",
			description: "Test",
			status: "error",
			completedAt: h.clock.now(),
		});
		h.fleet.update();
		expect(h.render()?.[0]).toContain("1 failed");
		h.fleet.acknowledgeFailure("a");
		h.fleet.setExternalTasks({ version: 1, sessionId: "s1", tasks: [makeTask("test")], getControls: () => undefined });
		h.fleet.update();
		expect(h.render()?.[0]).toContain("1 cmd");
		expect(setStatus).not.toHaveBeenCalled();
		h.fleet.setExternalTasks(undefined);
		h.fleet.update();
		expect(h.render()).toEqual([]);
		h.fleet.restoreSession(
			[
				{
					type: "custom",
					customType: FLEET_STATE_ENTRY,
					data: { version: 1, collapsed: true, alerts: [], overflow: { error: 2, aborted: 0, failed: 0, killed: 0 } },
				},
			],
			vi.fn(),
		);
		h.fleet.update();
		expect(setStatus).toHaveBeenLastCalledWith("fleet", undefined);
		expect(h.render()?.[0]).toContain("2 failed");
	});

	it("clears the previous status on a UI change, disable and teardown", () => {
		const h = createFleetHarness();
		const before = vi.fn();
		Object.assign(h.ui, { setStatus: before });
		h.fleet.setSteps(complete);
		h.fleet.update();
		const after = vi.fn();
		h.fleet.setUICtx({ ...h.ui, setStatus: after });
		expect(before).toHaveBeenLastCalledWith("fleet", undefined);
		h.fleet.update();
		expect(after).toHaveBeenLastCalledWith("fleet", expect.stringContaining("1/1"));
		h.fleet.setEnabled(false);
		expect(after).toHaveBeenLastCalledWith("fleet", undefined);
		h.fleet.setEnabled(true);
		expect(h.render()).toEqual([]);
		h.fleet.dispose();
		expect(after).toHaveBeenLastCalledWith("fleet", undefined);
	});

	it("leaves failed and skipped counts on the bar and keeps the active title", () => {
		const h = createFleetHarness();
		const setStatus = vi.fn();
		Object.assign(h.ui, { setStatus });
		const steps: StepItem[] = [
			...complete.steps,
			{ title: "Release", status: "done" },
			{ title: "Build", status: "failed" },
			{ title: "Deploy", status: "skipped" },
		];
		h.fleet.setSteps({ ...complete, steps });
		h.fleet.update();
		expect(h.render()?.[0]).toContain("[1 failed] [2/4] steps · 1 skipped");
		expect(h.render(20)?.[0]).toBe("[1 failed] [2/4] ⊘1");
		expect(h.render(26)?.[0]).toBe("[1 failed] [2/4] ⊘1");
		expect(h.render(18)?.[0]).toBe("[1 failed] [2/4]");
		h.fleet.setSteps({ ...complete, steps: [...steps, { title: "Retry", status: "in_progress" }] });
		h.fleet.update();
		expect(h.render()?.[0]).toContain("[1 failed] [2/5] Retry · 1 skipped");
		h.fleet.setSteps({ ...complete, steps: [{ title: "Later", status: "skipped" }] });
		h.fleet.update();
		expect(h.render(20)?.[0]).toBe("[0/1] ⊘1");
		expect(setStatus).not.toHaveBeenCalled();
	});
});

describe("renderFleetSummary unified deck", () => {
	describe("skipped steps beside other counts", () => {
		const settled: StepItem[] = [
			{ title: "Build", status: "done" },
			{ title: "Test", status: "done" },
			{ title: "Lint", status: "failed" },
			{ title: "Deploy", status: "skipped" },
		];
		const summary = (steps: StepItem[], tasks: ExternalTaskSnapshot[], width: number) =>
			stripTerminalSequences(renderFleetSummary([], [], 0, false, width, theme, 0, { steps, externalTasks: tasks }));
		const command = makeTask("c1", { kind: "command" });
		const monitor = makeTask("m1", { kind: "monitor" });

		it.each([
			[18, "[1 failed] [2/4]"],
			[19, "[1 failed] [2/4] ⊘1"],
			[26, "[1 failed] [2/4] ⊘1"],
			// The command count returns as soon as it fits beside the compact badge.
			[27, "[1 failed] [2/4] ⊘1 · 1 cmd"],
			[30, "[1 failed] [2/4] ⊘1 · 1 cmd"],
			[41, "[1 failed] [2/4] ⊘1 · 1 cmd"],
			// `1 skipped` is spelled out once every count fits beside it.
			[42, "[1 failed] [2/4] steps · 1 skipped · 1 cmd"],
			[66, "[1 failed] [2/4] steps · 1 skipped · 1 cmd"],
			[67, `[1 failed] [2/4] steps · 1 skipped · 1 cmd · ${FLEET_COLLAPSE_KEY} to expand`],
		])("keeps every count that fits on a settled checklist at %i columns", (width, line) => {
			expect(summary(settled, [command], width)).toBe(line);
		});

		it.each([
			[10, "[2/4] ⊘1"],
			[11, "[2/4] ⊘1 L…"],
			[21, "[2/4] ⊘1 Lint the tr…"],
			[22, "[2/4] ⊘1 Lint… · 1 cmd"],
			[30, "[2/4] ⊘1 Lint the tree · 1 cmd"],
			[34, "[2/4] ⊘1 Lint… · 1 cmd · 1 monitor"],
			[42, "[2/4] ⊘1 Lint the tree · 1 cmd · 1 monitor"],
			[43, "[2/4] Lint… · 1 skipped · 1 cmd · 1 monitor"],
			[51, "[2/4] Lint the tree · 1 skipped · 1 cmd · 1 monitor"],
		])("keeps the active title beside the compact badge at %i columns", (width, line) => {
			const active = settled.map((step) =>
				step.status === "failed" ? { title: "Lint the tree", status: "in_progress" as const } : step,
			);
			expect(summary(active, [command, monitor], width)).toBe(line);
		});

		it("never drops a count that the compact badge leaves room for", () => {
			for (let width = 8; width <= 120; width++) {
				const line = summary(settled, [command, monitor], width);
				expect(visibleWidth(line), line).toBeLessThanOrEqual(width);
				for (const [count, compact] of [
					["1 cmd", "[1 failed] [2/4] ⊘1 · 1 cmd"],
					["1 monitor", "[1 failed] [2/4] ⊘1 · 1 cmd · 1 monitor"],
				] as const) {
					expect(line.includes(count), `${width}: ${line}`).toBe(width >= compact.length);
				}
				// The skipped steps are always counted while the badge itself fits.
				if (width >= "[1 failed] [2/4] ⊘1".length) expect(line, String(width)).toMatch(/⊘1|1 skipped/);
			}
		});

		it("drops the filler `steps` before counts when no step is skipped", () => {
			const steps = settled.slice(0, 3);
			expect(summary(steps, [command], 29)).toBe("[1 failed] [2/3] · 1 cmd");
			expect(summary(steps, [command], 24)).toBe("[1 failed] [2/3] · 1 cmd");
			expect(summary(steps, [command], 30)).toBe("[1 failed] [2/3] steps · 1 cmd");
			expect(summary(steps, [command], 17)).toBe("[1 failed] [2/3]");
			expect(summary([{ title: "Later", status: "skipped" }], [], 7).trim()).toBe("[0/1]");
			expect(summary([{ title: "Later", status: "skipped" }], [], 4).trim()).toBe("");
		});
	});

	it("combines active step badge and compact live counts (singular and plural)", () => {
		const steps: StepItem[] = [
			{ title: "Setup", status: "done" },
			{ title: "Run tests", status: "in_progress" },
			{ title: "Deploy", status: "pending" },
		];
		const tasks: ExternalTaskSnapshot[] = [
			makeTask("c1", { kind: "command" }),
			makeTask("m1", { kind: "monitor" }),
			makeTask("s1", { kind: "schedule", status: "failed" }),
		];
		const line = stripTerminalSequences(
			renderFleetSummary([makeAgent("a1"), makeAgent("a2")], [], 1, false, 200, theme, 0, {
				steps,
				externalTasks: tasks,
			}),
		);
		expect(line).toBe(
			`[1 failed, 1 parked] [1/3] Run tests · 2 agents · 1 cmd · 1 monitor · 1 schedule · 1 parked · ${FLEET_COLLAPSE_KEY} to expand`,
		);
		for (let width = 20; width < 80; width++) {
			const narrow = stripTerminalSequences(
				renderFleetSummary([makeAgent("a1")], [], 1, false, width, theme, 0, {
					steps,
					externalTasks: tasks,
				}),
			);
			expect(narrow).toMatch(/^\[1 failed, 1 parked\]/);
			if (width >= 26) expect(narrow).toMatch(/^\[1 failed, 1 parked\] \[1\/3\]/);
			else expect(narrow.trimEnd()).toBe("[1 failed, 1 parked]");
			expect(visibleWidth(narrow)).toBeLessThanOrEqual(width);
		}

		// Plural counts + no in_progress step falls back to `[done/total] steps`.
		const line2 = stripTerminalSequences(
			renderFleetSummary([makeAgent("a1")], [], 0, false, 200, theme, 0, {
				steps: [{ title: "All done", status: "done" }],
				externalTasks: [
					makeTask("c1", { kind: "command" }),
					makeTask("c2", { kind: "command" }),
					makeTask("m1", { kind: "monitor" }),
					makeTask("m2", { kind: "monitor" }),
				],
				scheduled: [
					{ id: "j1", name: "nightly", schedule: "0 0 * * *", subagentType: "worker", runCount: 0 },
					{ id: "j2", name: "hourly", schedule: "0 * * * *", subagentType: "worker", runCount: 1 },
				],
			}),
		);
		expect(line2).toBe(`[1/1] steps · 1 agent · 2 cmds · 2 monitors · 2 schedules · ${FLEET_COLLAPSE_KEY} to expand`);

		// External tasks only (no steps, no agents).
		const line3 = stripTerminalSequences(
			renderFleetSummary([], [], 0, false, 200, theme, 0, {
				externalTasks: [makeTask("c1", { kind: "command" })],
			}),
		);
		expect(line3).toBe(`1 cmd · ${FLEET_COLLAPSE_KEY} to expand`);
	});
});

describe("FleetList unified deck navigation, overlays, lingering, and stop-all", () => {
	it("keeps a whole expand shortcut on an agent-only row", () => {
		const line = (width: number) =>
			stripTerminalSequences(renderFleetSummary([makeAgent("a")], [], 0, false, width, theme));
		expect(line(32)).toBe("agents: 1 running · ctrl+shift+a");
		expect(line(24)).toBe("agents: 1 running");
		for (let width = 1; width <= 54; width++) {
			if (line(width).includes("ctrl")) expect(line(width)).toMatch(/ctrl\+shift\+a( to expand)?$/);
		}
	});

	it("keeps the navigate and collapse keys together in an idle, narrow deck", () => {
		const h = createFleetHarness([makeAgent("a")]);
		h.fleet.update();
		h.fleet.toggleCollapse();
		expect(h.render(24)![0]?.trim()).toBe("↓ · ctrl+shift+a");
		expect(h.render(32)![0]?.trim()).toBe("↓ · ctrl+shift+a collapse");
		h.fleet.dispose();
	});

	it("normalizes step titles for the detail view without changing the source snapshot", () => {
		const h = createFleetHarness();
		const title = "Build\n\u001b[31mfiles\u001b[0m";
		const snapshot: StepsSnapshot = {
			version: 1,
			sessionId: "s1",
			updatedAt: 1,
			steps: [{ title, status: "in_progress" }],
		};
		h.fleet.setSteps(snapshot);
		h.fleet.update();
		h.sendKey("\x1b[B");
		h.sendKey("\x1b[B");
		h.sendKey("\r");
		const call = h.customCalls[0]!;
		const detail = call.factory(
			{ requestRender: vi.fn(), terminal: { rows: 24 }, mode: "regular" },
			theme,
			undefined,
			call.resolve,
		);
		expect(detail.render(60).join("\n")).toContain("Build files");
		expect(snapshot.steps[0]?.title).toBe(title);
		h.fleet.dispose();
	});

	it("keeps the progress count and controls whole when titles do not fit", () => {
		const h = createFleetHarness();
		const title = `Test\n\u001b[31mwide\u001b[0m ${"語".repeat(100)}`;
		h.fleet.setSteps({
			version: 1,
			sessionId: "s1",
			updatedAt: 1,
			steps: [{ title, status: "in_progress" }],
		});
		h.fleet.update();
		const collapsed = h.render(54)!;
		expect(collapsed).toHaveLength(1);
		expect(collapsed[0]).toMatch(/^\[0\/1\] Test wide .*ctrl\+shift\+a to expand$/);
		// The title is clipped as plain text, so the one dim span around the summary has nothing to lose.
		const narrow = h.render(24)![0]!;
		expect(narrow).toMatch(/^\[0\/1\] Test wide .*…$/);
		expect(narrow).toBe(stripTerminalSequences(narrow));
		expect(narrow).not.toContain("ctrl");
		h.fleet.toggleCollapse();
		for (const width of [32, 48, 54, 68, 140]) {
			const lines = h.render(width)!;
			expect(lines).toHaveLength(4);
			expect(lines[0]).toContain("collapse");
			expect(lines[0]).not.toMatch(/interrupt|\.\.\./);
			expect(lines[1]).toContain("● main");
			expect(lines[2]).toContain("○ steps");
			expect(lines[2]?.match(/0\/1/g)).toHaveLength(1);
			expect(lines[2]).toMatch(/● 0\/1 done$/);
			expect(lines[3]).toBe("");
			for (const line of lines) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
				expect(line).not.toMatch(/[\r\n]|\u001b\[31m/);
			}
		}
		h.sendKey("\x1b[B");
		h.sendKey("\x1b[B");
		expect(h.render(24)![0]).toContain("esc");
		expect(h.render(4)![0]?.trim()).toBe("");
		expect(h.render(68)![2]).toContain("● steps  Test wide");
		h.fleet.dispose();
	});

	it.each([
		["done", "✓ 1/1 done"],
		["skipped", "⊘ 0/1 done"],
		["pending", "○ 0/1 done"],
		["failed", "✗ 0/1 done"],
	] as const)("shows %s steps once without a placeholder title", (status, expected) => {
		const h = createFleetHarness();
		h.fleet.setSteps({ version: 1, sessionId: "s1", updatedAt: 1, steps: [{ title: "Sample", status }] });
		h.fleet.update();
		h.fleet.toggleCollapse();
		expect(h.render(68)![2]?.trim().replace(/\s+/g, " ")).toBe(`○ steps ${expected}`);
		h.fleet.dispose();
	});

	it("auto-hides when empty and shows/expands steps, scheduled agents, and external tasks with 4s linger", async () => {
		const h = createFleetHarness();
		h.fleet.update();
		expect(h.render()).toBeUndefined();

		const stepsSnapshot: StepsSnapshot = {
			version: 1,
			sessionId: "s1",
			updatedAt: h.clock.now(),
			steps: [
				{ title: "Build", status: "done" },
				{ title: "Test", status: "in_progress" },
			],
		};
		const scheduled: FleetScheduledAgent[] = [
			{ id: "job-1", name: "lint", schedule: "*/5 * * * *", subagentType: "worker", nextRun: "in 5m", runCount: 1 },
			{ id: "job-2", name: "parked-job", schedule: "+10m", subagentType: "worker", quotaParked: true, runCount: 0 },
			{ id: "job-3", name: "plain-job", schedule: "0 9 * * *", subagentType: "worker", runCount: 0 },
		];
		const stopCmd = vi.fn();
		const stopFail = vi.fn(() => Promise.reject(new Error("stop failed")));
		const controlsMap = new Map<string, ExternalTaskControls>([
			[
				"cmd-1",
				{
					readOutput: () => ({ lines: ["hello"], status: "running", summary: "ok" }),
					stop: stopCmd,
				},
			],
			[
				"mon-1",
				{
					readOutput: () => ({ lines: [], status: "running", summary: "watching" }),
					stop: stopFail,
				},
			],
		]);
		const tasks: ExternalTaskSnapshot[] = [
			makeTask("cmd-1", { kind: "command", title: "dev server", isDaemon: true, stats: "pid 1", startedAt: 9_000 }),
			makeTask("mon-1", { kind: "monitor", title: "watch ci", status: "running", startedAt: 9_500 }),
			makeTask("no-ctrl", { kind: "command", title: "uncontrolled", status: "running", startedAt: 9_600 }),
			makeTask("done-linger", {
				kind: "command",
				title: "recent build",
				status: "completed",
				startedAt: 5_000,
				endedAt: 8_000,
			}),
			makeTask("done-expired", {
				kind: "command",
				title: "old build",
				status: "completed",
				startedAt: 1_000,
				endedAt: 2_000,
			}),
		];

		h.fleet.setSteps(stepsSnapshot);
		h.fleet.setScheduledSource(() => scheduled);
		h.fleet.setExternalTasks({
			version: 1,
			sessionId: "s1",
			tasks,
			getControls: (id) => controlsMap.get(id),
		});
		h.fleet.update();

		// Collapsed summary bar.
		const collapsed = h.render(140)!;
		expect(collapsed).toHaveLength(1);
		expect(collapsed[0]).toContain("[1/2] Test");
		expect(collapsed[0]).toContain("3 cmds");
		expect(collapsed[0]).toContain("1 monitor");
		expect(collapsed[0]).toContain("3 schedules");

		// Activate drawer with ↓ and navigate through rows (also exercises overflow summarizeHidden).
		h.sendKey("\x1b[B"); // down -> active, selectedIndex = 0 (main)
		const expanded = h.render(120)!.join("\n");
		expect(expanded).toContain("steps");
		expect(expanded).toMatch(/steps {2}Test +● 1\/2 done/);
		expect(expanded).toContain("schedule");
		expect(expanded).toContain("lint (*/5 * * * *)");
		expect(expanded).toContain("next in 5m");
		expect(expanded).toContain("parked");
		expect(expanded).toContain("plain-job");
		expect(expanded).toContain("scheduled");
		expect(expanded).toContain("↓ 4 more:");

		// Scroll down to reveal external tasks and exercise top overflow summary (steps/scheduled).
		for (let i = 0; i < 8; i++) h.sendKey("\x1b[B");
		const scrolled = h.render(120)!.join("\n");
		expect(scrolled).toContain("↑ ");
		expect(scrolled).toContain("dev server [daemon]");
		expect(scrolled).toContain("recent build");
		expect(scrolled).not.toContain("old build");

		// Press Enter on the last external task (`uncontrolled`) -> opens TaskOutputViewer.
		h.sendKey("\r");
		expect(h.customCalls).toHaveLength(1);
		// While overlay is open, toggleCollapse and keys are ignored.
		h.fleet.toggleCollapse();
		expect(h.sendKey("\x1b[B")).toBeUndefined();
		const taskOverlay = h.customCalls[0]!.factory(
			{ requestRender: vi.fn(), terminal: { rows: 24 }, mode: "regular" },
			theme,
			undefined,
			() => h.customCalls[0]!.resolve(),
		);
		expect(taskOverlay.render(80).join("\n")).toContain("uncontrolled");
		h.customCalls[0]!.resolve();
		await Promise.resolve();

		// Open cmd-1 (which has controls) and press `k` inside TaskOutputViewer to exercise notify callback + dispose viewerClose.
		h.sendKey("\x1b[A"); // up -> mon-1
		h.sendKey("\x1b[A"); // up -> cmd-1
		h.sendKey("\r");
		expect(h.customCalls).toHaveLength(2);
		const cmdDone = vi.fn(() => h.customCalls[1]!.resolve());
		const cmdOverlay = h.customCalls[1]!.factory(
			{ requestRender: vi.fn(), terminal: { rows: 24 }, mode: "regular" },
			theme,
			undefined,
			cmdDone,
		) as { render(w: number): string[]; handleInput?(data: string): void; dispose?(): void };
		cmdOverlay.handleInput?.("k");
		await Promise.resolve();
		expect(h.notify).toHaveBeenCalledWith('Stopped "dev server".', "info");
		cmdDone();
		await Promise.resolve();

		// Double-press ctrl+shift+k stops running external tasks too.
		stopCmd.mockClear();
		h.fleet.setStopAll(() => ({ agents: 1, workflows: 0 }));
		h.sendKey("\x1b[75;6u"); // ctrl+shift+k first press (arms)
		h.sendKey("\x1b[75;6u"); // ctrl+shift+k second press (executes)
		expect(stopCmd).toHaveBeenCalledTimes(1);
		expect(stopFail).toHaveBeenCalledTimes(1);
		expect(h.notify).toHaveBeenLastCalledWith("Stopped 1 agent(s), 0 workflow(s), and 2 task(s).", "info");

		// Test STOP_ALL_KEY constant export is wired.
		expect(STOP_ALL_KEY).toBe("ctrl+shift+k");

		// Clearing all sources auto-hides the widget.
		h.fleet.setSteps(undefined);
		h.fleet.setExternalTasks(undefined);
		h.fleet.setScheduledSource(() => []);
		h.fleet.update();
		expect(h.render()).toBeUndefined();
		h.fleet.dispose();
	});

	it("opens StepsChecklistViewer, ScheduledAgent action/fallback, and handles overlay reject paths", async () => {
		const h = createFleetHarness();
		h.fleet.setSteps({
			version: 1,
			sessionId: "s1",
			updatedAt: 1,
			steps: [
				{ title: "Done step", status: "done" },
				{ title: "Failed step", status: "failed" },
			],
		});
		const openScheduled = vi.fn<(_id: string) => Promise<void>>(() => Promise.reject(new Error("cancelled")));
		h.fleet.setScheduledSource(
			() => [{ id: "j1", name: "cron-a", schedule: "5m", subagentType: "worker", runCount: 0 }],
			openScheduled,
		);
		h.fleet.setExternalTasks({
			version: 1,
			sessionId: "s1",
			tasks: [
				makeTask("t-matched", { status: "matched", endedAt: 9_000, startedAt: 1_000 }),
				makeTask("t-run-1", { status: "running", startedAt: 2_000 }),
				makeTask("t-run-2", { status: "running", startedAt: 3_000 }),
				makeTask("t-stopped", { status: "stopped", endedAt: 9_000, startedAt: 4_000 }),
				makeTask("t-failed", { status: "failed", endedAt: 9_000, startedAt: 5_000 }),
			],
			getControls: () => undefined,
		});
		h.fleet.update();

		// Activate and select StepsEntry (index 1).
		h.sendKey("\x1b[B"); // active, index 0
		h.sendKey("\x1b[B"); // index 1 = steps
		expect(h.render(120)!.join("\n")).toMatch(/● steps +✗ 1\/2 done/);
		// Overflow below includes t-failed, t-stopped, t-run-1, t-run-2 -> exercises externalTaskBucket("failed").
		expect(h.render(120)!.join("\n")).toContain("1 failed");
		h.sendKey("\r");
		expect(h.customCalls).toHaveLength(1);
		const stepsDone = vi.fn(() => h.customCalls[0]!.resolve());
		const stepsOverlay = h.customCalls[0]!.factory(
			{ requestRender: vi.fn(), terminal: { rows: 24 }, mode: "regular" },
			theme,
			undefined,
			stepsDone,
		);
		expect(stepsOverlay.render(60).join("\n")).toContain("Done step");
		// Resolve path when steps were cleared before close (idx === -1).
		h.fleet.setSteps(undefined);
		stepsDone();
		await Promise.resolve();
		// The steps row is gone, so the selection moved to the row that took its place.
		expect(h.render(120)!.join("\n")).toMatch(/● schedule +cron-a/);

		// Re-add failed steps, open and reject path, and scroll past steps so failed steps sits in top overflow.
		h.fleet.setSteps({
			version: 1,
			sessionId: "s1",
			updatedAt: 2,
			steps: [
				{ title: "Retry", status: "in_progress" },
				{ title: "Failed step", status: "failed" },
			],
		});
		h.fleet.update();
		expect(h.render(120)!.join("\n")).toMatch(/○ steps +Retry +✗ 0\/2 done/);
		// A returning steps row does not take the selection back: the schedule keeps it.
		expect(h.render(120)!.join("\n")).toMatch(/● schedule +cron-a/);
		h.sendKey("\x1b[A");
		h.sendKey("\r");
		expect(h.customCalls).toHaveLength(2);
		h.customCalls[1]!.reject();
		await Promise.resolve();
		await Promise.resolve();

		// Scroll down to put failed steps in top overflow (exercises rowBucket(steps) -> "failed").
		for (let i = 0; i < 6; i++) h.sendKey("\x1b[B");
		expect(h.render(120)!.find((line) => line.includes("↑ "))).toContain("1 failed");

		// Pending steps must not be counted as completed in a scrolled roster.
		h.fleet.setSteps({
			version: 1,
			sessionId: "s1",
			updatedAt: 3,
			steps: [{ title: "Later", status: "pending" }],
		});
		h.fleet.update();
		expect(h.render(120)!.find((line) => line.includes("↑ "))).toContain("2 queued");

		// Switch steps to all-done and keep in top overflow (exercises rowBucket(steps) -> "done").
		h.fleet.setSteps({
			version: 1,
			sessionId: "s1",
			updatedAt: 4,
			steps: [{ title: "Only", status: "done" }],
		});
		h.fleet.update();
		expect(h.render(120)!.join("\n")).toContain("↑ ");

		// Move back up to steps (index 1) -> render all-done steps row.
		for (let i = 0; i < 6; i++) h.sendKey("\x1b[A");
		expect(h.render(120)!.join("\n")).toContain("1/1 done");

		// Select ScheduledAgentEntry (index 2) -> renders selected scheduled row!
		h.sendKey("\x1b[B");
		expect(h.render(120)!.join("\n")).toContain("cron-a (5m)");
		// Resolve path for openScheduled.
		openScheduled.mockImplementationOnce(() => Promise.resolve());
		h.sendKey("\r");
		expect(openScheduled).toHaveBeenCalledWith("j1");
		await Promise.resolve();

		// Reject path for openScheduled.
		h.sendKey("\r");
		await Promise.resolve();
		await Promise.resolve();

		// Without openScheduled callback, notifies info.
		h.fleet.setScheduledSource(() => [
			{ id: "j1", name: "cron-a", schedule: "5m", subagentType: "worker", runCount: 0 },
		]);
		h.sendKey("\r");
		expect(h.notify).toHaveBeenCalledWith('Scheduled "cron-a" (5m).', "info");

		// Rejecting TaskOutputViewer also clears viewing state cleanly, and dispose closes an open viewer.
		h.sendKey("\x1b[B"); // index 3 = t-matched
		h.sendKey("\r");
		expect(h.customCalls).toHaveLength(3);
		h.customCalls[2]!.reject();
		await Promise.resolve();
		await Promise.resolve();

		// Open again and dispose while open -> exercises viewerClose() on Steps/Task overlays.
		h.sendKey("\r");
		expect(h.customCalls).toHaveLength(4);
		const disposeDone = vi.fn();
		h.customCalls[3]!.factory(
			{ requestRender: vi.fn(), terminal: { rows: 24 }, mode: "regular" },
			theme,
			undefined,
			disposeDone,
		);
		h.fleet.dispose();
		expect(disposeDone).toHaveBeenCalledWith(undefined);

		// Also cover viewerClose() when disposing while StepsChecklistViewer is open.
		const h2 = createFleetHarness();
		h2.fleet.setSteps({ version: 1, sessionId: "s2", updatedAt: 1, steps: [{ title: "S", status: "pending" }] });
		h2.fleet.update();
		h2.sendKey("\x1b[B"); // main
		h2.sendKey("\x1b[B"); // steps
		h2.sendKey("\r");
		const stepsDisposeDone = vi.fn();
		h2.customCalls[0]!.factory(
			{ requestRender: vi.fn(), terminal: { rows: 24 }, mode: "regular" },
			theme,
			undefined,
			stepsDisposeDone,
		);
		h2.fleet.dispose();
		expect(stepsDisposeDone).toHaveBeenCalledWith(undefined);
	});

	it("keeps matched external tasks live in Fleet Deck, buckets them as running, and stops them on ctrl+shift+k", () => {
		const h = createFleetHarness();
		const stopMatched = vi.fn();
		const matchedTask = makeTask("mon-matched", {
			kind: "monitor",
			title: "watch logs",
			status: "matched",
			startedAt: 1_000,
		});
		h.fleet.setExternalTasks({
			version: 1,
			sessionId: "s1",
			tasks: [matchedTask],
			getControls: (id) =>
				id === "mon-matched"
					? {
							readOutput: () => ({ lines: ["MATCHED"], status: "matched", summary: "pattern hit" }),
							stop: stopMatched,
						}
					: undefined,
		});
		h.fleet.update();

		// Remains visible well past the 4s finished linger window because "matched" is live.
		h.clock.t = 60_000;
		h.fleet.update();
		const collapsed = h.render(140)!;
		expect(collapsed[0]).toContain("1 monitor");

		// Expanding shows the matched monitor row.
		h.sendKey("\x1b[B");
		expect(h.render(120)!.join("\n")).toContain("watch logs");

		// Overflow counts a matched task under the live "running" bucket, not "done".
		h.fleet.setExternalTasks({
			version: 1,
			sessionId: "s1",
			tasks: [
				makeTask("s1", { status: "stopped", startedAt: 1_000, endedAt: 59_000 }),
				makeTask("s2", { status: "stopped", startedAt: 2_000, endedAt: 59_000 }),
				makeTask("s3", { status: "stopped", startedAt: 3_000, endedAt: 59_000 }),
				makeTask("s4", { status: "stopped", startedAt: 4_000, endedAt: 59_000 }),
				makeTask("s5", { status: "stopped", startedAt: 5_000, endedAt: 59_000 }),
				makeTask("m-overflow", { kind: "monitor", title: "watch logs", status: "matched", startedAt: 6_000 }),
			],
			getControls: (id) =>
				id === "m-overflow"
					? {
							readOutput: () => ({ lines: ["MATCHED"], status: "matched", summary: "pattern hit" }),
							stop: stopMatched,
						}
					: undefined,
		});
		h.fleet.update();
		const overflowed = h.render(120)!.join("\n");
		expect(overflowed).toContain("↓ 2 more: 1 running, 1 stopped");
		expect(overflowed).not.toContain("done");

		// Double-press ctrl+shift+k stops the matched task.
		h.sendKey("\x1b[75;6u");
		h.sendKey("\x1b[75;6u");
		expect(stopMatched).toHaveBeenCalledTimes(1);
		expect(h.notify).toHaveBeenLastCalledWith("Stopped 0 agent(s), 0 workflow(s), and 1 task(s).", "info");
		h.fleet.dispose();
	});

	it("clears TaskOutputViewer pollTimer on FleetList.dispose() and external overlay close", async () => {
		const h = createFleetHarness();
		h.fleet.setExternalTasks({
			version: 1,
			sessionId: "s1",
			tasks: [makeTask("cmd-live", { title: "live cmd", status: "running", startedAt: 1_000 })],
			getControls: () => ({
				readOutput: () => ({ lines: ["out"], status: "running", summary: "running" }),
				stop: vi.fn(),
			}),
		});
		h.fleet.update();

		// Open TaskOutputViewer for cmd-live.
		h.sendKey("\x1b[B"); // main
		h.sendKey("\x1b[B"); // cmd-live
		h.sendKey("\r");
		expect(h.customCalls).toHaveLength(1);
		const disposeDone = vi.fn();
		h.customCalls[0]!.factory(
			{ requestRender: vi.fn(), terminal: { rows: 24 }, mode: "regular" },
			theme,
			undefined,
			disposeDone,
		);
		const pollTimer1 = h.clock.intervals.find((i) => i.ms === 250);
		expect(pollTimer1).toBeDefined();
		expect(pollTimer1?.unrefed).toBe(true);
		expect(pollTimer1?.cancelled).toBe(false);

		// Disposing FleetList immediately cancels the viewer's pollTimer.
		h.fleet.dispose();
		expect(disposeDone).toHaveBeenCalledWith(undefined);
		expect(pollTimer1?.cancelled).toBe(true);

		// External overlay close (promise resolves without invoking viewerClose) also cancels pollTimer.
		const h2 = createFleetHarness();
		h2.fleet.setExternalTasks({
			version: 1,
			sessionId: "s2",
			tasks: [makeTask("cmd-ext", { title: "ext cmd", status: "running", startedAt: 1_000 })],
			getControls: () => ({
				readOutput: () => ({ lines: ["out"], status: "running", summary: "running" }),
				stop: vi.fn(),
			}),
		});
		h2.fleet.update();
		h2.sendKey("\x1b[B");
		h2.sendKey("\x1b[B");
		h2.sendKey("\r");
		h2.customCalls[0]!.factory(
			{ requestRender: vi.fn(), terminal: { rows: 24 }, mode: "regular" },
			theme,
			undefined,
			vi.fn(),
		);
		const pollTimer2 = h2.clock.intervals.find((i) => i.ms === 250);
		expect(pollTimer2?.cancelled).toBe(false);
		h2.customCalls[0]!.resolve();
		await Promise.resolve();
		await Promise.resolve();
		expect(pollTimer2?.cancelled).toBe(true);
		h2.fleet.dispose();
	});

	it("supports openStepsOverlay and openTaskOverlay across single, multi, missing, disabled, and busy states", async () => {
		const h = createFleetHarness();
		// No steps yet -> nothing to show, so no overlay takes the keyboard.
		expect(h.fleet.openStepsOverlay()).toBe(false);
		expect(h.customCalls).toHaveLength(0);
		h.fleet.setSteps({
			version: 1,
			sessionId: "s1",
			updatedAt: 1,
			steps: [{ title: "Check", status: "in_progress" }],
		});
		h.fleet.update();

		// No tasks yet -> openTaskOverlay returns false.
		expect(h.fleet.openTaskOverlay()).toBe(false);
		expect(h.fleet.openTaskOverlay("missing")).toBe(false);

		// Disabled -> both return false.
		h.fleet.setEnabled(false);
		expect(h.fleet.openStepsOverlay()).toBe(false);
		expect(h.fleet.openTaskOverlay()).toBe(false);
		h.fleet.setEnabled(true);

		// The fleet navigation hint yields while the steps overlay owns input.
		h.sendKey("\x1b[B");
		expect(stripTerminalSequences(h.render(120)!.join("\n"))).toContain("↑↓ select");
		// Open steps overlay -> succeeds; while open, busy guard rejects both.
		expect(h.fleet.openStepsOverlay()).toBe(true);
		expect(stripTerminalSequences(h.render(120)!.join("\n"))).not.toContain("↑↓ select");
		expect(h.customCalls).toHaveLength(1);
		expect(h.fleet.openStepsOverlay()).toBe(false);
		expect(h.fleet.openTaskOverlay()).toBe(false);
		h.customCalls[0]!.resolve();
		await Promise.resolve();
		expect(stripTerminalSequences(h.render(120)!.join("\n"))).toContain("↑↓ select");

		// Single external task -> openTaskOverlay() without id opens its TaskOutputViewer directly.
		h.fleet.setExternalTasks({
			version: 1,
			sessionId: "s1",
			tasks: [makeTask("t1", { title: "solo build" })],
			getControls: () => undefined,
		});
		h.fleet.update();
		expect(h.fleet.openTaskOverlay("unknown-id")).toBe(false);
		expect(h.fleet.openTaskOverlay()).toBe(true);
		expect(h.customCalls).toHaveLength(2);
		const soloOverlay = h.customCalls[1]!.factory(
			{ requestRender: vi.fn(), terminal: { rows: 24 }, mode: "regular" },
			theme,
			undefined,
			() => h.customCalls[1]!.resolve(),
		);
		expect(soloOverlay.render(80).join("\n")).toContain("solo build");
		h.customCalls[1]!.resolve();
		await Promise.resolve();

		// Explicit taskId opens that specific task even when multiple tasks exist.
		h.fleet.setExternalTasks({
			version: 1,
			sessionId: "s1",
			tasks: [
				makeTask("t1", { title: "first task", startedAt: 1_000 }),
				makeTask("t2", { title: "second task", startedAt: 2_000 }),
			],
			getControls: () => undefined,
		});
		h.fleet.update();
		expect(h.fleet.openTaskOverlay("t2")).toBe(true);
		expect(h.customCalls).toHaveLength(3);
		const secondOverlay = h.customCalls[2]!.factory(
			{ requestRender: vi.fn(), terminal: { rows: 24 }, mode: "regular" },
			theme,
			undefined,
			() => h.customCalls[2]!.resolve(),
		);
		expect(secondOverlay.render(80).join("\n")).toContain("second task");
		h.customCalls[2]!.resolve();
		await Promise.resolve();

		// Multiple tasks with no taskId -> expands and activates Fleet Deck focused on the first task row.
		expect(h.fleet.openTaskOverlay()).toBe(true);
		const expanded = h.render(120)!.join("\n");
		expect(expanded).toContain("↑↓ select · enter view · esc back");
		expect(expanded).toContain("● command  first task");

		// After dispose (no UI), both return false.
		h.fleet.dispose();
		expect(h.fleet.openStepsOverlay()).toBe(false);
		expect(h.fleet.openTaskOverlay()).toBe(false);
	});

	it("suppresses the 200ms render timer when only static steps are shown and stops it when live work ends", () => {
		const h = createFleetHarness();
		h.fleet.setSteps({
			version: 1,
			sessionId: "s1",
			updatedAt: 1,
			steps: [{ title: "Static step", status: "in_progress" }],
		});
		h.fleet.update();
		expect(h.render(120)![0]).toContain("[0/1] Static step");
		expect(h.clock.intervals.filter((i) => i.ms === 200 && !i.cancelled)).toHaveLength(0);

		// Adding a live external task starts the 200ms timer.
		h.fleet.setExternalTasks({
			version: 1,
			sessionId: "s1",
			tasks: [makeTask("t-live", { title: "running cmd" })],
			getControls: () => undefined,
		});
		h.fleet.update();
		const activeTimers = h.clock.intervals.filter((i) => i.ms === 200 && !i.cancelled);
		expect(activeTimers).toHaveLength(1);

		// Clearing external tasks while static steps remain cancels the 200ms timer.
		h.fleet.setExternalTasks(undefined);
		h.fleet.update();
		expect(h.clock.intervals.filter((i) => i.ms === 200 && !i.cancelled)).toHaveLength(0);
		expect(h.render(120)![0]).toContain("[0/1] Static step");
		h.fleet.dispose();
	});
});

describe("tryForwardWakeup", () => {
	function makeOutboxMessage(status: OutboxMessage["details"]["status"]): OutboxMessage {
		return {
			content: "<task-notification>done</task-notification>",
			details: {
				id: "agent-1",
				description: "test",
				status,
				toolUses: 1,
				turnCount: 1,
				totalTokens: 10,
				totalCost: 0,
				durationMs: 100,
				resultPreview: "ok",
			},
		};
	}

	it("emits notify-only wakeups for the primary agent and every combined sibling without handled", () => {
		const emitted: Array<{ channel: string; payload: WakeupEnqueuePayload }> = [];
		const batched = makeOutboxMessage("completed");
		batched.details.others = [
			{ ...makeOutboxMessage("error").details, id: "agent-2" },
			{ ...makeOutboxMessage("aborted").details, id: "agent-3" },
		];
		tryForwardWakeup(
			(channel, payload) => emitted.push({ channel, payload: payload as WakeupEnqueuePayload }),
			batched,
			"sess-1",
			1234,
		);
		expect(emitted).toHaveLength(3);
		for (const item of emitted) {
			expect(item.channel).toBe(WAKEUP_ENQUEUE_EVENT);
			expect(item.payload.handled).toBeUndefined();
		}
		expect(emitted.map((item) => [item.payload.notice.senderId, item.payload.notice.priority])).toEqual([
			["agent-1", "normal"],
			["agent-2", "high"],
			["agent-3", "high"],
		]);
	});
});

describe("extension cross-package events wiring", () => {
	it("subscribes and queries steps/tasks on session_start, session_tree, and session_compact", async () => {
		const homeDir = makeTestTempDir("fleet-deck-home-", onTestFinished);
		mkdirSync(join(homeDir, ".pi", "agent"), { recursive: true });
		writeFileSync(join(homeDir, ".pi", "agent", "subagents.json"), JSON.stringify({ scheduling: true }));
		const { pi, handlers, bus, tools } = bootPi({}, { deliverEvents: true });
		createSubagentsExtension({ homeDir })(pi);

		let stepsQueryCount = 0;
		let tasksQueryCount = 0;
		const unsubStepsQuery = bus.on(STEPS_QUERY_EVENT, (raw) => {
			stepsQueryCount++;
			const q = raw as StepsQueryPayload;
			q.reply({
				version: 1,
				sessionId: "sess-a",
				updatedAt: Date.now(),
				steps: [{ title: "Verify", status: "in_progress" }],
			});
		});
		const unsubTasksQuery = bus.on(TASKS_QUERY_EVENT, (raw) => {
			tasksQueryCount++;
			const q = raw as TasksQueryPayload;
			q.reply({
				version: 1,
				sessionId: "sess-a",
				tasks: [makeTask("cmd-9")],
				getControls: () => undefined,
			});
		});

		let renderedWidget: (() => string[]) | undefined;
		const inputHandlers: Array<(data: string) => { consume?: boolean; data?: string } | undefined> = [];
		const select = vi.fn(async () => undefined);
		const ctx = {
			hasUI: true,
			cwd: homeDir,
			mode: "tui",
			model: { provider: "anthropic", id: "claude-sonnet-4-20250514", name: "Sonnet" },
			modelRegistry: { getAll: () => [], getAvailable: () => [] },
			sessionManager: {
				getSessionId: () => "sess-a",
				getBranch: () => [],
				getSessionFile: () => undefined,
			},
			ui: {
				setWidget(key: string, content: unknown) {
					if (key !== "fleet") return;
					if (typeof content === "function") {
						renderedWidget = () =>
							(content as (t: unknown, th: typeof theme) => { render(w: number): string[] })(
								{
									requestRender: vi.fn(),
									terminal: { rows: 24 },
									getFocusedComponent: () => ({ getText: () => "", setText: () => {} }),
								},
								theme,
							).render(120);
					} else {
						renderedWidget = undefined;
					}
				},
				onTerminalInput(handler: (data: string) => { consume?: boolean; data?: string } | undefined) {
					inputHandlers.push(handler);
					return () => {};
				},
				getEditorText: () => "",
				notify: vi.fn(),
				setStatus: vi.fn(),
				select,
				confirm: vi.fn(async () => false),
				custom: vi.fn(),
				addAutocompleteProvider: vi.fn(),
			},
		};

		try {
			await handlers.get("session_start")?.({}, ctx);
			expect(stepsQueryCount).toBe(1);
			expect(tasksQueryCount).toBe(1);
			expect(renderedWidget?.()[0]).toContain("[0/1] Verify");
			expect(renderedWidget?.()[0]).toContain("1 cmd");

			// Live changed events update the widget; invalid or wrong-session payloads are ignored.
			bus.emit(STEPS_CHANGED_EVENT, "invalid");
			bus.emit(STEPS_CHANGED_EVENT, { version: 1, sessionId: "other-sess", steps: [], updatedAt: 1 });
			bus.emit(TASKS_CHANGED_EVENT, null);
			bus.emit(TASKS_CHANGED_EVENT, {
				version: 1,
				sessionId: "other-sess",
				tasks: [],
				getControls: () => undefined,
			});
			expect(renderedWidget?.()[0]).toContain("[0/1] Verify");

			bus.emit(STEPS_CHANGED_EVENT, {
				version: 1,
				sessionId: "sess-a",
				steps: [{ title: "Shipped", status: "done" }],
				updatedAt: 2,
			});
			bus.emit(TASKS_CHANGED_EVENT, {
				version: 1,
				sessionId: "sess-a",
				tasks: [makeTask("mon-2", { kind: "monitor" })],
				getControls: () => undefined,
			});
			expect(renderedWidget?.()[0]).toContain("[1/1] steps");
			expect(renderedWidget?.()[0]).toContain("1 monitor");

			// session_tree and session_compact re-query both channels.
			await handlers.get("session_tree")?.({}, ctx);
			await handlers.get("session_compact")?.({}, ctx);
			expect(stepsQueryCount).toBe(3);
			expect(tasksQueryCount).toBe(3);

			// Zero listeners degrade cleanly.
			unsubStepsQuery();
			unsubTasksQuery();
			await handlers.get("session_compact")?.({}, ctx);
			expect(renderedWidget).toBeUndefined();

			// Schedule an agent job -> projected into FleetList, Enter opens showSchedulesMenu.
			const agentTool = tools.get("Agent");
			const schedRes = await agentTool?.execute(
				"tc-sched-1",
				{
					subagent_type: "general-purpose",
					description: "scheduled check",
					prompt: "check status",
					schedule: "1h",
					name: "yearly-check",
				},
				undefined,
				undefined,
				ctx,
			);
			expect(schedRes?.content?.[0]?.text).toContain("Scheduled");
			expect(renderedWidget?.()[0]).toContain("1 schedule");
			// Activate drawer, select the scheduled job, press Enter -> invokes showSchedulesMenu (calls ctx.ui.select).
			const fleetInput = inputHandlers[0];
			fleetInput?.("\x1b[B"); // active, main
			fleetInput?.("\x1b[B"); // scheduled job
			fleetInput?.("\r");
			await Promise.resolve();
			expect(select).toHaveBeenCalled();
		} finally {
			await handlers.get("session_shutdown")?.({ reason: "quit" }, ctx);
		}
	});

	it("handles UI_OPEN_EVENT for steps, tasks, unmatched targets, busy viewer, and cleans up on shutdown", async () => {
		const homeDir = makeTestTempDir("fleet-ui-open-home-", onTestFinished);
		const { pi, handlers, bus } = bootPi({}, { deliverEvents: true });
		createSubagentsExtension({ homeDir })(pi);

		const pendingOverlays: Array<{ resolve: () => void }> = [];
		const ctx = {
			hasUI: true,
			cwd: homeDir,
			mode: "tui",
			model: { provider: "anthropic", id: "claude-sonnet-4-20250514", name: "Sonnet" },
			modelRegistry: { getAll: () => [], getAvailable: () => [] },
			sessionManager: {
				getSessionId: () => "sess-open",
				getBranch: () => [],
				getSessionFile: () => undefined,
			},
			ui: {
				setWidget: vi.fn(),
				onTerminalInput: vi.fn(() => () => {}),
				getEditorText: () => "",
				notify: vi.fn(),
				setStatus: vi.fn(),
				select: vi.fn(async () => undefined),
				confirm: vi.fn(async () => false),
				custom: vi.fn(
					() =>
						new Promise<undefined>((resolve) => {
							pendingOverlays.push({ resolve: () => resolve(undefined) });
						}),
				),
				addAutocompleteProvider: vi.fn(),
			},
		};

		await handlers.get("session_start")?.({}, ctx);

		// Invalid and wrong-session payloads are ignored.
		const ignoredHandled = vi.fn();
		bus.emit(UI_OPEN_EVENT, "bad");
		bus.emit(UI_OPEN_EVENT, { version: 1, sessionId: "other-sess", target: "steps", handled: ignoredHandled });
		expect(ignoredHandled).not.toHaveBeenCalled();

		// Steps target with an empty checklist -> unhandled, so the emitter prints its own notice.
		const noStepsHandled = vi.fn();
		bus.emit(UI_OPEN_EVENT, { version: 1, sessionId: "sess-open", target: "steps", handled: noStepsHandled });
		expect(noStepsHandled).not.toHaveBeenCalled();
		expect(pendingOverlays).toHaveLength(0);

		// Steps target opens StepsChecklistViewer and invokes handled().
		bus.emit(STEPS_CHANGED_EVENT, {
			version: 1,
			sessionId: "sess-open",
			updatedAt: 1,
			steps: [{ title: "Check", status: "in_progress" }],
		});
		const stepsHandled = vi.fn();
		bus.emit(UI_OPEN_EVENT, { version: 1, sessionId: "sess-open", target: "steps", handled: stepsHandled });
		expect(stepsHandled).toHaveBeenCalledTimes(1);
		expect(pendingOverlays).toHaveLength(1);

		// While viewer is open, another UI_OPEN_EVENT is rejected (handled not called).
		const busyHandled = vi.fn();
		bus.emit(UI_OPEN_EVENT, { version: 1, target: "steps", handled: busyHandled });
		expect(busyHandled).not.toHaveBeenCalled();

		// Close steps overlay.
		pendingOverlays[0]!.resolve();
		await Promise.resolve();

		// Task target with no tasks -> unhandled.
		const noTaskHandled = vi.fn();
		bus.emit(UI_OPEN_EVENT, { version: 1, target: "task", taskId: "missing", handled: noTaskHandled });
		expect(noTaskHandled).not.toHaveBeenCalled();

		// Publish two external tasks, then open a specific task and the multi-task drawer.
		bus.emit(TASKS_CHANGED_EVENT, {
			version: 1,
			sessionId: "sess-open",
			tasks: [makeTask("t1", { startedAt: 1_000 }), makeTask("t2", { startedAt: 2_000 })],
			getControls: () => undefined,
		});
		const taskHandled = vi.fn();
		bus.emit(UI_OPEN_EVENT, { version: 1, target: "task", taskId: "t1", handled: taskHandled });
		expect(taskHandled).toHaveBeenCalledTimes(1);
		expect(pendingOverlays).toHaveLength(2);
		pendingOverlays[1]!.resolve();
		await Promise.resolve();

		const tasksHandled = vi.fn();
		bus.emit(UI_OPEN_EVENT, { version: 1, target: "tasks", handled: tasksHandled });
		expect(tasksHandled).toHaveBeenCalledTimes(1);

		// RPC mode does not claim UI_OPEN_EVENT so callers fall back to ctx.ui.notify.
		const prevMode = (ctx as { mode?: string }).mode;
		(ctx as { mode?: string }).mode = "rpc";
		const rpcHandled = vi.fn();
		bus.emit(UI_OPEN_EVENT, { version: 1, target: "steps", handled: rpcHandled });
		expect(rpcHandled).not.toHaveBeenCalled();
		(ctx as { mode?: string }).mode = prevMode;

		// Shutdown unsubscribes UI_OPEN_EVENT.
		await handlers.get("session_shutdown")?.({ reason: "quit" }, ctx);
		const afterShutdownHandled = vi.fn();
		bus.emit(UI_OPEN_EVENT, { version: 1, target: "steps", handled: afterShutdownHandled });
		expect(afterShutdownHandled).not.toHaveBeenCalled();
	});

	it("hands off background completion delivery to session-kit when wakeup is handled", async () => {
		const fixture = new ScenarioSession();
		try {
			fixture.physical("fauxchild", "child", [answer("CHILD DONE")]);
			const received: WakeupEnqueuePayload[] = [];
			let resolveCompleted!: () => void;
			const completed = new Promise<void>((resolve) => {
				resolveCompleted = resolve;
			});
			const h = await fixture.start({
				factories: [
					(pi) => {
						pi.events.on(SUBAGENT_COMPLETED_EVENT, () => resolveCompleted());
						pi.events.on(WAKEUP_ENQUEUE_EVENT, (raw) => {
							const payload = raw as WakeupEnqueuePayload;
							received.push(payload);
							payload.handled?.();
						});
					},
				],
			});
			h.setResponses([toolCalls(spawn("bg wake", { model: "fauxchild/child" })), answer("SPAWNED")]);
			await h.session.prompt("go");
			await completed;
			fixture.clock.advance(500);
			expect(received.length).toBeGreaterThanOrEqual(1);
			expect(received[0]!.notice.kind).toBe("subagent");
			const notifications = h.session.messages.filter(
				(m) => "customType" in m && m.customType === "subagent-notification",
			);
			expect(notifications).toHaveLength(0);
		} finally {
			await fixture.dispose();
		}
	});
});
