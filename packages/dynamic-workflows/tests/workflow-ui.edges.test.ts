/**
 * Coverage for the `/workflows` navigator paths the main suites leave out: the render cache, input
 * sanitising, corrupt-record tolerance in the model, the state machine's guard rails, edge renders and the
 * overlay's action handlers.
 */

import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { afterEach, describe, it, vi } from "vitest";
import type { WorkflowSnapshot } from "../src/display.js";
import type { PersistedRunState } from "../src/run-persistence.js";
import type { WorkflowManager } from "../src/workflow-manager.js";
import type { SavedWorkflow, WorkflowStorage } from "../src/workflow-saved.js";
import {
	NavigatorModel,
	NavigatorState,
	NavigatorTextRenderCache,
	openWorkflowNavigator,
	renderNavigator,
	safeInputText,
} from "../src/workflow-ui.js";

type Manager = Pick<WorkflowManager, "listRuns" | "getRun">;

function saved(name: string, extra: Partial<SavedWorkflow> = {}): SavedWorkflow {
	return {
		name,
		description: `${name} description`,
		script: `// ${name}`,
		location: "project",
		source: "project",
		path: `/saved/${name}.json`,
		savedAt: "2026-01-01T00:00:00.000Z",
		...extra,
	} as SavedWorkflow;
}

function snap(partial: Record<string, unknown> = {}): WorkflowSnapshot {
	return {
		name: "wf",
		phases: [],
		logs: [],
		agents: [],
		agentCount: 0,
		runningCount: 0,
		doneCount: 0,
		errorCount: 0,
		...partial,
	} as unknown as WorkflowSnapshot;
}

function manager(opts: {
	runs?: Record<string, unknown>[];
	live?: Record<string, { snapshot: WorkflowSnapshot; status: string }>;
}): Manager {
	return {
		listRuns: () => (opts.runs ?? []) as unknown as PersistedRunState[],
		getRun: (id: string) => opts.live?.[id] as never,
	};
}

const runRow = (runId: string, extra: Record<string, unknown> = {}) => ({
	runId,
	workflowName: runId,
	status: "completed",
	phases: [],
	agents: [],
	logs: [],
	...extra,
});

describe("NavigatorTextRenderCache", () => {
	it("refuses oversized entries, replaces repeated keys and evicts the oldest past the caps", () => {
		const cache = new NavigatorTextRenderCache();
		assert.deepEqual(cache.set("huge", ["x"], 5_000_000), ["x"]);
		assert.equal(cache.get("huge"), undefined);

		cache.set("k", ["a"], 10);
		cache.set("k", ["b"], 20);
		assert.deepEqual(cache.get("k"), ["b"]);

		for (let i = 0; i < 100; i++) cache.set(`e${i}`, [String(i)], 1);
		assert.equal(cache.get("k"), undefined, "the oldest entry fell out past 96 entries");
		assert.deepEqual(cache.get("e99"), ["99"]);

		const heavy = new NavigatorTextRenderCache();
		heavy.set("a", ["a"], 3_000_000);
		heavy.set("b", ["b"], 3_000_000);
		assert.equal(heavy.get("a"), undefined, "weight cap evicts the oldest");
		assert.deepEqual(heavy.get("b"), ["b"]);
	});

	it("stringifies results once and degrades for unserializable ones", () => {
		const cache = new NavigatorTextRenderCache();
		const plain = { a: 1 };
		assert.equal(cache.stringify(plain), JSON.stringify(plain, null, 2));
		assert.equal(cache.stringify(plain), JSON.stringify(plain, null, 2), "second call hits the cache");
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		assert.equal(cache.stringify(circular), "[object Object]");
		assert.equal(cache.stringify({ toJSON: () => undefined }), "[object Object]");
	});
});

describe("safeInputText", () => {
	it("keeps text and drops every kind of control sequence", () => {
		assert.equal(safeInputText("plain ünï"), "plain ünï");
		assert.equal(safeInputText("a\x1b[31mb\x1b[0mc"), "abc");
		assert.equal(safeInputText("a\x1b]0;title\x07b"), "ab");
		assert.equal(safeInputText("a\x1b]0;title\x1b\\b"), "ab");
		assert.equal(safeInputText("a\x1b]0;unterminated"), "a");
		assert.equal(safeInputText("a\x1bxb"), "axb", "a bare ESC is dropped, the next char is text");
		assert.equal(safeInputText("a\x1b\\b"), "ab", "a stray string terminator is dropped");
		assert.equal(safeInputText("end\x1b"), "end");
		assert.equal(safeInputText("a\x7fb\x01c\u0085d\u200be"), "abcde");
	});
});

