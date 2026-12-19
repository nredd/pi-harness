import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type Theme, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { test } from "vitest";
import {
	normalizePlanModeCompletion,
	planFromCompletionDetails,
	planModeCompleted,
	planModeCompletionMarkdown,
	planTitle,
	renderPlanModeCompletion,
	renderPlanModeCompletionCall,
} from "../src/completion-tool.ts";
import planMode from "../src/plan-mode.ts";
import { renderPlanModeQuestionCall } from "../src/question-tool.ts";
import { createPlanPi } from "./fixtures/support.ts";

type ToolRenderContext = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];

const PLAN = "Intro line\n\n## Ship the thing\n\n- step one\n- step two";

function makeTheme(): Theme {
	return {
		fg: (_token: string, text: string) => text,
		bg: (token: string, text: string) => `[${token}]${text}[/${token}]`,
		bold: (text: string) => text,
	} as unknown as Theme;
}

function makeContext(overrides: Partial<ToolRenderContext> = {}): ToolRenderContext {
	return {
		args: {},
		toolCallId: "call-1",
		invalidate: () => {},
		lastComponent: undefined,
		state: {},
		cwd: "/tmp",
		executionStarted: false,
		argsComplete: false,
		isPartial: false,
		expanded: false,
		showImages: false,
		isError: false,
		durationMs: undefined,
		outputPad: 0,
		keyText: () => "",
		keyHint: () => "",
		...overrides,
	};
}

test("a clipped plan or question title keeps the row tint through the ellipsis and right pad", () => {
	const tint = "\u001b[48;5;22m";
	const theme = {
		...makeTheme(),
		fg: (_token: string, text: string) => `\u001b[38;5;7m${text}\u001b[39m`,
		bg: (_token: string, text: string) => `${tint}${text}\u001b[49m`,
		getBgAnsi: () => tint,
	} as unknown as Theme;
	const title = "Choose the next feature ".repeat(5);
	const context = makeContext({ outputPad: 1 });
	for (const row of [
		renderPlanModeCompletionCall({ plan: title }, theme, context),
		renderPlanModeQuestionCall({ questions: [{ header: title }] }, theme, context),
	]) {
		const [line = ""] = row.render(44);
		assert.match(stripVTControlCharacters(line), /^ \u25b8 plan .*\.\.\. $/u);
		assert.equal(visibleWidth(line), 44);
		// Every reset is followed by the tint, so no visible cell is left unpainted.
		assert.equal(line.split("\u001b[0m").length, 3);
		assert.equal(line.replaceAll(`\u001b[0m${tint}`, "").includes("\u001b[0m"), false);
		assert.ok(line.startsWith(tint) && line.endsWith(` \u001b[49m`));
	}
});

test("completion normalization rejects malformed, empty, and oversized plans", () => {
	assert.deepEqual(normalizePlanModeCompletion({}), { ok: false, error: "plan must be a string" });
	assert.deepEqual(normalizePlanModeCompletion({ plan: " \n " }), { ok: false, error: "plan must not be empty" });
	const oversized = normalizePlanModeCompletion({ plan: "x".repeat(50_001) });
	assert.equal(oversized.ok, false);
	if (!oversized.ok) assert.match(oversized.error, /must not exceed/u);
	assert.deepEqual(normalizePlanModeCompletion({ plan: "\n# Plan\n" }), { ok: true, plan: "# Plan" });
});

test("completion details require the canonical version and source", () => {
	const completed = planModeCompleted(PLAN);
	assert.equal(planFromCompletionDetails(completed.details), PLAN);
	assert.equal(planFromCompletionDetails({ ...completed.details, version: 2 }), undefined);
	for (const plan of [" \n ", 42, undefined]) {
		assert.equal(planFromCompletionDetails({ ...completed.details, plan }), undefined, String(plan));
	}
	assert.equal(planFromCompletionDetails({ ...completed.details, source: "other" }), undefined);
	assert.equal(planFromCompletionDetails(null), undefined);
});

test("planTitle prefers the first heading, then the first line", () => {
	assert.equal(planTitle("# **Big** `plan`\n\nbody"), "Big plan");
	assert.equal(planTitle(PLAN), "Ship the thing");
	assert.equal(planTitle("just text\nmore"), "just text");
	assert.equal(planTitle("## ***```***"), "plan");
	assert.equal(planTitle(undefined), "plan");
});

