import assert from "node:assert/strict";
import { type ExtensionAPI, type ExtensionUIContext, initTheme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { beforeAll, test, vi } from "vitest";
import type { WorkflowAgentSnapshot, WorkflowSnapshot } from "../src/display.js";
import type { PersistedRunState } from "../src/run-persistence.js";
import type { ManagedRun, WorkflowManager } from "../src/workflow-manager.js";
import type { SavedWorkflow, WorkflowStorage } from "../src/workflow-saved.js";
import { type NavigatorOptions, openWorkflowNavigator } from "../src/workflow-ui.js";

beforeAll(() => initTheme("dark"));

const KEYS: Record<string, string> = {
	up: "\x1b[A",
	down: "\x1b[B",
	right: "\x1b[C",
	left: "\x1b[D",
	enter: "\r",
	escape: "\x1b",
	pageUp: "\x1b[5~",
	pageDown: "\x1b[6~",
	home: "\x1b[H",
	end: "\x1b[F",
	space: " ",
	backspace: "\x7f",
	ctrlU: "\x15",
	ctrlD: "\x04",
};
const CHARS = [
	"\x1b]0;title\x1b\\",
	"\x1b]0;t\x07",
	"\x1b[31mred",
	"\x01",
	"日本語",
	"k",
	"j",
	"g",
	"G",
	"t",
	"p",
	"x",
	"r",
	"s",
	"/",
	"a",
	"b",
	"z",
	"é",
	"\x1b[200~paste\x1b[201~",
	"q",
];
const WIDTHS = [12, 24, 40, 80, 120, 200];

function agent(id: number, overrides: Partial<WorkflowAgentSnapshot> = {}): WorkflowAgentSnapshot {
	return {
		id,
		label: `agent ${id}`,
		phase: "Scan",
		prompt: `prompt ${id}`,
		status: "done",
		tokens: id * 10,
		...overrides,
	};
}

const longText = "line of text ".repeat(40);
const agents: WorkflowAgentSnapshot[] = [
	agent(1, { resultPreview: "found 2", model: "p/model-a", result: { a: 1 }, tokens: 123_456 }),
	agent(2, { status: "running", model: "model-b", tokens: 0 }),
	agent(3, { status: "error", error: "boom", errorCode: "AGENT_FAILED" as never, recoverable: true, phase: "Report" }),
	agent(4, { status: "queued", phase: "Report", label: "a very long label ".repeat(8), prompt: longText }),
	agent(5, { status: "skipped", phase: undefined as never, result: longText, resultPreview: longText }),
	agent(6, {
		phase: "Report",
		model: "x/y",
		history: [
			{ role: "user", kind: "text", text: "go" },
			{ role: "assistant", kind: "text", text: longText },
			{ role: "assistant", kind: "toolCall", toolName: "write", text: "const a = 1;\n", path: "a.ts" },
			{ role: "assistant", kind: "toolCall", toolName: "edit", text: '{"path":"a.ts"}', path: "a.ts" },
			{ role: "tool", kind: "toolResult", toolName: "edit", text: "ok", diff: "-1 a\n+1 b" },
			{ role: "assistant", kind: "toolCall", toolName: "read", text: '{"path":"a.ts"}' },
			{ role: "tool", kind: "toolResult", toolName: "read", text: "contents" },
			{ role: "tool", kind: "error", toolName: "bash", text: "failed", isError: true },
			{ role: "assistant", kind: "error", text: "provider error", isError: true },
			{ role: "assistant", kind: "toolCall", text: "{}" },
			{ role: "tool", kind: "toolResult", text: "no tool name" },
		],
	}),
];

function snapshotFor(name: string, status: "running" | "completed" | "failed"): WorkflowSnapshot {
	return {
		name,
		phases: ["Scan", "Report", "Empty"],
		currentPhase: "Report",
		logs: ["log one", "log two"],
		agents,
		agentCount: agents.length,
		runningCount: status === "running" ? 1 : 0,
		doneCount: 2,
		errorCount: status === "failed" ? 1 : 0,
		tokenUsage: { input: 1000, output: 500, total: 1_500_000, cost: 1.25, cacheRead: 100, cacheWrite: 50 },
	};
}

const STATUSES = ["running", "paused", "completed", "failed", "aborted", "pending"] as const;
const runs = STATUSES.map(
	(status, index) =>
		({
			runId: `run-${index}`,
			workflowName: `workflow-${index}`,
			status,
			phases: ["Scan", "Report", "Empty"],
			agents: index % 2 === 0 ? agents : [],
			logs: ["l"],
			startedAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:05.000Z",
			script: "export const meta = { name: 'x', description: 'd' }\nreturn 1",
			tokenUsage: { input: 1, output: 1, total: 2, cost: 0, cacheRead: 0, cacheWrite: 0 },
			journal: [{ index: 0, runId: `run-${index}`, hash: "h", result: "journaled" }],
		}) as unknown as PersistedRunState,
);

function saved(name: string, extra: Partial<SavedWorkflow> = {}): SavedWorkflow {
	return {
		name,
		description: `${name} description`,
		script: `export const meta = { name: '${name}', description: 'd' }\nreturn 1`,
		location: "project",
		source: "project",
		path: `/x/${name}.json`,
		savedAt: "2026-01-01T00:00:00.000Z",
		...extra,
	} as SavedWorkflow;
}

type ManagerKind = "ok" | "refusing" | "throwing" | "sparse";
type StorageKind = "full" | "none" | "refusing" | "throwing";

const sparseRuns = [
	{
		runId: "sparse-0",
		workflowName: "",
		status: "completed",
		phases: "nope",
		agents: "nope",
		journal: [null, { index: "x" }, { index: 1, result: undefined }],
	},
	{
		runId: "sparse-1",
		workflowName: "s",
		status: "running",
		phases: [1, 2],
		agents: [{ id: 9, label: 3, status: "weird", prompt: 4, errorCode: "E", model: "m" }],
		logs: [],
	},
] as unknown as PersistedRunState[];

function fixtureManager(calls: string[], kind: ManagerKind = "ok"): WorkflowManager {
	const listeners = new Map<string, Array<(value?: unknown) => void>>();
	return {
		on: (event: string, listener: (value?: unknown) => void) => {
			listeners.set(event, [...(listeners.get(event) ?? []), listener]);
		},
		off: () => {},
		emit: (event: string, payload?: unknown) => {
			for (const listener of listeners.get(event) ?? []) (listener as (value?: unknown) => void)(payload);
		},
		listRuns: () => (kind === "sparse" ? sparseRuns : runs),
		getRun: (id: string) =>
			id === "run-0" || id === "run-2"
				? ({
						runId: id,
						status: id === "run-0" ? "running" : "completed",
						snapshot: snapshotFor(id, id === "run-0" ? "running" : "completed"),
					} as unknown as ManagedRun)
				: undefined,
		pause: (id: string) => {
			calls.push(`pause ${id}`);
			return kind !== "refusing";
		},
		stop: (id: string) => {
			calls.push(`stop ${id}`);
			if (kind === "throwing") throw new Error("stop failed");
			return kind !== "refusing";
		},
		startInBackground: () => {
			calls.push("start");
			if (kind === "throwing") throw new Error("start failed");
			if (kind === "refusing") throw "plain refusal";
			return { runId: "new", promise: new Promise(() => {}) };
		},
	} as unknown as WorkflowManager;
}

function fixtureStorage(calls: string[], kind: StorageKind = "full"): WorkflowStorage | undefined {
	if (kind === "none") return undefined;
	const outcome = (verb: string) => {
		if (kind === "throwing") throw new Error(`${verb} failed`);
		return kind === "refusing" ? { ok: false, code: "io-error", message: `${verb} refused` } : { ok: true };
	};
	return {
		list: () => [
			saved("alpha", { parameters: { n: { type: "number", description: "d", default: 1 } } }),
			saved("beta", { description: "" }),
			saved("gamma", { source: "user", location: "user" }),
		],
		load: (name: string) => (kind === "refusing" ? undefined : saved(name)),
		delete: (workflow: SavedWorkflow) => {
			calls.push(`delete ${workflow.name}`);
			return outcome("delete");
		},
		rename: (workflow: SavedWorkflow, name: string) => {
			calls.push(`rename ${workflow.name} ${name}`);
			return outcome("rename");
		},
		save: (workflow: SavedWorkflow) => {
			if (kind === "throwing") throw new Error("save failed");
			return saved(workflow.name);
		},
	} as unknown as WorkflowStorage;
}

interface Variant {
	rows: number | undefined;
	manager: ManagerKind;
	storage: StorageKind;
	options: Partial<NavigatorOptions>;
	focused: boolean;
}

async function open(variant: Variant): Promise<{
	component: Component;
	calls: string[];
	notices: string[];
	manager: WorkflowManager & { emit: (event: string, payload?: unknown) => void };
}> {
	const calls: string[] = [];
	const notices: string[] = [];
	let component: Component | undefined;
	const ui = {
		notify: (message: string) => notices.push(message),
		custom: <T>(factory: (...args: unknown[]) => Component | Promise<Component>) => {
			const tui = {
				requestRender: () => {},
				terminal: variant.rows === undefined ? undefined : { rows: variant.rows, columns: 120 },
			};
			const theme = {
				fg: (_name: string, text: string) => text,
				bg: (_name: string, text: string) => text,
				bold: (text: string) => text,
				italic: (text: string) => text,
				underline: (text: string) => text,
				inverse: (text: string) => text,
				strikethrough: (text: string) => text,
			};
			return Promise.resolve(factory(tui, theme, {}, () => {})).then((value) => {
				component = value;
				return undefined as unknown as T;
			});
		},
	} as unknown as ExtensionUIContext;
	const manager = fixtureManager(calls, variant.manager) as WorkflowManager & {
		emit: (event: string, payload?: unknown) => void;
	};
	openWorkflowNavigator({} as ExtensionAPI, manager, ui, {
		storage: fixtureStorage(calls, variant.storage),
		...variant.options,
	}).catch(() => {});
	await Promise.resolve();
	await Promise.resolve();
	assert.ok(component);
	(component as { focused?: boolean }).focused = variant.focused;
	return { component, calls, notices, manager };
}

/** Deterministic xorshift so a failure replays exactly. */
function prng(seed: number): () => number {
	let state = seed >>> 0 || 1;
	return () => {
		state ^= state << 13;
		state >>>= 0;
		state ^= state >>> 17;
		state ^= state << 5;
		state >>>= 0;
		return state / 0x1_0000_0000;
	};
}

const VARIANTS: Variant[] = [
	{ rows: 24, manager: "ok", storage: "full", options: { cwd: "/project" }, focused: true },
	{ rows: 10, manager: "refusing", storage: "refusing", options: {}, focused: false },
	{
		rows: 60,
		manager: "throwing",
		storage: "throwing",
		options: { anchor: "right-center", getCwd: () => "/x" },
		focused: true,
	},
	{ rows: undefined, manager: "sparse", storage: "none", options: {}, focused: false },
	{ rows: 8, manager: "sparse", storage: "full", options: { getStorage: () => undefined }, focused: true },
	{ rows: 30, manager: "ok", storage: "full", options: { getManager: () => ({}) as WorkflowManager }, focused: false },
];

const DOWNS = ["\x1b[B", "\x1b[B", "\x1b[B"];

/** Descend runs -> phases -> agents -> detail along a random path so deep views get most of the steps. */
function descend(component: Component, next: () => number): void {
	for (let level = 0; level < 4; level++) {
		for (let i = Math.floor(next() * 4); i > 0; i--) component.handleInput?.(DOWNS[0] ?? "j");
		component.handleInput?.("\r");
	}
}

test("seeded random walks over every key render every view at every width without throwing", async () => {
	vi.useFakeTimers();
	const names = [...Object.values(KEYS), ...CHARS];
	for (const [index, variant] of VARIANTS.entries()) {
		const opened = await open(variant);
		const { component } = opened;
		const emit = opened.manager.emit as unknown as (event: string, payload?: unknown) => void;
		const next = prng(index + 1);
		for (let episode = 0; episode < 60; episode++) {
			for (let i = 0; i < 5; i++) component.handleInput?.("\x1b");
			descend(component, next);
			for (let step = 0; step < 40; step++) {
				const key = names[Math.floor(next() * names.length)] ?? "j";
				component.handleInput?.(key);
				if (step % 7 === 0) {
					emit("agentHistory", { runId: `run-${Math.floor(next() * 3)}`, agentId: 1 + Math.floor(next() * 6) });
					vi.advanceTimersByTime(130);
				}
				if (step % 11 === 0) emit(["agentEnd", "agentStart", "complete", "error", "log"][step % 5] ?? "log");
				const width = WIDTHS[Math.floor(next() * WIDTHS.length)] ?? 80;
				assert.ok(Array.isArray(component.render(width)));
			}
		}
		(component as { dispose?: () => void }).dispose?.();
	}
});