describe("NavigatorState input editing", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("backspaces by grapheme, and by code point when Intl.Segmenter is missing", () => {
		const model = new NavigatorModel(manager({ runs: [runRow("a")] }));
		const state = new NavigatorState();
		state.beginFilter();
		state.appendInput("abe\u0301");
		state.backspaceInput();
		assert.equal(state.draft, "ab");
		state.appendInput("e\u0301");
		const original = Intl.Segmenter;
		(Intl as { Segmenter?: unknown }).Segmenter = undefined;
		try {
			state.backspaceInput();
			assert.equal(state.draft, "abe", "only the combining mark goes without a segmenter");
		} finally {
			(Intl as { Segmenter?: unknown }).Segmenter = original;
		}
		state.cancelInput();
		state.appendInput("ignored");
		state.backspaceInput();
		assert.equal(state.draft, "", "edits outside a text mode are ignored");
		assert.equal(state.applyFilter(model).filter, "");
	});
});

describe("NavigatorModel", () => {
	it("shares one persisted read across nested render frames", () => {
		let reads = 0;
		const model = new NavigatorModel({
			listRuns: () => {
				reads++;
				return [runRow("a")] as unknown as PersistedRunState[];
			},
			getRun: () => undefined,
		});
		model.withRenderFrame(() => {
			model.withRenderFrame(() => model.runName("a"));
			model.runStatus("a");
			model.phases("a");
			model.runs();
		});
		assert.equal(reads, 1, "every lookup inside the frame shares one read");
		assert.equal(model.runName("a"), "a");
	});

	it("tolerates corrupt live snapshots and coerces missing labels", () => {
		const live = { status: "running", snapshot: snap({ agents: "nope", phases: "nope" }) };
		const model = new NavigatorModel(manager({ runs: [runRow("a")], live: { a: live } }));
		assert.equal(model.runs()[0]?.total, 0);
		assert.deepEqual(model.phases("a"), []);
		assert.deepEqual(model.agents("a", "x"), []);
		assert.equal(model.agentsByPhase("a").size, 0);

		const unlabeled = new NavigatorModel(
			manager({
				runs: [runRow("b", { agents: [{ id: 1, status: "done" }], phases: ["P"] })],
			}),
		);
		assert.equal(unlabeled.agents("b", "(no phase)")[0]?.label, "");
	});

	it("reports missing storage and boolean delete results", () => {
		const none = new NavigatorModel(manager({}));
		const target = saved("w");
		assert.deepEqual(none.deleteSaved(target), {
			ok: false,
			code: "io-error",
			message: "Saving is not available (no storage).",
		});
		assert.equal(none.renameSaved(target, "x").ok, false);
		const storage = { list: () => [], delete: vi.fn(() => false), rename: vi.fn() } as never;
		const model = new NavigatorModel(manager({}), storage);
		assert.deepEqual(model.deleteSaved(target), {
			ok: false,
			code: "missing",
			message: "Saved workflow no longer exists.",
		});
		(storage as { delete: () => boolean }).delete = () => true;
		assert.deepEqual(model.deleteSaved(target), { ok: true });
	});
});