test("plan_mode_complete and exit_plan_mode register renderShell self with 1-line collapsed and expanded Markdown rows", () => {
	initTheme("dark");
	const mock = createPlanPi();
	planMode(mock.pi);
	for (const name of ["plan_mode_complete", "exit_plan_mode"]) {
		const tool = [...mock.tools.values()].find((candidate) => candidate.name === name);
		assert.equal(tool?.renderShell, "self", name);
	}
	const theme = makeTheme();
	const state = {};
	const result = planModeCompleted(PLAN);

	// Partial call paints toolPendingBg with 1 line and zero vertical padding.
	const partialCall = renderPlanModeCompletionCall(
		{ plan: PLAN },
		theme,
		makeContext({ state, isPartial: true, outputPad: 1 }),
	);
	const partialLines = partialCall.render(80);
	assert.equal(partialLines.length, 1);
	assert.match(partialLines[0] ?? "", /^\[toolPendingBg\] ▸ plan proposed · Ship the thing/);
	partialCall.invalidate();

	// Settled collapsed call + result: 1 shaded line total, zero duplicated result row.
	const settledState = {};
	const callCtx = makeContext({ state: settledState, isPartial: false, outputPad: 1 });
	const callComp = renderPlanModeCompletionCall({ plan: PLAN }, theme, callCtx);
	const resComp = renderPlanModeCompletion(result, { expanded: false }, theme, callCtx);
	assert.deepEqual(resComp.render(80), []);
	resComp.invalidate();
	const collapsedLines = callComp.render(80);
	assert.equal(collapsedLines.length, 1);
	assert.match(collapsedLines[0] ?? "", /^\[toolSuccessBg\] ▸ plan proposed · Ship the thing/);

	// Missing args.plan falls back to settled result details.
	const fallbackState = {};
	const fallbackCtx = makeContext({ state: fallbackState });
	const fallbackCall = renderPlanModeCompletionCall({}, theme, fallbackCtx);
	renderPlanModeCompletion(result, { expanded: false }, theme, fallbackCtx);
	assert.match(fallbackCall.render(80)[0] ?? "", /^\[toolSuccessBg\]▸ plan proposed · Ship the thing/);

	// Error result paints toolErrorBg and surfaces the rejection reason instead of `plan proposed`.
	const errorState = {};
	const errorCtx = makeContext({ state: errorState, isError: true });
	const errorCall = renderPlanModeCompletionCall({ plan: PLAN }, theme, errorCtx);
	assert.match(errorCall.render(80)[0] ?? "", /^\[toolErrorBg\]▸ plan error · error/);
	renderPlanModeCompletion(
		{ content: [{ type: "text", text: "plan_mode_complete is only available while Plan mode is active" }] },
		{ expanded: false },
		theme,
		errorCtx,
	);
	assert.match(
		errorCall.render(80)[0] ?? "",
		/^\[toolErrorBg\]▸ plan error · plan_mode_complete is only available while Plan/,
	);

	// Expanded: ▾ header + full Markdown plan body, both shaded with paddingY: 0.
	const expandedCtx = makeContext({ state: settledState, expanded: true, outputPad: 1 });
	const expandedHeader = renderPlanModeCompletionCall({ plan: PLAN }, theme, expandedCtx);
	const expandedBody = renderPlanModeCompletion(result, { expanded: true }, theme, expandedCtx).render(80);
	const expandedCall = expandedHeader.render(80);
	assert.equal(expandedCall.length, 1);
	assert.match(expandedCall[0] ?? "", /^\[toolSuccessBg\] ▾ plan proposed +\[\/toolSuccessBg\]$/);
	const bodyText = stripVTControlCharacters(expandedBody.join("\n"));
	assert.doesNotMatch(bodyText, /Proposed Plan/);
	assert.match(bodyText, /Intro line/);
	assert.equal(bodyText.match(/Ship the thing/g)?.length, 1);
	assert.match(bodyText, /step one/);
	assert.match(bodyText, /step two/);

	// Export snapshot (executionStarted && argsComplete && isPartial && !lastComponent):
	// never paints toolPendingBg and still renders collapsed + expanded results.
	const exportState = {};
	const exportCallCtx = makeContext({
		state: exportState,
		executionStarted: true,
		argsComplete: true,
		isPartial: true,
		lastComponent: undefined,
	});
	const exportCallLines = renderPlanModeCompletionCall({ plan: PLAN }, theme, exportCallCtx).render(80);
	assert.equal(exportCallLines.length, 1);
	assert.doesNotMatch(exportCallLines[0] ?? "", /toolPendingBg/);
	assert.equal((exportCallLines[0] ?? "").trim(), "▸ plan proposed · Ship the thing");
	const exportCollapsed = renderPlanModeCompletion(
		result,
		{ expanded: false },
		theme,
		makeContext({ state: exportState, executionStarted: true, argsComplete: true }),
	).render(80);
	assert.equal(exportCollapsed.length, 1);
	assert.equal((exportCollapsed[0] ?? "").trim(), "plan proposed · Ship the thing");
	assert.doesNotMatch(exportCollapsed[0] ?? "", /toolSuccessBg/);
	const snapshot = renderPlanModeCompletion(
		result,
		{ expanded: true },
		theme,
		makeContext({ state: exportState }),
	).render(80);
	assert.match(snapshot.join("\n"), /Proposed Plan/);
});

