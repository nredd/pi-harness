/** Coverage for the /workflows command: live watching, persisted status rendering, save failures and hosts with partial APIs. */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, it, vi } from "vitest";
import { registerWorkflowCommands } from "../src/workflow-commands.js";
import type { WorkflowManager } from "../src/workflow-manager.js";
import type { WorkflowStorage } from "../src/workflow-saved.js";

type Handler = (args: string, ctx: unknown) => Promise<void>;

interface Setup {
	manager?: Record<string, unknown>;
	pi?: Record<string, unknown>;
	options?: Record<string, unknown>;
	asGetter?: boolean;
}

function setup({ manager = {}, pi = {}, options = {}, asGetter = false }: Setup = {}) {
	const handlers = new Map<string, Handler>();
	const sent: Array<{ customType?: string; content?: string }> = [];
	const notices: Array<{ message: string; type?: string }> = [];
	const statuses: [string, string | undefined][] = [];
	const events = new EventEmitter();
	const live = Object.assign(events, {
		listRuns: () => [],
		getSnapshot: () => null,
		getRun: () => undefined,
		...manager,
	});
	const host = {
		registerCommand: (name: string, spec: { handler: Handler }) => handlers.set(name, spec.handler),
		sendMessage: async (message: { customType?: string; content?: string }) => {
			sent.push(message);
		},
		...pi,
	};
	registerWorkflowCommands(
		host as unknown as ExtensionAPI,
		asGetter ? () => live as unknown as WorkflowManager : (live as unknown as WorkflowManager),
		options,
	);
	const ctx = (mode?: string) => ({
		mode,
		ui: {
			notify: (message: string, type?: string) => notices.push({ message, type }),
			setStatus: (key: string, text?: string) => statuses.push([key, text]),
		},
	});
	const run = (args: string, mode?: string) => {
		const handler = handlers.get("workflows");
		assert.ok(handler);
		return handler(args, ctx(mode));
	};
	return { run, handlers, sent, notices, statuses, events, ctx };
}

const agent = (id: number, status: string, label = `a${id}`) => ({ id, label, status, prompt: "p" });

describe("hosts with partial APIs", () => {
	it("registers and runs on a host without command or tool listing, with a manager getter", async () => {
		const { run, notices, sent } = setup({ asGetter: true });
		await run(`run ${"x".repeat(70)}`);
		assert.match(notices[0].message, /^Running workflow: x{60}…$/);
		assert.equal(sent.length, 1);
	});

	it("skips registration when a command named workflows already exists", () => {
		const { handlers } = setup({ pi: { getCommands: () => [{ name: "workflows" }] } });
		assert.equal(handlers.size, 0);
	});

	it("falls through when listing commands throws", () => {
		const { handlers } = setup({
			pi: {
				getCommands: () => {
					throw new Error("no listing");
				},
			},
		});
		assert.equal(handlers.size, 1);
	});
});

describe("watching a live run", () => {
	function liveRun(status = "running") {
		return {
			status,
			snapshot: {
				name: "Demo",
				phases: [],
				logs: [],
				currentPhase: "Scan",
				agents: [agent(1, "done"), agent(2, "running"), agent(3, "error")],
			},
		};
	}

	it("streams progress, ignores other runs, and prints the final snapshot once", async () => {
		let current: ReturnType<typeof liveRun> | undefined = liveRun();
		const { run, events, statuses, sent, notices } = setup({ manager: { getRun: () => current } });
		await run("watch r1", "tui");
		assert.match(notices[0].message, /live progress in the status bar/);
		assert.match(statuses[0][1] ?? "", /Demo: 1\/3 done, 1 running, 1 err · Scan/);
		const before = statuses.length;
		events.emit("agentStart", { runId: "other" });
		events.emit("agentStart", undefined);
		events.emit("phase", { runId: "r1" });
		assert.equal(statuses.length, before + 2);
		current = undefined;
		events.emit("log", { runId: "r1" });
		assert.equal(statuses.length, before + 2);
		events.emit("complete", { runId: "other" });
		assert.equal(sent.length, 0);
		current = liveRun("completed");
		events.emit("complete", { runId: "r1" });
		events.emit("stopped", { runId: "r1" });
		assert.equal(sent.length, 1);
		assert.equal(statuses.at(-1)?.[1], undefined);
	});

	it("says nothing at the end when the run has vanished, and words the notice for non-TUI hosts", async () => {
		let current: ReturnType<typeof liveRun> | undefined = liveRun();
		const { run, events, sent, notices } = setup({ manager: { getRun: () => current } });
		await run("status r2", "rpc");
		assert.match(notices[0].message, /the final status prints here/);
		current = undefined;
		events.emit("error", { runId: "r2" });
		assert.equal(sent.length, 0);
	});

	it("falls back to running when a live snapshot has no run record", async () => {
		const snapshot = {
			name: "Snap",
			phases: [],
			logs: [],
			agents: [],
			agentCount: 0,
			runningCount: 0,
			doneCount: 0,
			errorCount: 0,
		};
		const { run, sent } = setup({ manager: { getSnapshot: () => snapshot } });
		await run("status r3");
		assert.match(sent[0].content ?? "", /Snap/);
	});
});