describe("NavigatorState guard rails", () => {
	function fixture() {
		const storage = {
			list: () => [saved("alpha"), saved("beta")],
			delete: () => ({ ok: true }),
			rename: () => ({ ok: true }),
		} as never;
		const model = new NavigatorModel(
			manager({
				runs: [runRow("r1", { phases: ["P"], agents: [{ id: 1, label: "a", status: "done", phase: "P" }] })],
			}),
			storage,
		);
		return { model, state: new NavigatorState(), snapshot: () => model.visible("") };
	}

	it("exposes depth and ignores reconcile, pager and tail outside their views", () => {
		const { model, state, snapshot } = fixture();
		assert.equal(state.depth, 1);
		assert.equal(state.itemKindAt(model, 99), "run");
		assert.equal(state.itemKindAt(model, 1), "saved");
		state.noteManagerEvent(snapshot());
		assert.equal(state.openPager(), false);
		assert.equal(state.togglePager(), false);
		assert.equal(state.toggleTail(), false);
		assert.equal(state.drill(model, snapshot()), true);
		assert.equal(state.depth, 2);
		state.reconcile(snapshot());
		assert.equal(state.beginConfirmation("pause", { kind: "run", runId: "r1" }, snapshot()), true);
		assert.equal(
			state.beginConfirmation("stop", { kind: "run", runId: "r1" }, snapshot()),
			false,
			"already confirming",
		);
		state.cancelConfirmation();
		state.beginFilter();
		assert.equal(state.mode, "browse", "filtering is a runs-view feature");
	});

	it("moves and pages through the runs list from a stale selection", () => {
		const { model, state, snapshot } = fixture();
		state.moveRuns(1, snapshot());
		assert.equal(state.cursor, 1);
		state.move(1, 3, snapshot());
		assert.equal(state.cursor, 2);
		state.movePage(-1, 3, snapshot());
		assert.equal(state.cursor, 1);
		state.jump("end", 3, snapshot());
		assert.equal(state.cursor, 2);
		state.jump("start", 3, snapshot());
		assert.equal(state.cursor, 0);
		state.move(1, 0, snapshot());
		void model;
	});

	it("starts from the cursor when the selected identity is gone", () => {
		const { state } = fixture();
		const empty = { filter: "", items: [] };
		state.moveRuns(1, empty);
		assert.equal(state.cursor, 0);
		const other = {
			filter: "",
			items: [
				{ kind: "run", identity: { kind: "run", runId: "x" }, row: {} },
				{ kind: "run", identity: { kind: "run", runId: "y" }, row: {} },
			],
		} as never;
		state.moveRuns(1, other);
		assert.equal(state.cursor, 1);
	});

	it("handles Esc inside a text mode before any other navigation", () => {
		const { state, model } = fixture();
		state.beginFilter();
		state.appendInput("zz");
		assert.equal(state.back(), true);
		assert.equal(state.mode, "browse");
		assert.equal(state.filter, "");
		state.beginFilter();
		state.appendInput("r1");
		state.applyFilter(model);
		assert.equal(state.back(), true, "Esc clears an applied filter first");
		assert.equal(state.back(), false, "then the top level closes");
	});

	it("finds the active run and saved rows only where they apply", () => {
		const { model, state, snapshot } = fixture();
		assert.equal(state.activeSaved(snapshot(), model.saved()), undefined, "cursor is on a run");
		state.moveRuns(1, snapshot());
		assert.equal(state.activeSaved(snapshot(), model.saved())?.name, "alpha");
		state.drill(model, snapshot());
		assert.equal(state.kind, "savedDetail");
		assert.equal(state.activeSaved(snapshot(), model.saved())?.name, "alpha");
		assert.equal(state.activeSaved(snapshot(), []), undefined, "the saved row vanished");
		assert.equal(state.drill(model, snapshot()), false, "nothing below a saved detail");
		assert.equal(state.activeRunId(model, snapshot()), undefined);

		const second = fixture();
		second.state.drill(second.model, second.snapshot());
		second.state.drill(second.model, second.snapshot());
		assert.equal(second.state.kind, "agents");
		assert.equal(second.state.activeSaved(second.snapshot(), second.model.saved()), undefined);
		second.state.drill(second.model, second.snapshot());
		assert.equal(second.state.kind, "detail");
		assert.equal(second.state.drill(second.model, second.snapshot()), false);
	});

	it("takes a rename only in rename mode and re-points every frame that referenced the old identity", () => {
		const { model, state, snapshot } = fixture();
		assert.equal(state.takeRename(), undefined);
		state.moveRuns(1, snapshot());
		const original = model.saved()[0] as SavedWorkflow;
		state.beginRename(original);
		state.appendInput("renamed");
		const taken = state.takeRename();
		assert.equal(taken?.name, "alpharenamed");
		assert.equal(state.takeRename(), undefined, "consumed");

		const renamed = saved("alpha-2");
		state.replaceSavedIdentity(taken?.target as never, renamed);
		state.drill(model, snapshot());
		const before = state.activeSaved(snapshot(), model.saved());
		assert.ok(before === undefined || before.name === "alpha");
		const identity = {
			kind: "saved",
			path: original.path,
			source: original.source,
			name: original.name,
			revision: "r",
		} as never;
		state.replaceSavedIdentity(identity, renamed);
		assert.equal(state.savedName, "alpha", "an unrelated identity leaves the frame alone");
		const fresh = fixture();
		fresh.state.moveRuns(1, fresh.snapshot());
		const current = fresh.state.currentItem(fresh.snapshot());
		fresh.state.drill(fresh.model, fresh.snapshot());
		fresh.state.replaceSavedIdentity(current?.identity as never, saved("alpha-renamed"));
		assert.equal(fresh.state.savedName, "alpha-renamed", "the open detail frame follows the rename");
	});

	it("only confirms an action that is still the one that was requested", () => {
		const { model, state, snapshot } = fixture();
		const target = { kind: "run", runId: "r1" } as const;
		assert.equal(state.confirm("stop", snapshot()), undefined, "nothing pending");

		state.beginConfirmation("stop", target, snapshot());
		assert.equal(state.confirm("pause", snapshot()), undefined, "a different action");

		state.beginConfirmation("stop", target, snapshot());
		state.drill(model, snapshot());
		assert.equal(state.confirm("stop", snapshot()), undefined, "the view changed");
		assert.equal(state.kind, "phases");

		state.beginConfirmation("stop", target, snapshot());
		assert.deepEqual(state.confirm("stop", snapshot()), target, "a drilled view stays bound to its run");
		state.beginConfirmation("stop", { kind: "run", runId: "other" }, snapshot());
		assert.equal(state.confirm("stop", snapshot()), undefined, "another run's confirmation is refused");
		state.back();

		state.beginConfirmation("stop", target, snapshot());
		assert.deepEqual(state.confirm("stop", snapshot()), target);
		state.beginConfirmation("stop", { kind: "run", runId: "ghost" }, snapshot());
		assert.equal(state.confirm("stop", snapshot()), undefined, "the row is no longer the target");

		state.moveRuns(1, snapshot());
		const row = state.currentItem(snapshot());
		assert.equal(row?.kind, "saved");
		state.drill(model, snapshot());
		const identity = row?.identity as never;
		state.beginConfirmation("deleteSaved", identity, snapshot());
		assert.deepEqual(state.confirm("deleteSaved", snapshot()), identity);
		state.beginConfirmation("deleteSaved", { kind: "run", runId: "r1" }, snapshot());
		assert.equal(state.confirm("deleteSaved", snapshot()), undefined);
	});
});