test("expanded plan calls retain custom output, errors and standalone Markdown", () => {
	const context = makeContext({ expanded: true });
	const header = renderPlanModeCompletionCall({ plan: PLAN }, undefined, context);
	const render = (result: ReturnType<typeof planModeCompleted>) =>
		stripVTControlCharacters(
			renderPlanModeCompletion(result, { expanded: true }, undefined, context).render(80).join("\n"),
		);
	const result = planModeCompleted(PLAN);
	assert.match(render(result), /step two/);
	assert.equal(header.render(80)[0]?.trim(), "▾ plan proposed");
	assert.equal(result.content[0]?.text, `**Proposed Plan**\n\n${PLAN}`);
	const different = {
		...result,
		content: [{ type: "text" as const, text: "**Proposed Plan**\n\nNote from the tool" }],
	};
	assert.match(render(different), /Note from the tool/u);
	assert.match(header.render(80)[0] ?? "", /Ship the thing/u);
	assert.match(render({ ...result, content: [] }), /step one/u);
	assert.equal(header.render(80)[0]?.trim(), "▾ plan proposed");
	const error = makeContext({ expanded: true, isError: true });
	const errorHeader = renderPlanModeCompletionCall({}, undefined, error);
	const failure = renderPlanModeCompletion(
		{ content: [{ type: "text", text: "Unable to propose\nRetry" }] },
		{ expanded: true },
		undefined,
		error,
	);
	assert.match(errorHeader.render(80)[0] ?? "", /plan error · Unable to propose/);
	assert.match(failure.render(80).join("\n"), /Retry/);
	const rejected = renderPlanModeCompletion(result, { expanded: true }, undefined, error);
	assert.match(rejected.render(80).join("\n"), /Proposed Plan/);
	const standalone = renderPlanModeCompletion(result, { expanded: true }, undefined, makeContext({ expanded: true }));
	assert.match(standalone.render(80).join("\n"), /Proposed Plan/);
});

test("plan_mode_complete renderers recover legacy text and details without theme/context", () => {
	initTheme("dark");
	const expanded = renderPlanModeCompletion(planModeCompleted(PLAN), { expanded: true }).render(80).join("\n");
	assert.match(expanded, /Proposed Plan/);
	assert.match(expanded, /Ship the thing/);
	assert.match(expanded, /step one/);
	assert.match(expanded, /step two/);

	const legacy = { content: [{ type: "text", text: "\nLegacy plan\n" }] };
	assert.equal(planModeCompletionMarkdown(legacy), "Legacy plan");
	assert.deepEqual(
		renderPlanModeCompletion(legacy, { expanded: false })
			.render(80)
			.map((line) => line.trim()),
		["Legacy plan"],
	);
	assert.equal(
		planModeCompletionMarkdown({ content: [], details: planModeCompleted("# Details").details }),
		"**Proposed Plan**\n\n# Details",
	);
	assert.deepEqual(
		renderPlanModeCompletion({ content: [] }, { expanded: false })
			.render(80)
			.map((line) => line.trim()),
		["plan"],
	);
	assert.deepEqual(
		renderPlanModeCompletionCall(null)
			.render(80)
			.map((line) => line.trim()),
		["▸ plan proposed · plan"],
	);
});
