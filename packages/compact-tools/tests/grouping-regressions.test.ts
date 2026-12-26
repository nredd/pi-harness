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
import { createDefaultConfig, setConfig, setGroupingEnabled } from "../src/config.ts";
import {
	bindTranscriptSource,
	clearRenderedRows,
	closeGroup,
	type GroupingEvent,
	type GroupingEventName,
	memberOf,
	registerGroupingEvents,
	regroupFromTranscript,
	repaintRenderedRows,
	resetGrouping,
	seedHistoricalGroups,
	trackRenderedRow,
} from "../src/grouping.ts";
import { compactToolsResolver } from "../src/render/compact.ts";
import { currentRuntime } from "../src/runtime.ts";

initTheme("dark", false);

const cwd = process.cwd();
const ui = { requestRender() {} } as unknown as TUI;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const plain = (lines: readonly string[]) => lines.map((line) => stripTerminalSequences(line).trim());

function makeHarness() {
	const handlers = new Map<GroupingEventName, (event: GroupingEvent) => void>();
	registerGroupingEvents({
		on(event, handler) {
			handlers.set(event, handler);
		},
	});
	return {
		resolver: compactToolsResolver,
		emit(type: GroupingEventName, event: GroupingEvent) {
			handlers.get(type)?.(event);
		},
	};
}

const harness = makeHarness();
const asRenderers = (def: unknown): ToolRenderers => def as ToolRenderers;
const readDefinition = harness.resolver("read", () => asRenderers(createReadToolDefinition(cwd)));
const grepDefinition = harness.resolver("grep", () => asRenderers(createGrepToolDefinition(cwd)));
harness.resolver("bash", () => asRenderers(createBashToolDefinition(cwd)));
const mcpDefinition = harness.resolver("mcp__docs__search", () => asRenderers(createReadToolDefinition(cwd)));
const codemodeDefinition = harness.resolver("codemode", () => asRenderers(createReadToolDefinition(cwd)));

// The extension factory loads config.json; render tests must start from defaults.
beforeEach(() => setConfig(createDefaultConfig()));

const readResult = (name: string): AgentToolResult<unknown> => ({
	content: [{ type: "text", text: `${name}\n1|line` }],
	details: {},
});

function row(
	toolName: string,
	id: string,
	args: Record<string, unknown>,
	definition: ToolRenderers | undefined,
	result: AgentToolResult<unknown> = readResult(`${id}.ts`),
) {
	harness.emit("tool_execution_start", { toolCallId: id, toolName, args });
	const component = new ToolExecutionComponent(toolName, id, args, {}, definition, ui, cwd);
	component.updateResult({ ...result, isError: false }, false);
	return component;
}

function assistantCall(...ids: string[]): SessionEntry {
	return assistantMessage(
		ids.map((id) => ({ type: "toolCall" as const, id, name: "read", arguments: { path: `${id}.ts` } })),
	);
}

function assistantText(text: string): SessionEntry {
	return assistantMessage([{ type: "text" as const, text }]);
}

function assistantMessage(
	content: (
		| { type: "text"; text: string }
		| { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }
	)[],
): SessionEntry {
	return {
		type: "message",
		id: `e${Math.random()}`,
		parentId: null,
		timestamp: "2026-12-12T00:00:00.000Z",
		message: {
			role: "assistant",
			content,
			api: "openai-completions",
			provider: "test",
			model: "test",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: Date.parse("2026-12-12T00:00:00.000Z"),
		},
	} as unknown as SessionEntry;
}

/** A linear branch whose context is the whole branch. */
function transcriptOf(entries: SessionEntry[]) {
	return {
		buildContextEntries: () => entries,
		getEntry: (id: string) => entries.find((entry) => entry.id === id),
		getLeafId: () => entries.at(-1)?.id ?? null,
	};
}

test("cloned updates leave the tools below assistant prose in one growing run", async () => {
	resetGrouping();
	const prior = row("read", "prior", { path: "prior.ts" }, readDefinition);
	const text = { type: "text", text: "Checking." };
	const call = { type: "toolCall", id: "first", name: "read", arguments: { path: "first.ts" } };
	const message = { role: "assistant", content: [text, call] };
	harness.emit("message_start", { message: { role: "assistant", content: [] } });
	harness.emit("message_update", { message: { ...message, content: [text] } });
	harness.emit("message_update", { message: { ...message } });
	// Pi constructs the row on the first tool delta, before execution starts.
	const first = new ToolExecutionComponent("read", call.id, call.arguments, {}, readDefinition, ui, cwd);
	harness.emit("message_update", { message: { ...message } });
	first.setArgsComplete();
	harness.emit("tool_execution_start", { toolName: "read", toolCallId: call.id, args: call.arguments });
	first.markExecutionStarted();
	first.updateResult({ ...readResult("first.ts"), isError: false }, false);
	harness.emit("message_start", { message: { role: "toolResult" } });
	harness.emit("message_start", { message: { role: "assistant", content: [] } });
	const next = row("read", "next", { path: "next.ts" }, readDefinition);
	await tick();

	assert.match(plain(prior.render(100))[1] ?? "", /^● Read prior.ts/);
	assert.match(plain(first.render(100))[1] ?? "", /^● Read 2 files \(/);
	assert.deepEqual(next.render(100), []);
});

test("late prose separates earlier turns above the current turn's tools", async () => {
	resetGrouping({ repaint: false });
	const before = row("read", "earlier", { path: "earlier.ts" }, readDefinition);
	const call = { type: "toolCall", id: "below", name: "read", arguments: { path: "below.ts" } };
	const text = { type: "text", text: "Current turn" };
	harness.emit("message_start", { message: { role: "assistant", content: [] } });
	harness.emit("message_update", { message: { role: "assistant", content: [call] } });
	const below = new ToolExecutionComponent("read", call.id, call.arguments, {}, readDefinition, ui, cwd);
	await tick();
	assert.deepEqual(below.render(80), []);
	harness.emit("message_update", { message: { role: "assistant", content: [call, text] } });
	await tick();
	assert.match(plain(before.render(80))[1] ?? "", /^● Read earlier.ts/);
	assert.match(plain(below.render(80))[1] ?? "", /^○ Reading…/);
	below.setArgsComplete();
	below.markExecutionStarted();
	below.updateResult({ ...readResult("below.ts"), isError: false }, false);
	assert.match(plain(below.render(80))[1] ?? "", /^● Read below.ts/);
	harness.emit("message_start", { message: { role: "assistant", content: [] } });
	const next = row("read", "after", { path: "after.ts" }, readDefinition);
	await tick();
	assert.match(plain(below.render(80))[1] ?? "", /^● Read 2 files/);
	assert.deepEqual(next.render(80), []);
});

test("late prose leaves the open run below a native tool intact", () => {
	resetGrouping({ repaint: false });
	row("read", "prior", { path: "prior.ts" }, readDefinition);
	const calls = ["read", "plan_mode_question", "read"].map((name, index) => ({
		type: "toolCall",
		id: `step-${index}`,
		name,
		arguments: {},
	}));
	harness.emit("message_start", { message: { role: "assistant", content: [] } });
	harness.emit("message_update", { message: { role: "assistant", content: calls } });
	harness.emit("message_update", {
		message: { role: "assistant", content: [...calls, { type: "text", text: "Checking" }] },
	});
	assert.equal(memberOf("prior")?.group?.members.length, 1);
	assert.equal(memberOf("step-0")?.group?.closed, true);
	assert.equal(memberOf("step-2")?.group?.closed, false);
	row("read", "after", { path: "after.ts" }, readDefinition);
	assert.equal(memberOf("after")?.group, memberOf("step-2")?.group);
});

test("an assistant end after a transcript reset leaves restored groups alone", () => {
	harness.emit("message_start", { message: { role: "assistant", content: [] } });
	seedHistoricalGroups([assistantCall("a", "b")]);
	harness.emit("message_end", { message: { role: "assistant", content: [] } });
	assert.deepEqual(
		memberOf("a")?.group?.members.map((member) => member.id),
		["a", "b"],
	);
});

for (const timing of [
	"during streaming",
	"after a native call",
	"before message end",
	"inside message end",
	"after persistence",
]) {
	test(`a card arriving ${timing} separates calls at its actual position`, async () => {
		resetGrouping({ repaint: false });
		currentRuntime().entryRenderers = new Map([["sample:card", Boolean]]);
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
			const head = row("read", "a", { path: "a.ts" }, readDefinition);
			row("read", "b", { path: "b.ts" }, readDefinition);
			const call = { type: "toolCall" as const, id: "c", name: "read", arguments: { path: "c.ts" } };
			const native = timing === "after a native call";
			const content = native ? [call, { ...call, id: "native", name: "plan_mode_question" }] : [call];
			const message = { role: "assistant", content };
			const persist = () => entries.push({ ...assistantMessage(content), parentId: entries.at(-1)?.id ?? null });
			harness.emit("message_start", { message: { role: "assistant", content: [] } });
			harness.emit("message_update", { message });
			const pending = new ToolExecutionComponent("read", "c", call.arguments, {}, readDefinition, ui, cwd);
			await tick();
			assert.match(plain(head.render(100)).join(""), native ? /○ Read 3 files/ : /○ 3 calls · Reading…/);
			const ended = timing === "after persistence" || timing === "inside message end";
			if (ended) harness.emit("message_end", { message });
			if (timing === "after persistence") persist();
			const card: SessionEntry = {
				type: "custom",
				id: "card",
				parentId: entries.at(-1)?.id ?? null,
				timestamp: "2026-01-01T00:00:00.000Z",
				customType: "sample:card",
				data: { name: "Check outline" },
			};
			entries.push(card);
			if (timing === "during streaming" || native) {
				// Pi repaints the transcript with the new card before the next model delta.
				head.render(100);
				await tick();
				assert.match(plain(head.render(100)).join(""), /Read 2 files/);
				assert.match(plain(pending.render(100)).join(""), /○ Reading…/);
				entries.push({ ...card, id: "another", parentId: card.id });
			}
			if (!ended) harness.emit("message_end", { message });
			if (timing !== "after persistence") persist();
			pending.setArgsComplete();
			pending.markExecutionStarted();
			pending.updateResult({ ...readResult("c.ts"), isError: false }, false);
			harness.emit("message_start", { message: { role: "assistant", content: [] } });
			const next = row("read", "d", { path: "d.ts" }, readDefinition);
			await tick();
			if (timing === "after persistence") {
				assert.match(plain(head.render(100)).join(""), /Read 3 files/);
				assert.match(plain(next.render(100)).join(""), /● Read d.ts/);
			} else if (native) {
				assert.match(plain(pending.render(100)).join(""), /● Read c.ts/);
				assert.match(plain(next.render(100)).join(""), /● Read d.ts/);
			} else {
				assert.match(plain(head.render(100)).join(""), /Read 2 files/);
				assert.match(plain(pending.render(100)).join(""), /Read 2 files/);
				assert.deepEqual(next.render(100), []);
			}
		} finally {
			harness.emit("session_shutdown", {});
			currentRuntime().entryRenderers.clear();
		}
	});
}