// ─── Rendering ────────────────────────────────────────────────────────────────

const agentRow = (id: number, extra: Record<string, unknown> = {}) => ({
	id,
	label: `agent-${id}`,
	status: "done",
	phase: "P",
	prompt: "do the thing",
	...extra,
});

/** A manager serving one live run `r1` whose snapshot the test can swap. */
function liveManager(initial: WorkflowSnapshot, status = "running") {
	const state = { snapshot: initial };
	const mgr: Manager = {
		listRuns: () => [runRow("r1", { status }) as unknown as PersistedRunState],
		getRun: () => ({ snapshot: state.snapshot, status }) as never,
	};
	return { state, mgr };
}

function render(model: NavigatorModel, state: NavigatorState, width = 100, rows = 30): string {
	return renderNavigator(state, model, width, undefined, rows).join("\n");
}

function drillTo(model: NavigatorModel, state: NavigatorState, depth: number) {
	for (let i = 0; i < depth; i++) assert.equal(state.drill(model), true);
}

describe("renderNavigator list and phase views", () => {
	it("scrolls a long list even when the cursor is out of range", () => {
		const runs = Array.from({ length: 30 }, (_, i) => runRow(`run-${i}`));
		const model = new NavigatorModel(manager({ runs }));
		for (const cursor of [-5, 12, 500]) {
			const state = new NavigatorState();
			state.cursor = cursor;
			assert.match(render(model, state, 100, 12), /Workflows/);
		}
	});

	it("renders a run with no phases and with a stale drilled phase", () => {
		const { state, mgr } = liveManager(snap({ phases: ["P"], agents: [agentRow(1)] }));
		const model = new NavigatorModel(mgr);
		const nav = new NavigatorState();
		drillTo(model, nav, 2);
		state.snapshot = snap({ phases: ["Other"], agents: [agentRow(1, { phase: "Other" })] });
		assert.match(render(model, nav), /Other · 1 agent/, "falls back to the first phase");
		state.snapshot = snap();
		assert.match(render(model, nav), /\(none\) · 0 agents/);
		const phases = new NavigatorState();
		drillTo(model, phases, 1);
		assert.match(render(model, phases), /\(none\) · 0 agents/);
		assert.match(renderNavigator(phases, model, 20, undefined, 30).join("\n"), /Phases/, "narrow single pane");
		assert.match(renderNavigator(nav, model, 20, undefined, 30).join("\n"), /\(none\)/);
	});

	it("formats token counts across the compact ranges", () => {
		const tok = (total: number, cacheRead = 0) => ({
			tokenUsage: { input: total, output: 0, total, cacheRead, cacheWrite: 0 },
		});
		const agents = [
			agentRow(1, tok(842)),
			agentRow(2, tok(1000)),
			agentRow(3, tok(35_700)),
			agentRow(4, tok(150_000)),
			agentRow(5, tok(1_300_000)),
			agentRow(6, tok(2_000_000)),
			agentRow(7, { tokenUsage: { input: 0, output: 0, total: 5000, cacheRead: 5000, cacheWrite: 0 } }),
		];
		const { mgr } = liveManager(snap({ phases: ["P"], agents }));
		const model = new NavigatorModel(mgr);
		const nav = new NavigatorState();
		drillTo(model, nav, 2);
		const out = render(model, nav, 160, 40);
		for (const expected of ["842 tok", "1k tok", "35.7k tok", "150k tok", "1.3M tok", "2M tok", "0 tok"]) {
			assert.ok(out.includes(expected), `${expected} in\n${out}`);
		}
	});
});

