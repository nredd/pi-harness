import assert from "node:assert/strict";
import {
	type AgentToolResult,
	createBashToolDefinition,
	createGrepToolDefinition,
	createReadToolDefinition,
	initTheme,
	type SessionEntry,
	ToolExecutionComponent,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { beforeEach, test } from "vitest";
import { createDefaultConfig, setConfig } from "../src/config.ts";
import {
	bindTranscriptSource,
	clearRenderedRows,
	type GroupingEvent,
	type GroupingEventName,
	memberOf,
	registerGroupingEvents,
	resetGrouping,
	seedHistoricalGroups,
} from "../src/grouping.ts";
import { planHistoricalGroups } from "../src/history.ts";
import { compactToolsResolver } from "../src/render/compact.ts";
import { foldSummary } from "../src/render/fold.ts";
import { currentRuntime } from "../src/runtime.ts";
import { clickAt } from "./test-helpers.ts";

initTheme("dark", false);

const cwd = process.cwd();
let repaints = 0;
const ui = {
	requestRender() {
		repaints++;
	},
} as unknown as TUI;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const handlers = new Map<GroupingEventName, (event: GroupingEvent) => void>();
registerGroupingEvents({
	on(event, handler) {
		handlers.set(event, handler);
	},
});
const emit = (type: GroupingEventName, event: GroupingEvent) => handlers.get(type)?.(event);
const define = (name: string, base: unknown = createReadToolDefinition(cwd)) =>
	compactToolsResolver(name, () => base as ToolRenderers);
const definitions: Record<string, ToolRenderers | undefined> = {
	read: define("read"),
	bash: define("bash", createBashToolDefinition(cwd)),
	grep: define("grep", createGrepToolDefinition(cwd)),
	sample_tool: define("sample_tool"),
};
const ok = (text = "1|line"): AgentToolResult<unknown> => ({ content: [{ type: "text", text }], details: {} });

beforeEach(() => {
	setConfig(createDefaultConfig());
	resetGrouping({ repaint: false });
	clearRenderedRows();
	currentRuntime().sessionManager = undefined;
});

/** One step of a turn: a short note, then the calls made under it. */
type Step = [tool: string, id: string][];

function argsOf(tool: string, id: string): Record<string, unknown> {
	if (tool === "bash") return { command: `run ${id}` };
	if (tool === "grep") return { pattern: id };
	return tool === "read" ? { path: `${id}.ts` } : { value: id };
}

function note(): void {
	emit("message_start", { message: { role: "assistant", content: [{ type: "text", text: "Next." }] } });
}

/** Draw a live call and settle it, or leave it running with `result` set to `"running"`. */
function call(tool: string, id: string, result: AgentToolResult<unknown> | "running" = ok(), isError = false) {
	const args = argsOf(tool, id);
	emit("tool_execution_start", { toolCallId: id, toolName: tool, args });
	const component = new ToolExecutionComponent(tool, id, args, {}, definitions[tool], ui, cwd);
	if (result !== "running") component.updateResult({ ...result, isError }, false);
	return component;
}

function liveStep(step: Step): ToolExecutionComponent[] {
	note();
	return step.map(([tool, id]) => call(tool, id));
}

/** The same turn as Pi saves it: a user prompt, then a note with its calls and their results per step. */
function savedTurn(steps: Step[], prompt = "go"): SessionEntry[] {
	const entries: unknown[] = [{ role: "user", content: prompt }];
	for (const step of steps) {
		entries.push({
			role: "assistant",
			content: [
				{ type: "text", text: "Next." },
				...step.map(([name, id]) => ({ type: "toolCall", id, name, arguments: argsOf(name, id) })),
			],
			stopReason: "toolUse",
		});
		for (const [name, id] of step) {
			entries.push({ role: "toolResult", toolCallId: id, toolName: name, content: ok().content, isError: false });
		}
	}
	return entries.map(
		(message, index) =>
			({
				type: "message",
				id: `${prompt}-${index}`,
				parentId: index === 0 ? null : `${prompt}-${index - 1}`,
				timestamp: "2026-12-12T00:00:00.000Z",
				message,
			}) as unknown as SessionEntry,
	);
}

/** Pi rebuilds the chat: every call gets a fresh row that already holds its result. */
function replay(steps: Step[]): ToolExecutionComponent[] {
	return steps.flat().map(([tool, id]) => {
		const component = new ToolExecutionComponent(tool, id, argsOf(tool, id), {}, definitions[tool], ui, cwd);
		component.updateResult({ ...ok(), isError: false }, false);
		return component;
	});
}

/** What each row draws under its blank spacer, at `width` columns. */
function drawn(rows: readonly ToolExecutionComponent[], width = 100): string[] {
	return rows.map((row) =>
		row
			.render(width)
			.slice(1)
			// Durations come from the clock here, so they are not part of the comparison.
			.map((line) =>
				stripTerminalSequences(line)
					.trimEnd()
					.replace(/ · \d+ms$/, ""),
			)
			.join("|"),
	);
}

const reads = (...ids: string[]): Step => ids.map((id) => ["read", id]);

test("a turn folds its middle rows once it passes the limit and grows in place", async () => {
	const steps: Step[] = [reads("a1", "a2"), [["bash", "b1"]], reads("c1"), [["grep", "d1"]], reads("e1", "e2", "e3")];
	const rows = steps.flatMap(liveStep);
	await tick();
	// At the limit every row still draws itself.
	assert.deepEqual(drawn(rows), [
		"   ● Read 2 files (a1.ts, +1)",
		"",
		"   ● Ran run b1",
		"   ● Read c1.ts · 1 line",
		'   ● Searched "d1" · 0 matches',
		"   ● Read 3 files (e1.ts, +2)",
		"",
		"",
	]);
	const grow = async (step: Step) => {
		steps.push(step);
		rows.push(...liveStep(step));
		await tick();
		return drawn(rows).filter(Boolean);
	};
	// One row past it, the first three rows and the latest stay and the row above the latest sums up the rest.
	assert.deepEqual(
		await grow([
			["bash", "f1"],
			["bash", "f2"],
		]),
		[
			"   ● Read 2 files (a1.ts, +1)",
			"   ● Ran run b1",
			"   ● Read c1.ts · 1 line",
			"   … 4 more actions (3 reads, 1 search) …",
			"   ● Ran 2 commands (run f1, +1)",
		],
	);
	assert.deepEqual(await grow(reads("g1")), [
		"   ● Read 2 files (a1.ts, +1)",
		"   ● Ran run b1",
		"   ● Read c1.ts · 1 line",
		"   … 6 more actions (3 reads, 2 commands, 1 search) …",
		"   ● Read g1.ts · 1 line",
	]);
	assert.deepEqual(await grow([["sample_tool", "h1"]]), [
		"   ● Read 2 files (a1.ts, +1)",
		"   ● Ran run b1",
		"   ● Read c1.ts · 1 line",
		"   … 7 more actions (4 reads, 2 commands, 1 search) …",
		"   ● Used sample_tool h1",
	]);
	// The summary is drawn by the row above the latest, so only the tail of the turn repaints.
	const live = drawn(rows);
	assert.equal(live.indexOf("   … 7 more actions (4 reads, 2 commands, 1 search) …"), live.length - 2);

	// A reload, a resume and a tree jump read the saved transcript and draw the same fold.
	resetGrouping({ repaint: false });
	clearRenderedRows();
	seedHistoricalGroups(savedTurn(steps));
	const restored = replay(steps);
	assert.deepEqual(drawn(restored), live);
	// The next live row joins the restored turn and moves the fold along.
	note();
	const next = call("read", "i1");
	await tick();
	assert.deepEqual(drawn([...restored, next]).filter(Boolean), [
		"   ● Read 2 files (a1.ts, +1)",
		"   ● Ran run b1",
		"   ● Read c1.ts · 1 line",
		"   … 8 more actions (4 reads, 2 commands, 1 search, 1 other) …",
		"   ● Read i1.ts · 1 line",
	]);
});

test("a new prompt starts a turn of its own, live and after a compaction", async () => {
	const first: Step[] = ["a", "b", "c", "d", "e", "f"].map((id) => reads(id));
	const rows = first.flatMap(liveStep);
	emit("message_start", { message: { role: "user", content: "and then" } });
	const second: Step[] = ["p", "q"].map((id) => reads(id));
	rows.push(...second.flatMap(liveStep));
	await tick();
	const expected = [
		"   ● Read a.ts · 1 line",
		"   ● Read b.ts · 1 line",
		"   ● Read c.ts · 1 line",
		"",
		"   … 2 more actions (2 reads) …",
		"   ● Read f.ts · 1 line",
		"   ● Read p.ts · 1 line",
		"   ● Read q.ts · 1 line",
	];
	assert.deepEqual(drawn(rows), expected);

	const saved = [...savedTurn(first, "go"), ...savedTurn(second, "and then")];
	resetGrouping({ repaint: false });
	seedHistoricalGroups(saved);
	assert.deepEqual(drawn(replay([...first, ...second])), expected);
	const plan = planHistoricalGroups(saved);
	assert.deepEqual(
		plan.groups.map((group) => group.turn),
		[1, 1, 1, 1, 1, 1, 2, 2],
	);
	assert.equal(plan.turn, 2);

	// A compaction summary is a boundary too: the rows kept below it count from one again.
	const summary = {
		type: "compaction",
		id: "summary",
		parentId: null,
		timestamp: "2026-12-12T00:00:00.000Z",
		summary: "Earlier work.",
		firstKeptEntryId: "go-1",
		tokensBefore: 1,
	} as unknown as SessionEntry;
	resetGrouping({ repaint: false });
	seedHistoricalGroups([
		...savedTurn(first.slice(0, 4), "go").slice(1),
		summary,
		...savedTurn(first.slice(4), "go").slice(1),
	]);
	assert.deepEqual(drawn(replay(first)).filter(Boolean).length, 6);
});

test("a failure, a call in flight and a preview block stay visible inside the fold", async () => {
	const rows = [reads("a"), reads("b"), reads("c")].flatMap(liveStep);
	// A failed call is never part of a run, so the fold neither hides nor counts it.
	note();
	const failed = call("read", "x", ok("ENOENT: no such file"), true);
	rows.push(failed, ...[reads("d"), reads("e")].flatMap(liveStep));
	// A call that has not finished draws itself wherever it sits.
	note();
	const running = call("bash", "slow", "running");
	rows.push(running, ...liveStep(reads("f")));
	await tick();
	assert.deepEqual(drawn(rows), [
		"   ● Read a.ts · 1 line",
		"   ● Read b.ts · 1 line",
		"   ● Read c.ts · 1 line",
		" ✗ read x.ts|   ✗ ENOENT: no such file",
		"",
		"",
		"   … 2 more actions (2 reads) …|   ○ Running…",
		"   ● Read f.ts · 1 line",
	]);
	// A click below the summary line belongs to the row, not to the fold.
	assert.equal(running.handleMouse({ ...clickAt(2), width: 100, height: 3 } as never), undefined);
	assert.equal(memberOf("slow")?.group?.turn.open, false);
	// Once it settles it folds like the rows around it.
	running.updateResult({ ...ok("done"), isError: false }, false);
	await tick();
	assert.equal(drawn(rows)[6], "   … 3 more actions (2 reads, 1 command) …");

	// A failure that arrives late takes its row out of the turn, and the fold recounts.
	const late = memberOf("d");
	assert.ok(late?.group);
	rows[4]?.updateResult({ ...ok("EACCES"), isError: true }, false);
	await tick();
	assert.deepEqual(drawn(rows).slice(3), [
		" ✗ read x.ts|   ✗ ENOENT: no such file",
		" ✗ read d.ts|   ✗ EACCES",
		"",
		"   … 2 more actions (1 command, 1 read) …",
		"   ● Read f.ts · 1 line",
	]);
	assert.equal(late.group, undefined);
});

test("a lone preview row inside the fold keeps its block and stays out of the count", async () => {
	const config = createDefaultConfig();
	config.grouping.kinds = ["read", "bash"];
	config.tools.bash = { mode: "preview" };
	setConfig(config);
	const rows = [reads("a"), reads("b"), reads("c"), reads("d")].flatMap(liveStep);
	note();
	rows.push(call("bash", "shown", ok("output line")), ...[reads("e"), reads("f")].flatMap(liveStep));
	await tick();
	const lines = drawn(rows);
	assert.deepEqual(lines.slice(0, 4), [
		"   ● Read a.ts · 1 line",
		"   ● Read b.ts · 1 line",
		"   ● Read c.ts · 1 line",
		"",
	]);
	assert.match(lines[4] ?? "", /^ ▸ bash run shown · ✓.*\| {3}output line$/);
	assert.deepEqual(lines.slice(5), ["   … 2 more actions (2 reads) …", "   ● Read f.ts · 1 line"]);
});

test("a click on the summary opens the fold and ctrl+o expands every row", async () => {
	const steps: Step[] = ["a", "b", "c", "d", "e", "f", "g"].map((id) => reads(id, `${id}2`));
	const rows = steps.flatMap(liveStep);
	await tick();
	const heads = rows.filter((_, index) => index % 2 === 0);
	const folded = drawn(heads);
	assert.deepEqual(folded.slice(3), ["", "", "   … 6 more actions (6 reads) …", "   ● Read 2 files (g.ts, +1)"]);
	const bearer = heads[5];
	assert.ok(bearer);
	bearer.render(100);
	const click = (row: ToolExecutionComponent, event: object) =>
		row.handleMouse({ ...clickAt(1), width: 100, height: 2, ...event } as never);
	// Only a left click on the summary opens it. The stock row toggle handles everything else.
	assert.equal(click(bearer, { button: "right" }), undefined);
	assert.equal(click(bearer, { type: "move" }), undefined);
	assert.deepEqual(drawn(heads), folded);
	// A visible row has no summary to click, so the click expands that row as before.
	const first = heads[0];
	assert.ok(first);
	assert.ok(click(first, {}));
	assert.match(drawn([first])[0] ?? "", /^ ▾ Read 2 files/);
	first.setExpanded(false);

	const before = repaints;
	assert.ok(click(bearer, {}));
	assert.ok(repaints > before, "opening the fold repaints the transcript");
	assert.deepEqual(
		drawn(heads),
		["a", "b", "c", "d", "e", "f", "g"].map((id) => `   ● Read 2 files (${id}.ts, +1)`),
	);
	// The turn stays open as it grows.
	const more = liveStep(reads("h"));
	await tick();
	assert.deepEqual(drawn(more), ["   ● Read h.ts · 1 line"]);
	assert.equal(drawn(heads).filter(Boolean).length, 7);

	// ctrl+o expands each row to its card, folded or not.
	resetGrouping({ repaint: false });
	seedHistoricalGroups(savedTurn(steps));
	const restored = replay(steps).filter((_, index) => index % 2 === 0);
	assert.deepEqual(drawn(restored), folded);
	for (const row of restored) row.setExpanded(true);
	for (const row of restored) assert.match(drawn([row])[0] ?? "", /^ ▾ Read 2 files/);
	for (const row of restored) row.setExpanded(false);
	assert.deepEqual(drawn(restored), folded);
});

test("the density setting sets the limit and narrow rows shorten the summary by whole fields", async () => {
	const config = createDefaultConfig();
	config.verbosity = "low";
	setConfig(config);
	const steps: Step[] = [
		reads("a"),
		[
			["bash", "b1"],
			["bash", "b2"],
		],
		[["grep", "c"]],
		[["sample_tool", "d"]],
		reads("e", "e2"),
		reads("f"),
	];
	const rows = steps.flatMap(liveStep);
	await tick();
	// `low` keeps the first row and the latest.
	const at = (width: number) => drawn(rows, width).filter(Boolean);
	assert.deepEqual(at(140), [
		"   ● Read a.ts · 1 line",
		"   … 6 more actions (2 commands, 2 reads, 1 search, 1 other) …",
		"   ● Read f.ts · 1 line",
	]);
	assert.deepEqual(at(80)[1], "   … 6 more actions (2 commands, 2 reads, 1 search, 1 other) …");
	assert.deepEqual(at(54)[1], "   … 6 more actions (2 commands, 2 reads, 1 search) …");
	assert.deepEqual(at(46)[1], "   … 6 more actions (2 commands, 2 reads) …");
	assert.deepEqual(at(30)[1], " … 6 more actions …");
	assert.deepEqual(at(18)[1], " … 6 more …");
	assert.deepEqual(at(10)[1], " +6");
	// A replay under the same setting draws the same fold, and `medium` shows all six rows.
	resetGrouping({ repaint: false });
	seedHistoricalGroups(savedTurn(steps));
	assert.deepEqual(drawn(replay(steps)).filter(Boolean), at(100));
	setConfig(createDefaultConfig());
	resetGrouping({ repaint: false });
	seedHistoricalGroups(savedTurn(steps));
	const medium = drawn(replay(steps)).filter(Boolean);
	assert.equal(medium.length, 5);
	assert.equal(medium[3], "   … 3 more actions (2 reads, 1 other) …");
});

test("the summary counts calls by family, the largest first", () => {
	assert.equal(foldSummary(["read"], 80), "… 1 more action (1 read) …");
	assert.equal(
		foldSummary(["read", "bash", "read", "powershell", "bash", "grep", "find", "ls", "edit", "write"], 120),
		"… 10 more actions (3 commands, 2 reads, 2 searches, 1 edit, 1 write, 1 listing) …",
	);
	// Checklist and memory updates come last, and unknown tools share one count.
	assert.equal(
		foldSummary(
			["update_steps", "update_steps", "update_steps", "memory_write", "tool_a", "tool_b", "fetch_content"],
			120,
		),
		"… 7 more actions (2 other, 1 fetch, 3 step updates, 1 memory save) …",
	);
	assert.equal(
		foldSummary(["memory_write", "memory_write", "fetch_content", "fetch_content"], 120),
		"… 4 more actions (2 fetches, 2 memory saves) …",
	);
	// Whole fields drop from the end, then the brackets, then the noun.
	const names = ["bash", "bash", "read", "grep"];
	assert.deepEqual(
		[49, 48, 39, 38, 31, 30, 18, 17, 10, 9].map((width) => foldSummary(names, width)),
		[
			"… 4 more actions (2 commands, 1 read, 1 search) …",
			"… 4 more actions (2 commands, 1 read) …",
			"… 4 more actions (2 commands, 1 read) …",
			"… 4 more actions (2 commands) …",
			"… 4 more actions (2 commands) …",
			"… 4 more actions …",
			"… 4 more actions …",
			"… 4 more …",
			"… 4 more …",
			"+4",
		],
	);
});

test("a fold whose middle rows all stay visible draws no summary", async () => {
	const config = createDefaultConfig();
	config.verbosity = "low";
	setConfig(config);
	const rows = liveStep(reads("a"));
	note();
	rows.push(call("bash", "one", "running"));
	note();
	rows.push(call("bash", "two", "running"), ...liveStep(reads("z")));
	await tick();
	assert.deepEqual(drawn(rows), [
		"   ● Read a.ts · 1 line",
		"   ○ Running…",
		"   ○ Running…",
		"   ● Read z.ts · 1 line",
	]);
	// With nothing drawn above it, a click belongs to the row.
	const bearer = rows[2];
	assert.ok(bearer);
	assert.equal(memberOf("two")?.group?.fold, "summary");
	assert.equal(bearer.handleMouse({ ...clickAt(1), width: 100, height: 2 } as never), undefined);
	assert.equal(memberOf("two")?.group?.turn.open, false);
	bearer.updateResult({ ...ok("done"), isError: false }, false);
	await tick();
	assert.deepEqual(drawn(rows).slice(1, 3), ["   ○ Running…", "   … 1 more action (1 command) …"]);
});

test("entries Pi saves without a message event open a turn only when the user or the host drew them", async () => {
	const meta = { parentId: null, timestamp: "2026-12-12T00:00:00.000Z" };
	const cases: [string, unknown, boolean][] = [
		["user shell run", { type: "message", message: { role: "bashExecution", command: "ls", output: "" } }, true],
		["shown message", { type: "custom_message", customType: "sample:note", content: "note", display: true }, true],
		["hidden message", { type: "custom_message", customType: "sample:note", content: "note", display: false }, false],
		["branch summary", { type: "branch_summary", fromId: "x", summary: "Earlier branch." }, true],
		["card", { type: "custom", customType: "sample:card", data: {} }, false],
		["cache notice", { type: "usage", kind: "cache_warm" }, false],
	];
	for (const [name, shape, startsTurn] of cases) {
		resetGrouping({ repaint: false });
		clearRenderedRows();
		const runtime = currentRuntime();
		runtime.entryRenderers.set("sample:card", () => true);
		runtime.showCacheWarming = () => true;
		const entries: SessionEntry[] = [];
		bindTranscriptSource(
			{
				buildContextEntries: () => entries,
				getEntry: (id) => entries.find((entry) => entry.id === id),
				getLeafId: () => entries.at(-1)?.id ?? null,
			},
			entries,
		);
		try {
			const rows = ["a", "b", "c", "d", "e"].flatMap((id) => liveStep(reads(id)));
			entries.push({ ...meta, ...(shape as object), id: "saved" } as unknown as SessionEntry);
			rows.push(...["f", "g"].flatMap((id) => liveStep(reads(id))));
			await tick();
			// Seven rows fold in one turn. Split five and two, every row draws itself.
			assert.equal(drawn(rows).filter(Boolean).length, startsTurn ? 7 : 5, name);
			// The saved transcript splits the turns at the same entry.
			const plan = planHistoricalGroups(
				[...savedTurn(["a", "b", "c", "d", "e"].map((id) => reads(id))), entries[0] as SessionEntry],
				runtime,
			);
			assert.equal(plan.turn, startsTurn ? 2 : 1, name);
		} finally {
			runtime.entryRenderers.clear();
			runtime.showCacheWarming = undefined;
			runtime.sessionManager = undefined;
		}
	}
});

test("a run that splits keeps its rows in display order, live and on replay", async () => {
	const native = compactToolsResolver("Agent", () => undefined);
	assert.equal(native, undefined, "the native row keeps its own renderer");
	// One response: three reads, a native row, two reads. The first read fails after all were drawn.
	const before = ["b1", "b2", "b3"].map((id) => call("read", id, "running"));
	emit("tool_execution_start", { toolCallId: "agent", toolName: "Agent", args: {} });
	const after = ["a1", "a2"].map((id) => call("read", id, "running"));
	before[0]?.updateResult({ ...ok("ENOENT"), isError: true }, false);
	for (const row of [...before.slice(1), ...after]) row.updateResult({ ...ok(), isError: false }, false);
	await tick();
	const ids = (rows: readonly { members: readonly { id: string }[] }[]) =>
		rows.map((row) => row.members.map((member) => member.id));
	assert.deepEqual(ids(memberOf("a1")?.group?.turn.rows ?? []), [
		["b2", "b3"],
		["a1", "a2"],
	]);

	const saved = [
		{
			role: "assistant",
			content: ["b1", "b2", "b3", "agent", "a1", "a2"].map((id) => ({
				type: "toolCall",
				id,
				name: id === "agent" ? "Agent" : "read",
				arguments: {},
			})),
			stopReason: "toolUse",
		},
		{ role: "toolResult", toolCallId: "b1", toolName: "read", content: ok("ENOENT").content, isError: true },
	].map(
		(message, index) =>
			({
				type: "message",
				id: `s${index}`,
				parentId: null,
				timestamp: "2026-12-12T00:00:00.000Z",
				message,
			}) as unknown as SessionEntry,
	);
	assert.deepEqual(ids(planHistoricalGroups(saved).groups), [
		["b2", "b3"],
		["a1", "a2"],
	]);
});

test("a failure that empties a row takes it out of the count toward the limit", async () => {
	const rows = ["a", "b", "c", "d", "e", "f"].flatMap((id) => liveStep(reads(id)));
	await tick();
	assert.equal(drawn(rows).filter(Boolean).length, 5);
	// Five rows remain, which is the limit, so each draws itself again.
	rows[3]?.updateResult({ ...ok("EACCES"), isError: true }, false);
	await tick();
	assert.deepEqual(drawn(rows), [
		"   ● Read a.ts · 1 line",
		"   ● Read b.ts · 1 line",
		"   ● Read c.ts · 1 line",
		" ✗ read d.ts|   ✗ EACCES",
		"   ● Read e.ts · 1 line",
		"   ● Read f.ts · 1 line",
	]);
});

test("a restored call whose result was never saved is not running, so it folds", () => {
	const steps: Step[] = ["a", "b", "c", "d", "e", "f", "g"].map((id) => reads(id));
	const unsaved = (entry: SessionEntry) => (entry as { message?: { toolCallId?: string } }).message?.toolCallId === "d";
	seedHistoricalGroups(savedTurn(steps).filter((entry) => !unsaved(entry)));
	const rows = steps.flat().map(([tool, id]) => {
		const row = new ToolExecutionComponent(tool, id, argsOf(tool, id), {}, definitions[tool], ui, cwd);
		if (id !== "d") row.updateResult({ ...ok(), isError: false }, false);
		return row;
	});
	assert.deepEqual(drawn(rows).slice(3), ["", "", "   … 3 more actions (3 reads) …", "   ● Read g.ts · 1 line"]);
});
