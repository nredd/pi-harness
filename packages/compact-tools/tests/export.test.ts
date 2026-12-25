import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type ExtensionAPI,
	initTheme,
	SessionManager,
	ToolExecutionComponent,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, Text, type TUI } from "@earendil-works/pi-tui";
import { createHarness, fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { beforeEach, test } from "vitest";
import { resetGrouping } from "../src/grouping.ts";
import registerCompactTools from "../src/index.ts";
import { BLOCK_ROWS_QUERY_EVENT, isBlockRowsQuery, isExportCall, type SnapshotContext } from "../src/row.ts";
import { recordOf } from "../src/util.ts";

initTheme("dark", false);

beforeEach(() => {
	resetGrouping();
});

/** Renderers that record what `isExportCall` says about each call context stock Pi hands them. */
function recordingRenderers(seen: boolean[]): Required<Pick<ToolRenderers, "renderCall" | "renderResult">> {
	return {
		renderCall(_args, _theme, context) {
			seen.push(isExportCall(context as SnapshotContext));
			return new Text("probe call", 0, 0);
		},
		renderResult: () => new Text("probe result", 0, 0),
	};
}

const parameters = { type: "object", properties: { query: { type: "string" } }, required: ["query"] } as never;

/** Text of the HTML that stock Pi's exporter drew for one tool call. */
function exported(html: string, id: string) {
	const data = /<script id="session-data" type="application\/json">([^<]+)<\/script>/.exec(html)?.[1];
	assert.ok(data, "the export embeds its session data");
	const session: unknown = JSON.parse(Buffer.from(data, "base64").toString("utf8"));
	const tool = recordOf(recordOf(recordOf(session)?.renderedTools)?.[id]);
	assert.ok(tool, `the export rendered ${id}`);
	// The exporter leaves out a part it did not draw. Anything else must be HTML text.
	const part = (field: string): string => {
		const value = tool[field];
		assert.ok(value === undefined || typeof value === "string", `${field} of ${id} is HTML text`);
		return value ?? "";
	};
	const text = (field: string) =>
		part(field)
			.replace(/<[^>]+>/g, "")
			.replaceAll("&quot;", '"')
			.trim();
	return {
		call: text("callHtml"),
		collapsed: text("resultHtmlCollapsed"),
		expanded: text("resultHtmlExpanded"),
		tinted: /background/.test(part("callHtml")),
	};
}

/** Run one turn that calls `probe_search` in a real session, then export it with stock Pi's own exporter. */
async function exportTurn(extensions: Array<(pi: ExtensionAPI) => void>, renderers: Partial<ToolRenderers> = {}) {
	const { dir: cwd, remove } = makeOwnedTempDir("compact-tools-export-");
	const probe = (pi: ExtensionAPI) => {
		pi.registerTool({
			name: "probe_search",
			label: "probe_search",
			description: "Probe tool",
			parameters,
			execute: async () => ({ content: [{ type: "text", text: "src/a.ts:1:needle\nsrc/b.ts:2:needle" }], details: {} }),
			...renderers,
		});
	};
	const harness = await createHarness({
		cwd,
		extensionFactories: [...extensions, probe],
		// The exporter refuses a session that was never saved.
		sessionManager: SessionManager.create(cwd, join(cwd, "sessions")),
	});
	try {
		await harness.session.bindExtensions({ mode: "print" });
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("probe_search", { query: "needle" }, { id: "search-1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("DONE"),
		]);
		await harness.session.prompt("go");
		return exported(readFileSync(await harness.session.exportToHtml(join(cwd, "session.html")), "utf8"), "search-1");
	} finally {
		harness.cleanup();
		remove();
	}
}

test("stock Pi's exporter is told apart from the live transcript by its call context", async () => {
	// Print mode draws no rows, so every renderer call here comes from the exporter.
	const seen: boolean[] = [];
	const plain = await exportTurn([], recordingRenderers(seen));
	// The exporter renders each call once, and that one render is the snapshot.
	assert.deepEqual(seen, [true]);
	assert.deepEqual(plain, { call: "probe call", collapsed: "", expanded: "probe result", tinted: false });
});

test("a compact row draws its export look in stock Pi's exporter", async () => {
	const search = await exportTurn([registerCompactTools]);
	// A settled title with no live status and no pending block, then the result once with its badge.
	// A live row would be one quiet sentence led by a bullet instead.
	assert.equal(search.call, "▸ probe_search needle");
	assert.equal(search.tinted, false);
	assert.equal(search.collapsed, "✓");
	assert.match(search.expanded, /src\/a\.ts:1:needle\s+src\/b\.ts:2:needle/);
});

test("a live row never looks like an export snapshot, from its first paint to its result", () => {
	const seen: boolean[] = [];
	const ui = { requestRender() {} } as unknown as TUI;
	const row = new ToolExecutionComponent(
		"probe_native",
		"live-1",
		{},
		{},
		recordingRenderers(seen) as ToolRenderers,
		ui,
		process.cwd(),
	);
	row.updateArgs({ query: "needle" });
	row.setArgsComplete();
	row.markExecutionStarted();
	row.render(60);
	row.updateResult({ content: [{ type: "text", text: "partial" }], details: {}, isError: false }, true);
	row.updateResult({ content: [{ type: "text", text: "done" }], details: {}, isError: false }, false);
	row.setExpanded(true);
	row.invalidate();
	assert.deepEqual(stripTerminalSequences(row.render(60).join("\n")).includes("probe result"), true);
	assert.ok(seen.length >= 6, `stock Pi repaints the call on every change: ${seen.length}`);
	assert.deepEqual(seen.filter(Boolean), []);

	// The flags alone, in every combination: only the exporter's one matches.
	const base = { executionStarted: true, argsComplete: true, isPartial: true, lastComponent: undefined };
	assert.equal(isExportCall(base), true);
	assert.equal(isExportCall({ ...base, executionStarted: false }), false);
	assert.equal(isExportCall({ ...base, argsComplete: false }), false);
	assert.equal(isExportCall({ ...base, isPartial: false }), false);
	assert.equal(isExportCall({ ...base, lastComponent: new Text("", 0, 0) }), false);
	assert.equal(isExportCall(undefined), false);
});

/** Registers `probe_search` as a block-row tool, whose rows a run draws itself. */
const declareBlockRow = (pi: ExtensionAPI) => {
	pi.events.on(BLOCK_ROWS_QUERY_EVENT, (query) => {
		if (isBlockRowsQuery(query)) query.register("probe_search", () => true);
	});
};

test("/export draws a block-row tool with its own renderers, and without one that throws", async () => {
	const own = await exportTurn([registerCompactTools, declareBlockRow], recordingRenderers([]));
	assert.equal(own.call, "probe call");
	assert.equal(own.expanded, "probe result");

	const boom = () => {
		throw new Error("boom");
	};
	// The exporter leaves out what throws, and its page draws that part from the session data.
	const callThrows = await exportTurn([registerCompactTools, declareBlockRow], { renderCall: boom });
	assert.equal(callThrows.call, "");
	const resultThrows = await exportTurn([registerCompactTools, declareBlockRow], {
		renderCall: () => new Text("probe call", 0, 0),
		renderResult: () => ({ render: boom, invalidate() {} }),
	});
	assert.deepEqual(resultThrows, { call: "probe call", collapsed: "", expanded: "", tinted: false });
});