describe("renderNavigator agent detail", () => {
	function detail(agent: Record<string, unknown>, pager: boolean, mutate?: (s: WorkflowSnapshot) => void) {
		const { state, mgr } = liveManager(snap({ phases: ["P"], agents: [agentRow(1, agent)] }));
		const model = new NavigatorModel(mgr);
		const nav = new NavigatorState();
		drillTo(model, nav, 3);
		if (pager) nav.openPager();
		mutate?.(state.snapshot);
		return { model, nav, text: () => render(model, nav, 100, 40) };
	}

	it("shows a placeholder when the agent disappeared", () => {
		const gone = liveManager(snap({ phases: ["P"], agents: [agentRow(1)] }));
		const model = new NavigatorModel(gone.mgr);
		const nav = new NavigatorState();
		drillTo(model, nav, 3);
		assert.match(render(model, nav), /agent-1/);
		gone.state.snapshot = snap({ phases: ["P"], agents: [] });
		assert.match(render(model, nav), /^agent$/m);
	});

	it("renders status, model, errors and recent activity for an active agent", () => {
		const history = [
			{ role: "assistant", kind: "text", text: "one" },
			{ role: "assistant", kind: "text", text: "line1\nline2\nline3\nline4\nline5\nline6" },
			{ role: "tool", kind: "toolResult", toolName: "bash", text: "ok" },
		];
		const long = Array.from({ length: 9 }, (_, i) => `prompt line ${i}`).join("\n\n");
		const { text } = detail(
			{
				status: "running",
				model: "prov/model-x",
				error: "boom",
				errorCode: "E_X",
				recoverable: true,
				prompt: long,
				history,
			},
			false,
		);
		const out = text();
		for (const expected of [
			"Status: running",
			"Model: model-x",
			"Error: boom",
			"(recoverable)",
			"prompt continues in pager",
			"event continues in pager",
		]) {
			assert.ok(out.includes(expected), `${expected} in\n${out}`);
		}
	});

	it("handles a status-less agent and one that has produced no events yet", () => {
		const { text } = detail({ status: undefined, prompt: undefined }, false);
		assert.match(text(), /Waiting for the first agent event/);
		const pager = detail({ status: undefined, prompt: undefined, model: "plain", errorCode: "E" }, true);
		assert.match(pager.text(), /Model: plain/);
		assert.doesNotMatch(pager.text(), /recoverable/);
	});

	it("renders every kind of result", () => {
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		for (const result of [circular, { toJSON: () => undefined }, 42, { ok: true }]) {
			const { text } = detail({ result }, false);
			assert.match(text(), /Result:/);
		}
		const pending = detail({ status: "done", result: undefined, resultPreview: undefined }, false);
		assert.match(pending.text(), /\(none\)/);
	});

	it("renders legacy and modern tool history", () => {
		const history = [
			{ role: "assistant", kind: "toolCall", toolName: "edit", text: '{"path":"a.ts","edits":[]}' },
			{ role: "assistant", kind: "toolCall", toolName: "edit", text: "{not json" },
			{ role: "assistant", kind: "toolCall", toolName: "edit", text: '{"nope":1}' },
			{ role: "assistant", kind: "toolCall", toolName: "write", text: '{"path":"a.ts","content":"const a = 1"}' },
			{ role: "assistant", kind: "toolCall", toolName: "write", text: '{"path":"a.ts"}' },
			{ role: "assistant", kind: "toolCall", toolName: "write", text: "{not json" },
			{ role: "assistant", kind: "toolCall", toolName: "write", path: "b.unknownext", text: "body" },
			{ role: "assistant", kind: "toolCall", toolName: "read", text: '{"path":"a.ts"}' },
			{ role: "tool", kind: "toolResult", toolName: "read", text: "const a = 1" },
			{ role: "assistant", kind: "toolCall", toolName: "read", text: '{"path":7}' },
			{ role: "tool", kind: "toolResult", toolName: "read", text: "x" },
			{ role: "assistant", kind: "toolCall", toolName: "read", text: "{bad" },
			{ role: "tool", kind: "toolResult", toolName: "read", text: "y" },
			{ role: "tool", kind: "toolResult", toolName: "read", text: "no call before it" },
			null,
			"primitive",
		];
		const { nav, model } = detail({ history }, true);
		const out = render(model, nav, 100, 200);
		assert.match(out, /assistant tool edit: a\.ts/);
		assert.match(out, /assistant tool write: a\.ts/);
		assert.match(out, /tool read:/);
		assert.match(out, /History:/);
	});

	it("renders a saved workflow that vanished", () => {
		const storage = { list: () => [saved("a")], delete: vi.fn(), rename: vi.fn() } as never;
		const model = new NavigatorModel(manager({}), storage);
		const nav = new NavigatorState();
		nav.drill(model);
		assert.match(render(model, nav), /^a$/m);
		const empty = new NavigatorModel(manager({}), { list: () => [], delete: vi.fn(), rename: vi.fn() } as never);
		assert.match(render(empty, nav), /^saved workflow$/m);
	});
});

// ─── The overlay component ────────────────────────────────────────────────────

const theme = {
	fg: (_n: string, t: string) => t,
	bg: (_n: string, t: string) => t,
	bold: (t: string) => t,
	italic: (t: string) => t,
	underline: (t: string) => t,
	inverse: (t: string) => t,
	strikethrough: (t: string) => t,
};

interface Overlay {
	component: Component & { dispose?(): void; focused?: boolean };
	notices: Array<{ message: string; type?: string }>;
	renders: () => number;
	mgr: Record<string, any>;
	commands: Array<{ name: string; handler: (args: string, ctx: unknown) => Promise<void> | void }>;
	closed: () => boolean;
	sendMessage: ReturnType<typeof vi.fn>;
}