describe("persisted status", () => {
	it("renders agents, phase, tokens and duration, with unknown statuses marked", async () => {
		const persisted = {
			runId: "p1",
			workflowName: "Persisted",
			status: "mystery",
			currentPhase: "Scan",
			durationMs: 1500,
			tokenUsage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, cost: 0 },
			agents: [agent(1, "done"), agent(2, "error"), agent(3, "running"), agent(4, "queued")],
		};
		const { run, sent } = setup({ manager: { listRuns: () => [persisted] } });
		await run("status p1");
		const text = sent[0].content ?? "";
		assert.match(text, /^\? Persisted \(p1\)/);
		assert.match(text, /phase: Scan/);
		assert.match(text, /✓ a1/);
		assert.match(text, /✗ a2/);
		assert.match(text, /◆ a3/);
		assert.match(text, /· a4/);
		assert.match(text, /tokens:/);
		assert.match(text, /duration: 1\.5s/);
	});

	it("renders a bare run without phase, tokens or duration", async () => {
		const persisted = { runId: "p3", workflowName: "Bare", status: "completed", agents: [] };
		const { run, sent } = setup({ manager: { listRuns: () => [persisted] } });
		await run("status p3");
		assert.equal(sent[0].content, "✓ Bare (p3) — completed");
	});

	it("summarises a run with token usage in the list", async () => {
		const persisted = {
			runId: "p4",
			workflowName: "Tokens",
			status: "completed",
			agents: [],
			tokenUsage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, cost: 0 },
		};
		const { run, sent } = setup({ manager: { listRuns: () => [persisted] } });
		await run("list");
		assert.match(sent[0].content ?? "", /agents · /);
	});

	it("summarises an unknown-status run in the list without token figures", async () => {
		const persisted = { runId: "p2", workflowName: "W", status: "mystery", agents: [] };
		const { run, sent } = setup({ manager: { listRuns: () => [persisted] } });
		await run("list");
		assert.match(sent[0].content ?? "", /\? p2 {2}W \[mystery\] 0\/0 agents/);
	});

	it("reports a run that does not exist", async () => {
		const { run, notices } = setup();
		await run("status nope");
		assert.equal(notices[0].message, 'No workflow run "nope"');
	});
});

describe("save", () => {
	const persisted = { runId: "s1", workflowName: "Saved", status: "completed", script: "return 1;", agents: [] };

	it("reports a missing run id with a script", async () => {
		const { run, notices } = setup({
			manager: { listRuns: () => [persisted] },
			options: { storage: {} as WorkflowStorage },
		});
		await run("save mine missing");
		assert.equal(notices[0].message, "No run missing with a script");
	});

	it("reports that there is nothing to save when no run has a script", async () => {
		const { run, notices } = setup({ options: { storage: {} as WorkflowStorage } });
		await run("save mine");
		assert.equal(notices[0].message, "No saved run to save");
	});

	it("reports storage failures whether or not they are Errors", async () => {
		for (const [thrown, expected] of [
			[new Error("disk full"), "disk full"],
			["plain failure", "plain failure"],
		] as const) {
			const storage = {
				save: () => {
					throw thrown;
				},
			} as unknown as WorkflowStorage;
			const { run, notices } = setup({ manager: { listRuns: () => [persisted] }, options: { storage } });
			await run("save mine");
			assert.deepEqual(notices[0], { message: expected, type: "error" });
		}
	});

	it("registers a command that reloads the script at invocation and reports it gone", async () => {
		const stored = { name: "mine", description: "Saved", script: "return 1;" };
		let current: typeof stored | undefined;
		const storage = {
			save: () => {
				current = stored;
				return stored;
			},
			load: () => current,
		} as unknown as WorkflowStorage;
		const { run, handlers, notices, ctx } = setup({
			manager: { listRuns: () => [persisted], startInBackground: vi.fn(() => ({ runId: "r9" })) },
			options: { storage },
		});
		await run("save mine");
		assert.equal(notices[0].message, "Saved /mine (from s1)");
		current = undefined;
		await handlers.get("mine")?.("", ctx());
		assert.match(notices.at(-1)?.message ?? "", /not available in this project/);
	});
});