for (const scenario of ["aborted", "image"]) {
	test(`regrouping keeps a call that already shows its ${scenario} result out of the run`, async () => {
		resetGrouping({ repaint: false });
		clearRenderedRows();
		const entries = [assistantCall("a", "b")];
		const source = transcriptOf(entries);
		bindTranscriptSource(source, entries);
		try {
			const head = row("read", "a", { path: "a.ts" }, readDefinition);
			row("read", "b", { path: "b.ts" }, readDefinition);
			harness.emit("message_start", { message: { role: "assistant", content: [] } });
			const call = { type: "toolCall" as const, id: "c", name: "read", arguments: { path: "c.ts" } };
			const message = { role: "assistant", content: [call] };
			harness.emit("message_update", { message });
			const shown = new ToolExecutionComponent("read", "c", call.arguments, {}, readDefinition, ui, cwd);
			if (scenario === "aborted") {
				// Pi fails the pending row itself and saves the message without a result.
				harness.emit("message_end", { message: { ...message, stopReason: "aborted" } });
				shown.updateResult(
					{ content: [{ type: "text", text: "Operation aborted" }], details: {}, isError: true },
					false,
				);
				const saved = assistantMessage([call]) as Extract<SessionEntry, { type: "message" }>;
				entries.push({ ...saved, message: { ...saved.message, stopReason: "aborted" } } as SessionEntry);
			} else {
				const image = { type: "image" as const, data: "AA==", mimeType: "image/png" };
				shown.updateResult({ content: [image], details: {}, isError: false }, true);
			}
			await tick();
			assert.match(plain(head.render(100)).join(""), /Read 2 files/);

			regroupFromTranscript(source);
			repaintRenderedRows();
			await tick();
			assert.match(plain(head.render(100)).join(""), /Read 2 files/);
			assert.match(plain(shown.render(100)).join(""), scenario === "aborted" ? /✗ read c.ts/ : /○ Reading c.ts/);
		} finally {
			resetGrouping({ repaint: false });
			clearRenderedRows();
		}
	});
}

for (const stopReason of ["length", "error"]) {
	test(`the line Pi draws for a turn that ends in ${stopReason} separates the runs`, async () => {
		resetGrouping({ repaint: false });
		clearRenderedRows();
		const entries = [assistantCall("a", "b")];
		const source = transcriptOf(entries);
		bindTranscriptSource(source, entries);
		try {
			const head = row("read", "a", { path: "a.ts" }, readDefinition);
			row("read", "b", { path: "b.ts" }, readDefinition);
			harness.emit("message_start", { message: { role: "assistant", content: [] } });
			// Truncation can follow a complete call. A failure without calls has only its error line.
			const call = { type: "toolCall" as const, id: "c", name: "read", arguments: { path: "c.ts" } };
			const content = stopReason === "length" ? [call] : [];
			harness.emit("message_update", { message: { role: "assistant", content } });
			const pending =
				stopReason === "length"
					? new ToolExecutionComponent("read", "c", call.arguments, {}, readDefinition, ui, cwd)
					: undefined;
			await tick();
			if (pending) assert.match(plain(head.render(100)).join(""), /○ 3 calls · Reading…/);
			harness.emit("message_end", { message: { role: "assistant", content, stopReason } });
			await tick();
			assert.match(plain(head.render(100)).join(""), /Read 2 files/);
			if (pending) assert.match(plain(pending.render(100)).join(""), /○ Reading…/);
			harness.emit("message_start", { message: { role: "assistant", content: [] } });
			const next = row("read", "d", { path: "d.ts" }, readDefinition);
			await tick();
			assert.match(plain(head.render(100)).join(""), /Read 2 files/);
			if (pending) {
				assert.match(plain(pending.render(100)).join(""), /○ 2 calls · Reading…/);
				assert.deepEqual(next.render(100), []);
			} else assert.match(plain(next.render(100)).join(""), /● Read d.ts/);
		} finally {
			harness.emit("session_shutdown", {});
		}
	});
}

test("a shell run Pi saves without a message event separates the runs", async () => {
	for (const [message, expected] of [
		[{ role: "bashExecution", command: "ls", output: "", exitCode: 0 }, /Read 2 files/],
		// A tool result draws no row of its own.
		[{ role: "toolResult", toolCallId: "b", content: [] }, /Read 3 files/],
	] as [Record<string, unknown>, RegExp][]) {
		resetGrouping({ repaint: false });
		clearRenderedRows();
		const entries = [assistantCall("a", "b")];
		const source = transcriptOf(entries);
		bindTranscriptSource(source, entries);
		try {
			const head = row("read", "a", { path: "a.ts" }, readDefinition);
			row("read", "b", { path: "b.ts" }, readDefinition);
			entries.push({
				type: "message",
				id: "direct",
				parentId: source.getLeafId(),
				timestamp: "2026-12-12T00:00:01.000Z",
				message,
			} as unknown as SessionEntry);
			harness.emit("message_start", { message: { role: "assistant", content: [] } });
			row("read", "c", { path: "c.ts" }, readDefinition);
			await tick();
			assert.match(plain(head.render(100)).join(""), expected);
		} finally {
			harness.emit("session_shutdown", {});
		}
	}
});

for (const layout of ["above", "below", "unlinked"]) {
	test(`a compaction that arrives live keeps the summary between the rows Pi drew (${layout})`, async () => {
		resetGrouping({ repaint: false });
		clearRenderedRows();
		const kept = { ...assistantCall("a", "b"), id: "kept", parentId: null } as SessionEntry;
		const branch = [kept];
		let context = [kept];
		const source = {
			buildContextEntries: () => context,
			getEntry: (id: string) => (layout === "unlinked" ? undefined : branch.find((entry) => entry.id === id)),
			getLeafId: () => branch.at(-1)?.id ?? null,
		};
		bindTranscriptSource(source, context);
		try {
			row("read", "a", { path: "a.ts" }, readDefinition);
			row("read", "b", { path: "b.ts" }, readDefinition);
			await tick();
			const summary = {
				type: "compaction",
				id: "summary",
				parentId: "kept",
				timestamp: "2026-12-12T00:00:01.000Z",
				summary: "Earlier work.",
			} as unknown as SessionEntry;
			branch.push(summary);
			context = [summary, kept];
			if (layout !== "above") {
				const after = { ...assistantCall("c"), id: "after", parentId: "summary" } as SessionEntry;
				branch.push(after);
				context.push(after);
			}
			// Pi redraws the retained rows: the ones saved before the compaction above its summary.
			harness.emit("message_start", { message: { role: "assistant", content: [] } });
			const head = row("read", "a", { path: "a.ts" }, readDefinition);
			row("read", "b", { path: "b.ts" }, readDefinition);
			const after = layout === "above" ? undefined : row("read", "c", { path: "c.ts" }, readDefinition);
			const next = row("read", "d", { path: "d.ts" }, readDefinition);
			const check = async () => {
				await tick();
				// Without a walkable branch the order is unknown and the replay order stands.
				assert.match(plain(head.render(100)).join(""), layout === "unlinked" ? /Read 4 files/ : /Read 2 files/);
				if (layout === "below") assert.match(plain(after?.render(100) ?? []).join(""), /Read 2 files/);
				if (layout === "unlinked") assert.deepEqual(after?.render(100), []);
				if (layout === "above") assert.match(plain(next.render(100)).join(""), /● Read d.ts/);
				else assert.deepEqual(next.render(100), []);
			};
			await check();
			// A settings regroup reads the saved transcript, which lists the summary first.
			const later = { ...assistantCall("d"), id: "later", parentId: source.getLeafId() } as SessionEntry;
			branch.push(later);
			context.push(later);
			regroupFromTranscript(source);
			repaintRenderedRows();
			await check();
			// A reload redraws the chat with the summary first, so the retained run is the tail again.
			bindTranscriptSource(source, context);
			regroupFromTranscript(source);
			repaintRenderedRows();
			await tick();
			await tick();
			assert.match(plain(head.render(100)).join(""), layout === "above" ? /Read 3 files/ : /Read 4 files/);
			assert.deepEqual(next.render(100), []);
		} finally {
			harness.emit("session_shutdown", {});
		}
	});
}