async function open(options: {
	runs?: Record<string, unknown>[];
	live?: Record<string, unknown>;
	storage?: Partial<WorkflowStorage> | undefined;
	existingCommands?: string[];
	registerThrows?: boolean;
	opts?: Record<string, unknown>;
	mgrExtras?: Record<string, unknown>;
}): Promise<Overlay> {
	const notices: Array<{ message: string; type?: string }> = [];
	let component: Overlay["component"] | undefined;
	let renders = 0;
	let closed = false;
	const listeners = new Map<string, Array<(...a: unknown[]) => void>>();
	const mgr: Record<string, any> = {
		on: (e: string, h: () => void) => listeners.set(e, [...(listeners.get(e) ?? []), h]),
		off: (e: string, h: () => void) =>
			listeners.set(
				e,
				(listeners.get(e) ?? []).filter((x) => x !== h),
			),
		emit: (e: string, p?: unknown) => {
			for (const h of listeners.get(e) ?? []) h(p);
		},
		listRuns: () => options.runs ?? [],
		getRun: (id: string) => (options.live as Record<string, unknown> | undefined)?.[id],
		...options.mgrExtras,
	};
	const ui = {
		notify: (message: string, type?: string) => notices.push({ message, type }),
		custom: (factory: (...a: unknown[]) => Component) => {
			const tui = { requestRender: () => renders++, terminal: { rows: 30, columns: 120 } };
			return Promise.resolve(
				factory(tui, theme, {}, () => {
					closed = true;
				}),
			).then((value) => {
				component = value as Overlay["component"];
			});
		},
	} as unknown as ExtensionUIContext;
	const commands: Overlay["commands"] = [];
	const sendMessage = vi.fn();
	const pi = {
		getCommands: () =>
			[...(options.existingCommands ?? []), ...commands.map((c) => ({ name: c.name }))].map((x) =>
				typeof x === "string" ? { name: x } : x,
			),
		registerCommand: (name: string, spec: { handler: Overlay["commands"][number]["handler"] }) => {
			if (options.registerThrows) throw new Error("registration refused");
			commands.push({ name, handler: spec.handler });
		},
		sendMessage,
	} as unknown as ExtensionAPI;
	void openWorkflowNavigator(pi, mgr as unknown as WorkflowManager, ui, {
		storage: options.storage as never,
		...options.opts,
	}).catch(() => {});
	await Promise.resolve();
	await Promise.resolve();
	assert.ok(component);
	return { component, notices, renders: () => renders, mgr, commands, closed: () => closed, sendMessage };
}

const press = (o: Overlay, ...keys: string[]) => {
	for (const key of keys) o.component.handleInput?.(key);
};

describe("overlay chrome and history redraws", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("reports focus, survives invalidate and pads to any width", async () => {
		const o = await open({ runs: [runRow("r1")] });
		o.component.focused = true;
		assert.equal(o.component.focused, true);
		assert.equal(o.component.invalidate(), undefined);
		for (const width of [8, 14, 40, 120]) assert.ok(o.component.render(width).length > 2);
	});

	it("coalesces matching history events and drops a redraw whose target is no longer open", async () => {
		vi.useFakeTimers();
		const snapshot = snap({ phases: ["P"], agents: [agentRow(1), agentRow(2)] });
		const o = await open({
			runs: [runRow("r1", { status: "running" })],
			live: { r1: { snapshot, status: "running" } },
		});
		press(o, "\r", "\r", "\r");
		const before = o.renders();
		o.mgr.emit("agentHistory", { runId: "r1", agentId: 1 });
		o.mgr.emit("agentHistory", { runId: "r1", agentId: 1 });
		o.mgr.emit("agentHistory", { runId: "other", agentId: 1 });
		o.mgr.emit("agentHistory", { runId: "r1", agentId: 2 });
		o.mgr.emit("agentHistory", { runId: "r1" });
		vi.advanceTimersByTime(130);
		assert.equal(o.renders(), before + 1, "one trailing redraw for the coalesced events");

		o.mgr.emit("agentHistory", { runId: "r1", agentId: 1 });
		press(o, "\x1b", "\x1b");
		const mid = o.renders();
		vi.advanceTimersByTime(130);
		assert.equal(o.renders(), mid, "the open view moved on: no stale redraw");

		press(o, "\r", "\r");
		o.mgr.emit("agentHistory", { runId: "r1", agentId: 1 });
		o.component.dispose?.();
		const after = o.renders();
		vi.advanceTimersByTime(500);
		assert.equal(o.renders(), after, "dispose cancels the pending redraw");
	});
});