for (const setting of ["showCacheMisses", "showReasoningDrops"] as const) {
	test(`rows Pi recreates after a ${setting} toggle follow the new setting`, async () => {
		resetGrouping({ repaint: false });
		clearRenderedRows();
		const entries = [assistantCall("a"), assistantCall("b")];
		const source = transcriptOf(entries);
		bindTranscriptSource(source, entries);
		try {
			row("read", "a", { path: "a.ts" }, readDefinition);
			row("read", "b", { path: "b.ts" }, readDefinition);
			await tick();
			// The settings UI rebuilds the chat and sends extensions no event.
			currentRuntime()[setting] = () => true;
			const head = row("read", "a", { path: "a.ts" }, readDefinition);
			const below = row("read", "b", { path: "b.ts" }, readDefinition);
			await tick();
			assert.match(plain(head.render(100)).join(""), /● Read a.ts/);
			assert.match(plain(below.render(100)).join(""), /● Read b.ts/);
		} finally {
			currentRuntime()[setting] = undefined;
			harness.emit("session_shutdown", {});
		}
	});
}

test("an in-place regroup keeps the runs a reasoning-drop notice separated", async () => {
	for (const [reasoningDrops, expected] of [
		[false, /Read 2 files/],
		[true, /● Read a.ts/],
	] as [boolean, RegExp][]) {
		resetGrouping({ repaint: false });
		clearRenderedRows();
		const entries = [assistantCall("a"), assistantCall("b")];
		const source = transcriptOf(entries);
		bindTranscriptSource(source, entries);
		currentRuntime().showReasoningDrops = () => reasoningDrops;
		try {
			const head = row("read", "a", { path: "a.ts" }, readDefinition);
			const below = row("read", "b", { path: "b.ts" }, readDefinition);
			// The chat is not rebuilt, so a notice Pi drew under the first turn is still there.
			regroupFromTranscript(source);
			repaintRenderedRows();
			await tick();
			assert.match(plain(head.render(100)).join(""), expected);
			assert.equal(below.render(100).length > 0, reasoningDrops);
		} finally {
			currentRuntime().showReasoningDrops = undefined;
			resetGrouping({ repaint: false });
			clearRenderedRows();
		}
	}
});

test("a density change leaves the native row alone and groups the calls below it", async () => {
	resetGrouping({ repaint: false });
	clearRenderedRows();
	const entries = [assistantCall("a")];
	const source = transcriptOf(entries);
	bindTranscriptSource(source, entries);
	try {
		// Pi fixed this row's renderer when it created it, before the density changed.
		const native = new ToolExecutionComponent(
			"read",
			"a",
			{ path: "a.ts" },
			{},
			asRenderers(createReadToolDefinition(cwd)),
			ui,
			cwd,
		);
		native.updateResult({ ...readResult("a.ts"), isError: false }, false);
		regroupFromTranscript(source);
		harness.emit("message_start", { message: { role: "assistant", content: [] } });
		const first = row("read", "b", { path: "b.ts" }, readDefinition);
		const second = row("read", "c", { path: "c.ts" }, readDefinition);
		await tick();
		assert.match(plain(first.render(100)).join(""), /Read 2 files/);
		assert.deepEqual(second.render(100), []);
		assert.doesNotMatch(plain(native.render(100)).join(""), /calls/);
	} finally {
		resetGrouping({ repaint: false });
		clearRenderedRows();
	}
});

test("a density change during a call leaves the unsaved native row out of the run", async () => {
	resetGrouping({ repaint: false });
	clearRenderedRows();
	const entries = [assistantCall("a", "b")];
	const source = transcriptOf(entries);
	bindTranscriptSource(source, entries);
	try {
		const head = row("read", "a", { path: "a.ts" }, readDefinition);
		row("read", "b", { path: "b.ts" }, readDefinition);
		harness.emit("message_start", { message: { role: "assistant", content: [] } });
		const call = { type: "toolCall" as const, id: "c", name: "read", arguments: { path: "c.ts" } };
		harness.emit("message_update", { message: { role: "assistant", content: [call] } });
		// Pi fixed this pending row's renderer before the density changed.
		const native = new ToolExecutionComponent(
			"read",
			"c",
			call.arguments,
			{},
			asRenderers(createReadToolDefinition(cwd)),
			ui,
			cwd,
		);
		regroupFromTranscript(source);
		repaintRenderedRows();
		harness.emit("tool_execution_start", { toolCallId: "c", toolName: "read", args: call.arguments });
		native.updateResult({ ...readResult("c.ts"), isError: false }, false);
		await tick();
		assert.match(plain(head.render(100)).join(""), /Read 2 files/);
		assert.doesNotMatch(plain(head.render(100)).join(""), /running/);
		harness.emit("message_start", { message: { role: "assistant", content: [] } });
		const first = row("read", "d", { path: "d.ts" }, readDefinition);
		const second = row("read", "e", { path: "e.ts" }, readDefinition);
		await tick();
		assert.match(plain(head.render(100)).join(""), /Read 2 files/);
		assert.match(plain(first.render(100)).join(""), /Read 2 files/);
		assert.deepEqual(second.render(100), []);
	} finally {
		harness.emit("session_shutdown", {});
	}
});

for (const scenario of ["joining", "toggle", "prose", "native", "saved", "error"]) {
	test(`regrouping during a call preserves the live rows and the next turn (${scenario})`, async () => {
		resetGrouping({ repaint: false });
		clearRenderedRows();
		const ids = scenario === "toggle" ? ["a"] : ["a", "b"];
		const entries = [assistantCall(...ids)];
		const source = transcriptOf(entries);
		bindTranscriptSource(source, entries);
		try {
			const head = row("read", "a", { path: "a.ts" }, readDefinition);
			if (ids.length > 1) row("read", "b", { path: "b.ts" }, readDefinition);
			harness.emit("message_start", { message: { role: "assistant", content: [] } });
			const call = { type: "toolCall" as const, id: "c", name: "read", arguments: { path: "c.ts" } };
			const content =
				scenario === "prose"
					? [{ type: "text" as const, text: "Checking." }, call]
					: scenario === "native"
						? [{ ...call, id: "native", name: "Agent" }, call]
						: [call];
			const message = { role: "assistant", content };
			harness.emit("message_update", { message });
			const pending = new ToolExecutionComponent("read", "c", call.arguments, {}, readDefinition, ui, cwd);
			const persist = () => {
				harness.emit("message_end", { message });
				entries.push({ ...assistantMessage(content), parentId: source.getLeafId() });
			};
			if (scenario === "saved") persist();
			const regroup = (enabled: boolean) => {
				setGroupingEnabled(enabled);
				regroupFromTranscript(source);
				repaintRenderedRows();
			};
			if (scenario === "toggle") {
				regroup(false);
				await tick();
				assert.match(plain(pending.render(100)).join(""), /○ Reading…/);
			}
			regroup(true);
			await tick();
			const split = scenario === "prose" || scenario === "native";
			const count = ids.length + (split ? 0 : 1);
			assert.match(plain(head.render(100)).join(""), new RegExp(split ? `● Read ${count} files` : `○ ${count} calls`));
			if (split) assert.match(plain(pending.render(100)).join(""), /○ Reading…/);
			else assert.deepEqual(pending.render(100), []);
			// Only the active turn's call can still be running, saved or not.
			if (!split) assert.match(plain(head.render(100)).join(""), /calls · Reading…$/);
			if (scenario !== "saved") persist();
			pending.setArgsComplete();
			pending.markExecutionStarted();
			pending.updateResult({ ...readResult("c.ts"), isError: scenario === "error" }, false);
			harness.emit("message_start", { message: { role: "assistant", content: [] } });
			const next = row("read", "d", { path: "d.ts" }, readDefinition);
			await tick();
			assert.deepEqual(next.render(100), []);
			assert.match(
				plain((split ? pending : head).render(100)).join(""),
				new RegExp(`● Read ${split ? 2 : count + 1} files \\([^)]*\\)${scenario === "error" ? " · 1 failed" : ""}$`),
			);
		} finally {
			harness.emit("session_shutdown", {});
		}
	});
}

for (const separator of ["Agent", "edit"]) {
	test(`streamed ${separator} preserves transcript order`, async () => {
		resetGrouping({ repaint: false });
		const calls = ["read", separator, "read"].map((name, index) => ({
			type: "toolCall",
			id: `call-${index}`,
			name,
			arguments: { path: `${index}.ts` },
		}));
		harness.emit("message_start", { message: { role: "assistant", content: [] } });
		// A single update can expose multiple blocks. Pi creates all the rows before starting execution.
		harness.emit("message_update", { message: { role: "assistant", content: calls } });
		const components = calls.map(
			({ id, name, arguments: args }) =>
				new ToolExecutionComponent(
					name,
					id,
					args,
					{},
					harness.resolver(name, () => undefined),
					ui,
					cwd,
				),
		);
		harness.emit("message_end", { message: { role: "assistant", content: calls } });
		for (const component of components) component.setArgsComplete();
		for (const [index, call] of calls.entries()) {
			harness.emit("tool_execution_start", { toolCallId: call.id, toolName: call.name, args: call.arguments });
			components[index]?.markExecutionStarted();
			components[index]?.updateResult({ ...readResult(call.id), isError: false }, false);
			harness.emit("message_start", { message: { role: "toolResult" } });
		}
		harness.emit("message_start", { message: { role: "assistant", content: [] } });
		const next = row("read", "next", { path: "next.ts" }, readDefinition);
		await tick();
		const lines = components.map((component) => plain(component.render(100)).join(""));
		if (separator === "edit") {
			assert.match(lines[0] ?? "", /^● Read 3 files \(0.ts, \+2\) · Edited 1.ts/);
			assert.equal(lines[1], "");
			assert.equal(lines[2], "");
		} else {
			assert.match(lines[0] ?? "", /^● Read 0.ts/);
			assert.ok(lines[1]);
			assert.match(lines[2] ?? "", /^● Read 2 files \(/);
		}
		assert.deepEqual(next.render(100), []);
	});
}

test("native read keeps rendering when a compact run starts after it", async () => {
	setConfig({ ...createDefaultConfig(), tools: { ...createDefaultConfig().tools, read: { mode: "native" } } });
	try {
		resetGrouping();
		const read = row("read", "native-r1", { path: "a.ts" }, readDefinition);
		assert.equal(memberOf("native-r1"), undefined, "native tools must not join a run");

		const grep = row("grep", "compact-g1", { pattern: "x" }, grepDefinition, {
			content: [{ type: "text", text: "a.ts:1:x" }],
			details: {},
		});
		await tick();

		assert.ok(read.render(78).length > 0, "native read row must stay visible");
		const lines = plain(grep.render(78));
		assert.ok(lines.length > 0, "compact grep row must not vanish behind a missing head");
		assert.match(lines[1] ?? "", /^● Searched "x"/);
	} finally {
		setConfig(createDefaultConfig());
	}
});

test("nested tool calls never join a run and never close it", async () => {
	resetGrouping();
	const a1 = row("read", "a1", { path: "a1.ts" }, readDefinition);
	row("read", "a2", { path: "a2.ts" }, readDefinition);

	harness.emit("tool_execution_start", {
		toolCallId: "nested-r",
		parentToolCallId: "a2",
		toolName: "read",
		args: { path: "n.ts" },
	});
	harness.emit("tool_execution_end", { toolCallId: "nested-r", parentToolCallId: "a2", toolName: "read" });
	harness.emit("tool_execution_start", {
		toolCallId: "nested-b",
		parentToolCallId: "a2",
		toolName: "edit",
		args: { path: "a.ts" },
	});
	await tick();

	assert.equal(memberOf("nested-r"), undefined);
	assert.equal(memberOf("nested-b"), undefined);
	assert.equal(memberOf("a1")?.group?.members.length, 2, "nested calls must not add members");
	assert.equal(memberOf("a1")?.group?.closed, false, "nested edit must not cut the run");
	assert.match(plain(a1.render(78))[1] ?? "", /^● Read 2 files \(/);
});

test("wildcard kinds cover MCP tools and keep header order", async () => {
	const config = createDefaultConfig();
	config.grouping.kinds = ["read", "mcp"];
	setConfig(config);
	try {
		resetGrouping();
		const head = row("read", "k1", { path: "a.ts" }, readDefinition);
		row("mcp__docs__search", "k2", { query: "x" }, mcpDefinition, {
			content: [{ type: "text", text: "hit" }],
			details: {},
		});
		row("read", "k3", { path: "b.ts" }, readDefinition);
		await tick();

		assert.match(
			plain(head.render(78))[1] ?? "",
			/^● Read 2 files \(a\.ts, \+1\) · Used mcp \(/,
			"wildcard kind is the label, not the raw tool name",
		);

		config.grouping.kinds = ["mcp", "read"];
		setConfig(config);
		assert.match(
			plain(head.render(78))[1] ?? "",
			/^● Read 2 files \(a\.ts, \+1\) · Used mcp \(/,
			"the larger family leads whatever the kind order",
		);
	} finally {
		setConfig(createDefaultConfig());
	}
});

test("repainting historical rows does not adopt them into a live run", async () => {
	setConfig(createDefaultConfig());
	try {
		resetGrouping();
		seedHistoricalGroups([
			assistantCall("h1"),
			assistantText("one"),
			assistantCall("h2"),
			assistantText("two"),
			assistantCall("h3"),
			assistantText("three"),
		]);

		const live1 = row("read", "live1", { path: "live1.ts" }, readDefinition);
		row("read", "live2", { path: "live2.ts" }, readDefinition);

		const historical = ["h1", "h2", "h3"].map((id) => {
			const component = new ToolExecutionComponent("read", id, { path: `${id}.ts` }, {}, readDefinition, ui, cwd);
			component.updateResult({ ...readResult(`${id}.ts`), isError: false }, false);
			return component;
		});
		await tick();

		for (const component of historical) component.setShowImages(true);
		await tick();

		for (const [index, component] of historical.entries()) {
			const lines = plain(component.render(78));
			assert.equal(lines.length, 2, `historical row h${index + 1} must render standalone`);
			assert.match(lines[1] ?? "", new RegExp(`^● Read h${index + 1}\\.ts`));
		}
		assert.match(plain(live1.render(78))[1] ?? "", /^● Read 2 files \(/);
	} finally {
		setConfig(createDefaultConfig());
	}
});

test("resetGrouping lets every repainted row fall back to standalone", async () => {
	resetGrouping();
	const rows = ["a", "b", "c"].map((id) => row("read", `r-${id}`, { path: `${id}.ts` }, readDefinition));
	await tick();
	assert.match(plain(rows[0]?.render(78) ?? [])[1] ?? "", /^● Read 3 files/);

	resetGrouping();
	await tick();

	for (const component of rows) component.setShowImages(true);
	await tick();

	for (const component of rows) {
		const lines = plain(component.render(78));
		assert.ok(lines.length > 0, "a reset row must repaint instead of staying at zero rows");
		assert.ok(!lines.some((line) => /^[▸▾] \d+ calls/.test(line)), "no group card may survive the reset");
	}
});

test("closeGroup repaints the head so running and duration update", async () => {
	resetGrouping();
	row("read", "c1", { path: "c1.ts" }, readDefinition);
	row("read", "c2", { path: "c2.ts" }, readDefinition);
	await tick();

	let invalidations = 0;
	const c1 = memberOf("c1");
	assert.ok(c1);
	c1.invalidate = () => invalidations++;
	closeGroup();
	await tick();
	assert.ok(invalidations > 0, "closing a run must repaint its head");
	assert.equal(memberOf("c1")?.group?.closed, true);
});

test("a long run stays a single card with every later row hidden", async () => {
	resetGrouping();
	const rows: ToolExecutionComponent[] = [];
	for (let index = 0; index < 30; index++) {
		rows.push(row("read", `long-${index}`, { path: `file-${index}.ts` }, readDefinition));
	}
	await tick();

	assert.match(plain(rows[0]?.render(78) ?? [])[1] ?? "", /^● Read 30 files \(/);
	for (const component of rows.slice(1)) assert.equal(component.render(78).length, 0);
});

test("a live run after restored history starts its own group", async () => {
	resetGrouping();
	seedHistoricalGroups([assistantCall("h1", "h2"), assistantText("done")]);
	const historical = ["h1", "h2"].map((id) => {
		const component = new ToolExecutionComponent("read", id, { path: `${id}.ts` }, {}, readDefinition, ui, cwd);
		component.updateResult({ ...readResult(`${id}.ts`), isError: false }, false);
		return component;
	});

	const live = row("read", "l1", { path: "l1.ts" }, readDefinition);
	row("read", "l2", { path: "l2.ts" }, readDefinition);
	await tick();

	assert.match(plain(historical[0]?.render(78) ?? [])[1] ?? "", /^● Read 2 files \(/);
	assert.equal(historical[1]?.render(78).length, 0);
	assert.match(plain(live.render(78))[1] ?? "", /^● Read 2 files \(/);
	assert.notEqual(memberOf("l1")?.group, memberOf("h1")?.group);
	assert.equal(memberOf("l1")?.group?.members.length, 2);
});

test("preserveMembers rebinds the seeded plan to already-rendered members", async () => {
	resetGrouping();
	row("read", "p1", { path: "p1.ts" }, readDefinition);
	row("read", "p2", { path: "p2.ts" }, readDefinition);
	await tick();

	let invalidations = 0;
	for (const id of ["p1", "p2"]) {
		const m = memberOf(id);
		assert.ok(m);
		m.invalidate = () => invalidations++;
	}

	seedHistoricalGroups([assistantCall("p1", "p2"), assistantText("done")], { preserveMembers: true });
	await tick();

	const group = memberOf("p1")?.group;
	assert.ok(group);
	assert.equal(group.closed, true);
	assert.deepEqual(
		group.members.map((member) => member.id),
		["p1", "p2"],
	);
	assert.ok(invalidations > 0, "a preserved rebind must repaint its members");
	assert.match(
		plain(new ToolExecutionComponent("read", "p1", { path: "p1.ts" }, {}, readDefinition, ui, cwd).render(78))[1] ?? "",
		/^● Read 2 files \(/,
	);
});

test("a native read is not seeded into the historical plan", () => {
	setConfig({ ...createDefaultConfig(), tools: { ...createDefaultConfig().tools, read: { mode: "native" } } });
	try {
		resetGrouping();
		seedHistoricalGroups([assistantCall("n1", "n2"), assistantText("done")]);
		assert.equal(memberOf("n1"), undefined);
		assert.equal(memberOf("n2"), undefined);
	} finally {
		setConfig(createDefaultConfig());
	}
});

test("an image detach repaints every member of the trailing run", async () => {
	resetGrouping();
	const components = ["a", "b", "c", "d", "e"].map((id) =>
		row("read", `i-${id}`, { path: `${id}.ts` }, readDefinition),
	);
	await tick();

	const invalidated = new Set<string>();
	for (const id of ["d", "e"]) {
		const m = memberOf(`i-${id}`);
		assert.ok(m);
		m.invalidate = () => invalidated.add(id);
	}

	const image = components[2];
	assert.ok(image);
	image.updateResult(
		{ content: [{ type: "image", data: "abc", mimeType: "image/png" }], details: {}, isError: false },
		false,
	);
	await tick();

	assert.ok(invalidated.has("d"), "the new head of the trailing run must repaint");
	assert.ok(invalidated.has("e"), "every hidden member of the trailing run must repaint too");
	assert.equal(memberOf("i-c")?.group, undefined, "the image row stands alone");
	assert.deepEqual(
		memberOf("i-d")?.group?.members.map((member) => member.id),
		["i-d", "i-e"],
	);
});

test("the row registry repaints standalone rows after a density change", () => {
	clearRenderedRows();
	let first = 0;
	let second = 0;
	trackRenderedRow("a", () => first++);
	trackRenderedRow("b", () => second++);
	// A later paint replaces the callback instead of stacking a second one.
	trackRenderedRow("a", () => first++);
	repaintRenderedRows();
	assert.equal(first, 1);
	assert.equal(second, 1);
	clearRenderedRows();
	repaintRenderedRows();
	assert.equal(first, 1, "shutdown clears the registry");
});

test("preserveMembers drops rows that left the rebuilt transcript", async () => {
	resetGrouping();
	row("read", "ghost", { path: "ghost.ts" }, readDefinition);
	seedHistoricalGroups([assistantCall("h1", "h2"), assistantText("done")], { preserveMembers: true });
	await tick();

	assert.equal(memberOf("ghost"), undefined, "a member outside the new plan must not accumulate");
	assert.ok(memberOf("h1")?.group, "the seeded plan still binds its own members");
});

test("a restored call without a result shows its real target, not the streaming placeholder", async () => {
	resetGrouping();
	seedHistoricalGroups([assistantCall("orphan")]);
	// Pi restores a row by building the component and calling updateResult only;
	// setArgsComplete() never runs, so argsComplete stays false forever.
	const component = new ToolExecutionComponent("read", "orphan", { path: "orphan.ts" }, {}, readDefinition, ui, cwd);
	await tick();

	const line = plain(component.render(78))[1] ?? "";
	assert.match(line, /^● Read orphan\.ts$/);
	assert.doesNotMatch(line, /…/);
});

test("group header folds trailing +K target counts into one combined suffix", async () => {
	resetGrouping();
	const combined = row(
		"codemode",
		"cm-1",
		{ code: "tools.subscription_usage();\ntools.account_balance();" },
		codemodeDefinition,
		{ content: [{ type: "text", text: "ok" }], details: {} },
	);
	row("codemode", "cm-2", { code: "tools.list_capabilities();" }, codemodeDefinition, {
		content: [{ type: "text", text: "ok" }],
		details: {},
	});
	row("read", "cm-r1", { path: "a.ts" }, readDefinition);
	await tick();

	const combinedLine = plain(combined.render(100))[1] ?? "";
	// Each family counts its own targets: the read does not add to the codemode names.
	assert.equal(combinedLine, "● Used codemode 2 times (subscription_usage, +2) · Read a.ts");
	assert.doesNotMatch(combinedLine, /\+1 \+2/);

	resetGrouping();
	const single = row(
		"codemode",
		"cm-single-1",
		{ code: "tools.subscription_usage();\ntools.account_balance();" },
		codemodeDefinition,
		{ content: [{ type: "text", text: "ok" }], details: {} },
	);
	row("codemode", "cm-single-2", {}, codemodeDefinition, {
		content: [{ type: "text", text: "ok" }],
		details: {},
	});
	await tick();

	const singleLine = plain(single.render(100))[1] ?? "";
	assert.match(singleLine, /\(subscription_usage, \+1\)$/);
	assert.doesNotMatch(singleLine, /\+1 \+/);

	resetGrouping();
	const truncated = row(
		"codemode",
		"cm-long-1",
		{ code: "tools.very_long_tool_name_exceeding_24_columns();\ntools.other_call();" },
		codemodeDefinition,
		{ content: [{ type: "text", text: "ok" }], details: {} },
	);
	row("read", "cm-long-2", { path: "a.ts" }, readDefinition);
	await tick();

	const truncatedLine = plain(truncated.render(100))[1] ?? "";
	assert.equal(truncatedLine, "● Read a.ts · Used codemode (very_long_tool_name_exc…, +1)");

	resetGrouping();
	const ordinarySingle = row("read", "ord-s1", { path: "same.ts" }, readDefinition);
	row("read", "ord-s2", { path: "same.ts" }, readDefinition);
	await tick();

	const ordinarySingleLine = plain(ordinarySingle.render(100))[1] ?? "";
	assert.equal(ordinarySingleLine, "● Read 2 files (same.ts)");
	assert.doesNotMatch(ordinarySingleLine, /\+\d+/);

	resetGrouping();
	const ordinaryMulti = row("read", "ord-m1", { path: "first.ts" }, readDefinition);
	row("read", "ord-m2", { path: "second.ts" }, readDefinition);
	row("read", "ord-m3", { path: "third.ts" }, readDefinition);
	await tick();

	const ordinaryMultiLine = plain(ordinaryMulti.render(100))[1] ?? "";
	assert.equal(ordinaryMultiLine, "● Read 3 files (first.ts, +2)");

	// Trailing +0 and leading-zero suffixes (+01) are left untouched.
	resetGrouping();
	const zeroSuffix = row("codemode", "cm-z1", { code: "// foo +0" }, codemodeDefinition, {
		content: [{ type: "text", text: "ok" }],
		details: {},
	});
	row("codemode", "cm-z2", {}, codemodeDefinition, { content: [{ type: "text", text: "ok" }], details: {} });
	await tick();
	assert.equal(plain(zeroSuffix.render(100))[1], "● Used codemode 2 times (foo +0)");

	resetGrouping();
	const leadingZero = row("codemode", "cm-lz1", { code: "// foo +01" }, codemodeDefinition, {
		content: [{ type: "text", text: "ok" }],
		details: {},
	});
	row("codemode", "cm-lz2", { code: "// other" }, codemodeDefinition, {
		content: [{ type: "text", text: "ok" }],
		details: {},
	});
	await tick();
	assert.equal(plain(leadingZero.render(100))[1], "● Used codemode 2 times (foo +01, +1)");

	// Oversized / unsafe trailing integers are not folded into Infinity or lossy numbers.
	resetGrouping();
	const unsafeParsed = row("codemode", "cm-big1", { code: "// foo +99999999999999999999" }, codemodeDefinition, {
		content: [{ type: "text", text: "ok" }],
		details: {},
	});
	row("codemode", "cm-big2", { code: "// other" }, codemodeDefinition, {
		content: [{ type: "text", text: "ok" }],
		details: {},
	});
	await tick();
	const unsafeParsedLine = plain(unsafeParsed.render(100))[1] ?? "";
	assert.equal(unsafeParsedLine, "● Used codemode 2 times (foo +999999999999999999…, +1)");
	assert.doesNotMatch(unsafeParsedLine, /Infinity|e\+/i);

	resetGrouping();
	const unsafeSum = row("codemode", "cm-max1", { code: "// foo +9007199254740991" }, codemodeDefinition, {
		content: [{ type: "text", text: "ok" }],
		details: {},
	});
	row("codemode", "cm-max2", { code: "// other" }, codemodeDefinition, {
		content: [{ type: "text", text: "ok" }],
		details: {},
	});
	await tick();
	assert.equal(plain(unsafeSum.render(100))[1], "● Used codemode 2 times (foo +9007199254740991, +1)");
});

test("a failed read stays in the run that later turns join", async () => {
	resetGrouping();
	const first = row("read", "f1", { path: "f1.ts" }, readDefinition);
	const failed = row("read", "f2", { path: "f2.ts" }, readDefinition);
	const third = row("read", "f3", { path: "f3.ts" }, readDefinition);
	failed.updateResult({ content: [{ type: "text", text: "ENOENT: no such file" }], details: {}, isError: true }, false);
	await tick();
	assert.equal(plain(first.render(100))[1], "● Read 3 files (f1.ts, +2) · 1 failed");

	harness.emit("message_start", { message: { role: "assistant", content: [] } });
	const fourth = row("read", "f4", { path: "f4.ts" }, readDefinition);
	harness.emit("message_start", { message: { role: "assistant", content: [] } });
	const fifth = row("read", "f5", { path: "f5.ts" }, readDefinition);
	await tick();
	assert.equal(plain(first.render(100))[1], "● Read 5 files (f1.ts, +4) · 1 failed");
	for (const hidden of [failed, third, fourth, fifth]) assert.deepEqual(hidden.render(100), []);
});

test("a failure that arrives after prose closed its painted run counts there, whichever call it is", async () => {
	for (const failing of ["head", "last"]) {
		resetGrouping();
		const head = new ToolExecutionComponent("read", `${failing}-1`, { path: "p1.ts" }, {}, readDefinition, ui, cwd);
		const last = new ToolExecutionComponent("read", `${failing}-2`, { path: "p2.ts" }, {}, readDefinition, ui, cwd);
		const [late, early] = failing === "head" ? [head, last] : [last, head];
		early.updateResult({ ...readResult("p.ts"), isError: false }, false);
		harness.emit("message_start", { message: { role: "assistant", content: [{ type: "text", text: "Next." }] } });
		const below = row("read", `${failing}-3`, { path: "p3.ts" }, readDefinition);
		await tick();
		assert.match(plain(head.render(100))[1] ?? "", /^○ Read 2 files/, failing);

		late.updateResult({ content: [{ type: "text", text: "ENOENT" }], details: {}, isError: true }, false);
		await tick();
		assert.match(plain(head.render(100))[1] ?? "", /^● Read 2 files \(p1\.ts, \+1\) · 1 failed(?: · \S+)?$/, failing);
		assert.equal(head.render(100).length, 2, failing);
		assert.deepEqual(last.render(100), [], failing);
		assert.match(plain(below.render(100))[1] ?? "", /^● Read p3\.ts/, failing);
	}
});

for (const scenario of ["failed image", "image"] as const) {
	const image = { content: [{ type: "image" as const, data: "AA==", mimeType: "image/png" }], details: {} };
	const outcome = { ...image, isError: scenario === "failed image" };
	const savedResult = (toolCallId: string, result: AgentToolResult<unknown>, isError: boolean): SessionEntry =>
		({
			type: "message",
			id: `r-${toolCallId}`,
			parentId: null,
			timestamp: "2026-12-12T00:00:00.000Z",
			message: { role: "toolResult", toolCallId, toolName: "read", content: result.content, isError },
		}) as unknown as SessionEntry;

	test(`the call left before a late ${scenario} keeps its row, live and after replay`, async () => {
		resetGrouping();
		const first = row("read", "k1", { path: "k1.ts" }, readDefinition);
		harness.emit("tool_execution_start", { toolCallId: "k2", toolName: "read", args: { path: "k2.ts" } });
		const second = new ToolExecutionComponent("read", "k2", { path: "k2.ts" }, {}, readDefinition, ui, cwd);
		second.render(100);
		// The head paints the run before the second result arrives.
		await tick();
		assert.equal(plain(first.render(100))[1], "○ 2 calls · Reading…");
		assert.equal(second.render(100).length, 0);

		second.updateResult(outcome, false);
		await tick();
		const live = [plain(first.render(100)), plain(second.render(100))];
		assert.equal(live[0]?.[1], "● Read k1.ts · 2 lines");
		assert.ok((live[1]?.length ?? 0) > 0, "the detached call draws itself");

		resetGrouping();
		seedHistoricalGroups([
			assistantCall("k1", "k2"),
			savedResult("k1", readResult("k1.ts"), false),
			savedResult("k2", outcome, outcome.isError),
		]);
		const restored = row("read", "k1", { path: "k1.ts" }, readDefinition);
		const detached = new ToolExecutionComponent("read", "k2", { path: "k2.ts" }, {}, readDefinition, ui, cwd);
		detached.updateResult(outcome, false);
		await tick();
		assert.deepEqual([plain(restored.render(100)), plain(detached.render(100))], live);
	});

	test(`the call left before a late ${scenario} keeps its row above the run that follows`, async () => {
		resetGrouping();
		const first = row("read", "m1", { path: "m1.ts" }, readDefinition);
		const second = row("read", "m2", { path: "m2.ts" }, readDefinition);
		const third = row("read", "m3", { path: "m3.ts" }, readDefinition);
		const fourth = row("read", "m4", { path: "m4.ts" }, readDefinition);
		await tick();
		assert.equal(plain(first.render(100))[1], "● Read 4 files (m1.ts, +3)");

		second.updateResult(outcome, false);
		await tick();
		assert.equal(plain(first.render(100))[1], "● Read m1.ts · 2 lines");
		assert.ok(second.render(100).length > 0, "the detached call draws itself");
		assert.equal(plain(third.render(100))[1], "● Read 2 files (m3.ts, +1)");
		assert.equal(fourth.render(100).length, 0);
	});
}

test("every activity row of a long narrated turn draws under its note, live and after replay", async () => {
	for (const verbosity of ["medium", "low"] as const) {
		const config = createDefaultConfig();
		config.verbosity = verbosity;
		setConfig(config);
		// Pi resolves a tool's renderers under the setting in force.
		const definition = harness.resolver("read", () => asRenderers(createReadToolDefinition(cwd)));
		// The rows of the last pass are gone, so they must not repaint into this one.
		resetGrouping({ repaint: false });
		const steps = [["n1", "n2"], ["n3"], ["n4"], ["n5"], ["n6"], ["n7", "n8"], ["n9"]];
		const draw = (rows: readonly ToolExecutionComponent[]) =>
			// A closed run times itself by the clock here, so its duration is not compared.
			rows.map((component) => (plain(component.render(100))[1] ?? "").replace(/ · \d+ms$/, ""));
		const live = steps.flatMap((ids) => {
			harness.emit("message_start", { message: { role: "assistant", content: [{ type: "text", text: "Next." }] } });
			return ids.map((id) => row("read", id, { path: `${id}.ts` }, definition));
		});
		await tick();
		const expected = [
			"● Read 2 files (n1.ts, +1)",
			"",
			"● Read n3.ts · 2 lines",
			"● Read n4.ts · 2 lines",
			"● Read n5.ts · 2 lines",
			"● Read n6.ts · 2 lines",
			"● Read 2 files (n7.ts, +1)",
			"",
			"● Read n9.ts · 2 lines",
		];
		assert.deepEqual(draw(live), expected, verbosity);

		resetGrouping({ repaint: false });
		seedHistoricalGroups(steps.flatMap((ids) => [assistantText("Next."), assistantCall(...ids)]));
		const restored = steps.flat().map((id) => {
			const component = new ToolExecutionComponent("read", id, { path: `${id}.ts` }, {}, definition, ui, cwd);
			component.updateResult({ ...readResult(`${id}.ts`), isError: false }, false);
			return component;
		});
		await tick();
		assert.deepEqual(draw(restored), expected, verbosity);
	}
});

test("a single-kind bar counts its calls once on every increment and after replay", async () => {
	resetGrouping();
	const head = row("read", "s1", { path: "s1.ts" }, readDefinition);
	const header = (width = 100) => plain(head.render(width))[1];
	for (let count = 2; count <= 8; count++) {
		row("read", `s${count}`, { path: `s${count}.ts` }, readDefinition);
		await tick();
		assert.equal(header(), `● Read ${count} files (s1.ts, +${count - 1})`);
	}
	// The breakdown returns as soon as a second kind joins.
	row("grep", "s9", { pattern: "x" }, grepDefinition, { content: [{ type: "text", text: "a.ts:1:x" }], details: {} });
	await tick();
	assert.equal(header(), '● Read 8 files (s1.ts, +7) · Searched "x"');
	head.setExpanded(true);
	assert.equal(header(), '▾ Read 8 files (s1.ts, +7) · Searched "x"');

	resetGrouping();
	seedHistoricalGroups([assistantCall("t1", "t2", "t3"), assistantText("Done.")]);
	const restored = row("read", "t1", { path: "t1.ts" }, readDefinition);
	assert.equal(plain(restored.render(100))[1], "● Read 3 files (t1.ts, +2)");
	assert.equal(plain(restored.render(24))[1], "● Read 3 files");
	restored.setExpanded(true);
	assert.equal(plain(restored.render(100))[1], "▾ Read 3 files (t1.ts, +2)");
});

test("a wildcard kind that covers the whole run reads as one label", async () => {
	const config = createDefaultConfig();
	config.grouping.kinds = ["read", "mcp"];
	setConfig(config);
	resetGrouping();
	const hit = { content: [{ type: "text" as const, text: "hit" }], details: {} };
	const head = row("mcp__docs__search", "w1", { query: "x" }, mcpDefinition, hit);
	row("mcp__docs__search", "w2", { query: "y" }, mcpDefinition, hit);
	await tick();
	assert.match(plain(head.render(100))[1] ?? "", /^● Used mcp 2 times \(x, \+1\)$/);

	// The call in flight reads under the label the settled run will use.
	const running = new ToolExecutionComponent("mcp__docs__search", "w3", { query: "z" }, {}, mcpDefinition, ui, cwd);
	running.render(100);
	await tick();
	assert.equal(plain(head.render(100))[1], "○ 3 calls · Using mcp");
});

test("header sections fit the real row width in priority order", async () => {
	resetGrouping();
	const head = row("read", "p1", { path: "docs/guide/sections/overview.md" }, readDefinition);
	const pending = new ToolExecutionComponent("grep", "p2", { pattern: "x" }, {}, grepDefinition, ui, cwd);
	pending.render(80);
	await tick();
	const rows = (widths: number[]) =>
		widths.map((width) => stripTerminalSequences(head.render(width)[1] ?? "").trimEnd());

	head.setExpanded(true);
	assert.deepEqual(rows([20, 26, 40, 54, 60]), [
		" ▾ Read docs/guide…",
		" ▾ Read 1 file · Searched",
		" ▾ Read docs/gu… · Searched · 1 running",
		' ▾ Read docs/guide/sectio… · Searched "x" · 1 running',
		' ▾ Read docs/guide/sections/ove… · Searched "x" · 1 running',
	]);
	head.setExpanded(false);

	pending.updateResult({ content: [{ type: "text", text: "a.ts:1:x" }], details: {}, isError: false }, false);
	closeGroup();
	const [first, last] = [memberOf("p1"), memberOf("p2")];
	assert.ok(first && last);
	first.finishedAt = first.startedAt;
	last.finishedAt = first.startedAt + 2500;
	await tick();
	assert.deepEqual(rows([14, 20, 40, 54, 80]), [
		" ● Read 1 fi…",
		" ● Read docs/guide…",
		'   ● Read 1 file · Searched "x" · 2.5s',
		'   ● Read docs/guide/sections/… · Searched "x" · 2.5s',
		'   ● Read docs/guide/sections/overview.md · Searched "x" · 2.5s',
	]);
	head.setExpanded(true);
	assert.deepEqual(rows([40, 54]), [
		' ▾ Read docs/gui… · Searched "x" · 2.5s',
		' ▾ Read docs/guide/sections/ov… · Searched "x" · 2.5s',
	]);
	assert.ok(head.render(54).length > 3, "the expanded card still lists its members");
});

test("a settled bar reports the same duration live and after replay", async () => {
	resetGrouping({ repaint: false });
	const base = Date.parse("2026-12-12T00:00:00.000Z");
	const turn = (ids: string[], startedAt: number, durationMs: number) => ({
		role: "assistant",
		content: ids.map((id) => ({ type: "toolCall", id, name: "read", arguments: { path: `${id}.ts` } })),
		stopReason: "toolUse",
		timestamp: base + startedAt,
		durationMs,
	});
	const done = (id: string, at: number) => ({
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: readResult(`${id}.ts`).content,
		isError: false,
		timestamp: base + at,
	});
	const entries: SessionEntry[] = [];
	// Entries are written late: the stored message times alone must set the span.
	const save = (message: unknown, writtenAt: number) =>
		entries.push({
			type: "message",
			id: `d${entries.length}`,
			parentId: entries.at(-1)?.id ?? null,
			timestamp: new Date(base + writtenAt).toISOString(),
			message,
		} as unknown as SessionEntry);
	try {
		// The first call is on screen long before its paused response ends.
		const first = turn(["d1"], 0, 20_000);
		harness.emit("message_start", { message: { ...first, content: [] } });
		harness.emit("message_update", { message: first });
		const head = row("read", "d1", { path: "d1.ts" }, readDefinition);
		harness.emit("message_end", { message: first });
		save(first, 20_900);
		harness.emit("message_end", { message: done("d1", 21_000) });
		save(done("d1", 21_000), 21_700);

		const second = turn(["d2"], 22_000, 3000);
		harness.emit("message_start", { message: { ...second, content: [] } });
		harness.emit("message_update", { message: second });
		row("read", "d2", { path: "d2.ts" }, readDefinition);
		harness.emit("message_end", { message: second });
		save(second, 25_400);
		await tick();
		const header = () => plain(head.render(100))[1];
		assert.equal(header(), "● Read 2 files (d1.ts, +1)", "an open run shows no duration");

		// The run closes before the last result message arrives, which then extends it.
		closeGroup();
		await tick();
		const headMember = memberOf("d1");
		assert.ok(headMember);
		const invalidate = headMember.invalidate;
		let repaints = 0;
		headMember.invalidate = () => {
			repaints++;
			invalidate?.();
		};
		harness.emit("message_end", { message: done("d2", 28_300) });
		save(done("d2", 28_300), 28_900);
		harness.emit("message_end", { message: done("unknown", 99_000) });
		harness.emit("message_end", { message: { role: "toolResult" } });
		harness.emit("message_end", { message: { role: "assistant", content: " ", timestamp: base, durationMs: 1 } });
		harness.emit("message_end", { message: turn(["never-drawn"], 0, 1) });
		await tick();
		assert.equal(repaints, 1, "the closed bar repaints for the late result");
		assert.equal(header(), "● Read 2 files (d1.ts, +1) · 8.3s");

		save({ role: "user", content: "next", timestamp: base + 30_000 }, 30_000);
		resetGrouping({ repaint: false });
		seedHistoricalGroups(entries);
		const replayed = new ToolExecutionComponent("read", "d1", { path: "d1.ts" }, {}, readDefinition, ui, cwd);
		replayed.updateResult({ ...readResult("d1.ts"), isError: false }, false);
		assert.equal(plain(replayed.render(100))[1], "● Read 2 files (d1.ts, +1) · 8.3s");

		// On /reload Pi paints the rows before the transcript is seeded.
		resetGrouping({ repaint: false });
		const repainted = row("read", "d1", { path: "d1.ts" }, readDefinition);
		row("read", "d2", { path: "d2.ts" }, readDefinition);
		seedHistoricalGroups(entries, { preserveMembers: true });
		await tick();
		assert.equal(plain(repainted.render(100))[1], "● Read 2 files (d1.ts, +1) · 8.3s");
	} finally {
		harness.emit("session_shutdown", {});
	}
});

test("a run whose responses carry no duration reads the same live and after a delayed save", async () => {
	resetGrouping({ repaint: false });
	const base = Date.parse("2026-12-12T00:00:00.000Z");
	// No `durationMs`: an older session, or a provider that reports none.
	const turn = (id: string, at: number) => ({
		role: "assistant",
		content: [{ type: "toolCall", id, name: "read", arguments: { path: `${id}.ts` } }],
		stopReason: "toolUse",
		timestamp: base + at,
	});
	const done = (id: string, at: number) => ({
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: readResult(`${id}.ts`).content,
		isError: false,
		timestamp: base + at,
	});
	const entries: SessionEntry[] = [];
	const save = (message: unknown, writtenAt: number) =>
		entries.push({
			type: "message",
			id: `s${entries.length}`,
			parentId: entries.at(-1)?.id ?? null,
			timestamp: new Date(base + writtenAt).toISOString(),
			message,
		} as unknown as SessionEntry);
	try {
		let head: ToolExecutionComponent | undefined;
		// Each entry lands seconds after its message: neither the write time nor the clock may set the span.
		for (const [id, at] of [
			["s1", 0],
			["s2", 8000],
		] as const) {
			const message = turn(id, at);
			harness.emit("message_start", { message: { ...message, content: [] } });
			harness.emit("message_update", { message });
			const drawn = row("read", id, { path: `${id}.ts` }, readDefinition);
			head ??= drawn;
			harness.emit("message_end", { message });
			save(message, at + 6000);
			harness.emit("message_end", { message: done(id, at + 4500) });
			save(done(id, at + 4500), at + 7000);
		}
		closeGroup();
		await tick();
		assert.ok(head);
		const live = plain(head.render(100))[1];
		assert.equal(live, "● Read 2 files (s1.ts, +1) · 12.5s");

		save({ role: "user", content: "next", timestamp: base + 30_000 }, 30_000);
		resetGrouping({ repaint: false });
		seedHistoricalGroups(entries);
		const replayed = new ToolExecutionComponent("read", "s1", { path: "s1.ts" }, {}, readDefinition, ui, cwd);
		replayed.updateResult({ ...readResult("s1.ts"), isError: false }, false);
		assert.equal(plain(replayed.render(100))[1], live);
	} finally {
		harness.emit("session_shutdown", {});
	}
});

test("a closed bar with a call still running shows no duration", async () => {
	resetGrouping();
	const head = row("read", "u1", { path: "u1.ts" }, readDefinition);
	new ToolExecutionComponent("read", "u2", { path: "u2.ts" }, {}, readDefinition, ui, cwd).render(80);
	const first = memberOf("u1");
	assert.ok(first);
	first.finishedAt = first.startedAt + 4000;
	closeGroup();
	await tick();
	assert.equal(plain(head.render(100))[1], "○ Read 2 files (u1.ts, +1)");
});

test("a run gives up targets, times and names before its failures", async () => {
	resetGrouping();
	const head = row("read", "n1", { path: "src/alpha.ts" }, readDefinition);
	for (const id of ["n2", "n3"]) {
		const failed = row("read", id, { path: `src/${id}.ts` }, readDefinition);
		failed.updateResult({ content: [{ type: "text", text: "ENOENT" }], details: {}, isError: true }, false);
	}
	row("ls", "n4", { path: "src" }, readDefinition);
	await tick();
	for (const [width, line] of [
		[80, "● Read 3 files (src/alpha.ts, +2) · Listed src · 2 failed"],
		[53, "● Read 3 files · Listed src · 2 failed"],
		[48, "● Read 3 files (src/alpha.ts, +2) · 2 failed"],
		[30, "● Read 3 files · 2 failed"],
		[24, "● Read 3 files"],
	] as const) {
		assert.equal(plain(head.render(width))[1], line, `${width}`);
	}
});

test("a mixed run reads as one sentence that drops whole phrases as the row narrows", async () => {
	resetGrouping();
	const ok = (text: string): AgentToolResult<unknown> => ({ content: [{ type: "text", text }], details: {} });
	const define = (name: string) => harness.resolver(name, () => asRenderers(createReadToolDefinition(cwd)));
	const bashDefinition = harness.resolver("bash", () => asRenderers(createBashToolDefinition(cwd)));
	const head = row("read", "m1", { path: "src/grouping.ts" }, readDefinition);
	row("bash", "m2", { command: "npm test" }, bashDefinition, ok("ok"));
	row("read", "m3", { path: "src/index.ts" }, readDefinition);
	row("grep", "m4", { pattern: "TODO", path: "src" }, grepDefinition, ok("src/a.ts:1:TODO"));
	row("read", "m5", { path: "src/history.ts" }, readDefinition);
	row("update_steps", "m6", { steps: [] }, define("update_steps"), ok("Steps [0/0]"));
	row("update_steps", "m7", { steps: [] }, define("update_steps"), ok("Steps [0/0]"));
	row("sample_tool", "m8", { value: "example" }, define("sample_tool"), ok("done"));
	row("write", "m9", { path: "out.txt", content: "x" }, define("write"), ok("wrote"));
	closeGroup();
	const [first, last] = [memberOf("m1"), memberOf("m9")];
	assert.ok(first && last);
	last.finishedAt = first.startedAt + 9200;
	await tick();
	const at = (width: number) => stripTerminalSequences(head.render(width)[1] ?? "").trimEnd();
	// The largest family leads, a change wins a tie, and checklist updates come last however many there were.
	assert.deepEqual([140, 80, 54, 30].map(at), [
		"   ● Read 3 files (src/grouping.ts, +2) · Wrote out.txt · Ran npm test · Searched · Used sample_tool · Updated steps 2 times · 9.2s",
		'   ● Read 3 files · Wrote out.txt · Ran npm test · Searched "TODO" in s… · 9.2s',
		"   ● Read 3 files · Wrote out.txt · 9.2s",
		" ● Read 3 files · 9.2s",
	]);
	head.setExpanded(true);
	assert.deepEqual([140, 80, 54, 30].map(at), [
		" ▾ Read 3 files (src/grouping.ts, +2) · Wrote out.txt · Ran npm test · Searched · Used sample_tool (example) · Updated steps 2 times · 9.2s",
		' ▾ Read 3 files · Wrote out.txt · Ran npm test · Searched "TODO" in src · 9.2s',
		" ▾ Read 3 files · Wrote out.txt · Ran npm test · 9.2s",
		" ▾ Read 3 files · 9.2s",
	]);
	assert.ok(head.render(140).length > 10, "the expanded card still lists its members");
});

test("each family counts its own calls and lists its own targets", async () => {
	const ok = (text: string): AgentToolResult<unknown> => ({ content: [{ type: "text", text }], details: {} });
	const define = (name: string) => harness.resolver(name, () => asRenderers(createReadToolDefinition(cwd)));
	let next = 0;
	const line = async (calls: [string, Record<string, unknown>][], width = 120) => {
		resetGrouping();
		const [head] = calls.map(([name, args]) => row(name, `family-${next++}`, args, define(name), ok("ok")));
		await tick();
		return plain(head?.render(width) ?? [])[1];
	};
	const grep = (pattern: string): [string, Record<string, unknown>] => ["grep", { pattern }];
	assert.equal(await line([grep("a"), grep("b"), ["find", { pattern: "*.md" }]]), '● Searched 3 times ("a", +2)');
	assert.equal(await line([grep("a"), grep("a")]), '● Searched 2 times ("a")');
	assert.equal(
		await line([
			["bash", { command: "npm run lint" }],
			["powershell", { command: "Get-Date" }],
		]),
		"● Ran 2 commands (npm run lint, +1)",
	);
	assert.equal(
		await line([
			["ls", { path: "src" }],
			["ls", { path: "tests" }],
		]),
		"● Listed 2 directories (src, +1)",
	);
	assert.equal(
		await line([
			["fetch_content", { url: "https://example.com/a" }],
			["fetch_content", { url: "https://example.com/b" }],
		]),
		"● Fetched 2 pages (https://example.com/a, +1)",
	);
	// A fixed phrase and an unknown tool keep their targets in brackets, even for one call.
	assert.equal(
		await line([
			["sample_tool", { value: "one" }],
			["sample_tool", { value: "two" }],
		]),
		"● Used sample_tool 2 times (one, +1)",
	);
	assert.equal(
		await line([
			["read", { path: "a.ts" }],
			["read", { path: "b.ts" }],
			["sample_tool", { value: "one" }],
		]),
		"● Read 2 files (a.ts, +1) · Used sample_tool (one)",
	);
	// One call of a verb names its target directly, and equal counts put the change first.
	assert.equal(
		await line([
			["read", { path: "a.ts" }],
			["bash", { command: "npm test" }],
			["write", { path: "b.ts", content: "x" }],
		]),
		"● Wrote b.ts · Ran npm test · Read a.ts",
	);
	// Unknown tools keep the order they ran in.
	assert.equal(
		await line([
			["tool_b", {}],
			["tool_a", {}],
		]),
		"● Used tool_b · Used tool_a",
	);
	// A lone command may run longer than a listed name, which stops at 24 cells.
	const long = "node scripts/example-task.mjs --with-a-long-flag --and-another";
	assert.equal(
		await line([
			["bash", { command: long }],
			["read", { path: "a.ts" }],
		]),
		"● Ran node scripts/example-task.mjs --with-a-… · Read a.ts",
	);
	assert.equal(
		await line([
			["bash", { command: long }],
			["bash", { command: "npm test" }],
		]),
		"● Ran 2 commands (node scripts/example-ta…, +1)",
	);
	// A name that fits whole is placed before a longer one is clipped.
	assert.equal(
		await line(
			[
				["read", { path: "docs/guide/sections/overview.md" }],
				["bash", { command: "npm test" }],
			],
			40,
		),
		"● Ran npm test · Read docs/guide/se…",
	);
});