describe("overlay lifecycle actions", () => {
	function lifecycle(status: string, extras: Record<string, unknown> = {}) {
		return open({
			runs: [runRow("r1", { status, script: "export const meta = {}", workflowName: "" })],
			mgrExtras: extras,
		});
	}

	it("confirms pause and stop, reporting what the manager did", async () => {
		const pause = vi.fn(() => false);
		const stop = vi.fn(() => true);
		const o = await lifecycle("running", { pause, stop });
		press(o, "p", "p");
		assert.deepEqual(o.notices.pop(), { message: "Cannot pause r1", type: "info" });
		pause.mockReturnValue(true);
		press(o, "p", "p");
		assert.equal(o.notices.pop()?.message, "Paused r1");
		press(o, "x", "x");
		assert.equal(o.notices.pop()?.message, "Stopped r1");
		stop.mockReturnValue(false);
		press(o, "x", "x");
		assert.equal(o.notices.pop()?.message, "Cannot stop r1");
	});

	it("refuses to pause or stop a run in the wrong state", async () => {
		const o = await lifecycle("completed", { pause: vi.fn(), stop: vi.fn() });
		press(o, "p", "p");
		assert.equal(o.notices.pop()?.message, "Cannot pause r1");
		press(o, "x", "x");
		assert.equal(o.notices.pop()?.message, "Cannot stop r1");
	});

	it("does nothing when the run vanished between the two key presses", async () => {
		const scenario = async (limit: number) => {
			let calls = 0;
			const o = await open({ runs: [] });
			o.mgr.stop = vi.fn();
			o.mgr.listRuns = () => {
				calls++;
				return calls > limit ? [] : [runRow("r1", { status: "running" })];
			};
			press(o, "x", "x");
			return { calls, o };
		};
		const probe = await scenario(Number.POSITIVE_INFINITY);
		assert.equal(probe.o.mgr.stop.mock.calls.length, 1);
		const { o } = await scenario(probe.calls - 1);
		assert.equal(o.mgr.stop.mock.calls.length, 0);
		assert.equal(o.notices.length, 0);
	});

	it("surfaces a non-Error failure from the manager", async () => {
		const o = await lifecycle("running", {
			stop: () => {
				throw "kaboom";
			},
		});
		press(o, "x", "x");
		assert.equal(o.notices.pop()?.message, "Workflow action failed: kaboom");
	});

	it("restarts with a default name, and reports a non-Error failure", async () => {
		const start = vi.fn(() => ({ runId: "new-1" }));
		const o = await lifecycle("completed", { startInBackground: start });
		press(o, "r");
		assert.equal(o.notices.pop()?.message, "Restarted workflow as new-1");
		start.mockImplementation(() => {
			throw "no capacity";
		});
		press(o, "r");
		assert.equal(o.notices.pop()?.message, "Failed to restart workflow: no capacity");
	});
});

describe("overlay saving", () => {
	const source = [runRow("r1", { status: "completed", script: "export const meta = {}", workflowName: "" })];

	it("needs storage, a free command name and a working save", async () => {
		const noStorage = await open({ runs: source });
		press(noStorage, "s");
		assert.equal(noStorage.notices.pop()?.message, "Saving is not available (no storage)");

		const storage = { save: vi.fn(() => saved("workflow")), load: vi.fn(() => saved("workflow")), list: () => [] };
		const taken = await open({ runs: source, storage, existingCommands: ["workflow"] });
		press(taken, "s");
		assert.match(taken.notices.pop()?.message ?? "", /already provided by Pi/);
		assert.equal(storage.save.mock.calls.length, 0);

		const throwing = await open({
			runs: source,
			storage: {
				...storage,
				save: () => {
					throw "disk full";
				},
			},
		});
		press(throwing, "s");
		assert.deepEqual(throwing.notices.pop(), { message: "disk full", type: "error" });
	});

	it("registers the saved command with live defaults and runs it through the manager", async () => {
		const start = vi.fn(() => ({ runId: "bg-1" }));
		const storage = { save: vi.fn(() => saved("workflow")), load: vi.fn(() => saved("workflow")), list: () => [] };
		const o = await open({ runs: source, storage, mgrExtras: { startInBackground: start } });
		press(o, "s");
		assert.equal(o.notices.pop()?.message, "Saved /workflow");
		const command = o.commands[0];
		assert.ok(command);
		const notify = vi.fn();
		await command.handler("", { ui: { notify, setStatus: vi.fn() }, mode: "tui" });
		assert.equal(start.mock.calls.length, 1);
	});

	it("runs a saved command without a manager from the configured or the process directory", async () => {
		const script = "export const meta = { name: 'inline', description: 'inline' }\nreturn { report: 'inline ok' }";
		for (const opts of [{ getManager: () => undefined, cwd: tmpdir() }, { getManager: () => undefined }]) {
			const storage = {
				save: vi.fn(() => saved("workflow", { script })),
				load: vi.fn(() => saved("workflow", { script })),
				list: () => [],
			};
			const o = await open({ runs: source, storage, opts });
			press(o, "s");
			const command = o.commands[0];
			assert.ok(command);
			const notify = vi.fn();
			await command.handler("", { ui: { notify, setStatus: vi.fn() }, mode: "tui" });
			assert.equal(o.sendMessage.mock.calls[0]?.[0]?.content, "inline ok", JSON.stringify(notify.mock.calls));
		}
	});

	it("reports a command registration that fails after the save", async () => {
		const storage = { save: vi.fn(() => saved("workflow")), load: vi.fn(), list: () => [] };
		const o = await open({ runs: source, storage, registerThrows: true });
		press(o, "s");
		assert.deepEqual(o.notices.pop(), { message: "Saved /workflow, but registration refused", type: "error" });
	});
});

describe("overlay saved workflows", () => {
	const alpha = saved("alpha");
	function savedOverlay(extra: Record<string, unknown> = {}) {
		const store = { items: [alpha] as SavedWorkflow[] };
		const storage = {
			list: () => store.items,
			delete: vi.fn((_w: unknown) => ({ ok: true }) as never),
			rename: vi.fn((_w: SavedWorkflow, name: string) => ({ ok: true, workflow: saved(name) }) as never),
			load: vi.fn(() => alpha),
		};
		return { store, storage, open: () => open({ runs: [], storage, ...extra }) };
	}

	it("deletes from the list, from the detail view, and reports a refusal", async () => {
		const ctx = savedOverlay();
		const o = await ctx.open();
		press(o, "x", "x");
		assert.equal(o.notices.pop()?.message, "Deleted /alpha");

		press(o, "\r", "x", "x");
		assert.equal(o.notices.pop()?.message, "Deleted /alpha");

		ctx.storage.delete.mockReturnValue({ ok: false, code: "conflict", message: "changed on disk" } as never);
		press(o, "x", "x");
		assert.deepEqual(o.notices.pop(), { message: "changed on disk", type: "error" });
	});

	it("tells the user when the saved workflow disappeared before the confirming press", async () => {
		const run = async (limit: number) => {
			const ctx = savedOverlay();
			let calls = 0;
			ctx.storage.list = () => {
				calls++;
				return calls > limit ? [] : [alpha];
			};
			const o = await ctx.open();
			press(o, "x", "x");
			return { calls, o };
		};
		const probe = await run(Number.POSITIVE_INFINITY);
		const { o } = await run(probe.calls - 1);
		assert.equal(o.notices.pop()?.message, "Saved workflow no longer exists.");
	});

	it("ignores rename and delete keys when the opened saved workflow is gone", async () => {
		const ctx = savedOverlay();
		const o = await ctx.open();
		press(o, "\r");
		ctx.store.items = [];
		press(o, "r", "x");
		assert.equal(o.notices.length, 0);
	});

	it("renames through every outcome", async () => {
		const ctx = savedOverlay({ existingCommands: ["taken"] });
		const o = await ctx.open();
		const type = (text: string) => {
			press(o, "r");
			for (let i = 0; i < 12; i++) press(o, "\x7f");
			for (const ch of text) press(o, ch);
			press(o, "\r");
		};
		type("bad name");
		assert.match(o.notices.pop()?.message ?? "", /non-empty slash-command-safe name/);
		press(o, "\x1b");
		type("alpha");
		assert.equal(o.notices.pop()?.message, "Kept /alpha");
		type("taken");
		assert.match(o.notices.pop()?.message ?? "", /already provided by Pi/);
		ctx.storage.rename.mockReturnValueOnce({ ok: false, code: "conflict", message: "exists" } as never);
		type("beta");
		assert.equal(o.notices.pop()?.message, "exists");
		ctx.storage.rename.mockReturnValueOnce({ ok: true } as never);
		type("beta");
		assert.equal(o.notices.pop()?.message, "Rename did not return a saved workflow.");
		type("beta");
		assert.equal(o.notices.pop()?.message, "Renamed /alpha to /beta");
		const command = o.commands.find((c) => c.name === "beta");
		assert.ok(command, "the renamed workflow was registered as a command");
	});

	it("runs a renamed command without a manager", async () => {
		const script = "export const meta = { name: 'inline', description: 'inline' }\nreturn { report: 'renamed ok' }";
		for (const opts of [{ getManager: () => undefined, cwd: tmpdir() }, { getManager: () => undefined }]) {
			const ctx = savedOverlay({ opts });
			ctx.storage.rename = vi.fn(
				(_w: SavedWorkflow, name: string) => ({ ok: true, workflow: saved(name, { script }) }) as never,
			);
			ctx.storage.load = vi.fn(() => saved("zeta", { script })) as never;
			const o = await ctx.open();
			press(o, "r");
			for (let i = 0; i < 8; i++) press(o, "\x7f");
			for (const ch of "zeta") press(o, ch);
			press(o, "\r");
			const command = o.commands.find((c) => c.name === "zeta");
			assert.ok(command, JSON.stringify(o.notices));
			await command.handler("", { ui: { notify: vi.fn(), setStatus: vi.fn() }, mode: "tui" });
			assert.equal(o.sendMessage.mock.calls[0]?.[0]?.content, "renamed ok");
		}
	});

	it("reports a rename whose command registration fails, and a vanished target", async () => {
		const ctx = savedOverlay({ registerThrows: true });
		const o = await ctx.open();
		press(o, "r");
		for (const ch of "gamma") press(o, ch);
		press(o, "\r");
		assert.match(
			o.notices.pop()?.message ?? "",
			/Renamed \/alpha\w* to \/alpha\w*, but registration refused|Renamed \/alpha to \/alpha.*, but registration refused/,
		);

		const run = async (limit: number) => {
			const again = savedOverlay();
			let calls = 0;
			again.storage.list = () => {
				calls++;
				return calls > limit ? [] : [alpha];
			};
			const overlay = await again.open();
			press(overlay, "r");
			press(overlay, "\r");
			return { calls, overlay };
		};
		const probe = await run(Number.POSITIVE_INFINITY);
		const { overlay } = await run(probe.calls - 1);
		assert.equal(overlay.notices.pop()?.message, "Saved workflow no longer exists.");
	});
});
