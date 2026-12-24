import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type Theme, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { paintRows, stockTheme } from "@nredd/pi-test-lib/terminal";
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
import { renderPlanModeQuestion, renderPlanModeQuestionCall } from "../src/question-tool.ts";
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

test("a plan or question row that keeps its block is shaded through a clipped ellipsis and the right edge", async () => {
	const theme = stockTheme();
	const title = "Choose the next feature ".repeat(5);
	// Only an expanded row keeps its block.
	const expanded = () => makeContext({ outputPad: 1, expanded: true });
	const result = { content: [{ type: "text" as const, text: title }], details: undefined };
	const rows = [
		renderPlanModeCompletionCall({ plan: title }, theme, expanded()),
		renderPlanModeQuestionCall({ questions: [{ header: title }] }, theme, expanded()),
		renderPlanModeCompletion(result, { expanded: true }, theme, expanded()),
	];
	for (const [index, row] of rows.entries()) {
		const lines = row.render(44);
		assert.ok(lines.length > 0, `row ${index}`);
		if (index < 2) assert.match(stripVTControlCharacters(lines[0] ?? ""), /^ .*\.\.\. $/u, `row ${index}`);
		assert.deepEqual(
			lines.map(visibleWidth),
			lines.map(() => 44),
			`row ${index}`,
		);
		for (const cells of await paintRows(lines, 44)) {
			assert.notEqual(cells[0]?.background, undefined, `row ${index}`);
			assert.deepEqual(
				cells.map((cell) => cell.background),
				cells.map(() => cells[0]?.background),
				`row ${index}`,
			);
		}
	}
});

test("a collapsed failed plan or question row has no background and reads without color", async () => {
	const theme = stockTheme();
	const title = "Choose the next feature ".repeat(8);
	const failed = () => makeContext({ outputPad: 1, isError: true });
	const result = { content: [{ type: "text" as const, text: title }], details: undefined };
	for (const width of [40, 80, 140]) {
		const rows = [
			renderPlanModeQuestionCall({ questions: [{ header: title }] }, theme, failed()),
			renderPlanModeCompletionCall({ plan: title }, theme, failed()),
			renderPlanModeCompletion(result, { expanded: false }, theme, failed()),
		];
		const [question = "", completion = ""] = rows.map((row) => stripVTControlCharacters(row.render(width)[0] ?? ""));
		assert.match(question, /^ {3}\u2717 plan question .*\.\.\. *$/u, `${width}`);
		assert.match(completion, /^ {3}\u2717 plan error /u, `${width}`);
		for (const row of rows) {
			for (const cells of await paintRows(row.render(width), width)) {
				assert.deepEqual(
					cells.map((cell) => cell.background),
					cells.map(() => undefined),
					`${width}`,
				);
			}
		}
	}
});

test("a failed question result drawn without its call is error text, or plain without a theme", () => {
	const result = { content: [{ type: "text" as const, text: "not in Plan mode" }], details: undefined };
	const alone = (theme?: Theme) =>
		renderPlanModeQuestion(result, { expanded: false }, theme, makeContext({ outputPad: 1, isError: true }));
	const tagged = { ...makeTheme(), fg: (token: string, text: string) => `<${token}>${text}</>` } as unknown as Theme;
	assert.match(alone(tagged).render(80)[0] ?? "", /^ {3}<error>\u2717<\/> <error>not in Plan mode<\/> +$/u);
	assert.equal(alone().render(40)[0]?.trimEnd(), " not in Plan mode");
});

test("collapsed plan and question rows are quiet lines with the indent of tool activity and one accent", () => {
	const tokens = ["muted", "accent", "dim", "toolTitle", "toolOutput", "success", "error"];
	const theme = {
		fg: (token: string, text: string) => `\u001b[38;5;${tokens.indexOf(token)}m${text}\u001b[39m`,
		bg: (token: string, text: string) => `[${token}]${text}[/${token}]`,
		bold: (text: string) => `\u001b[1m${text}\u001b[22m`,
		getBgAnsi: (token: string) => `[${token}]`,
	} as unknown as Theme;
	/** Colors as readable tags, checked only after the width was measured on the real line. */
	const show = (line: string | undefined, width: number) => {
		assert.equal(visibleWidth((line ?? "").replace(/\[\/?tool\w+Bg\]/gu, "")), width);
		return tokens
			.reduce((text, token, index) => text.replaceAll(`\u001b[38;5;${index}m`, `<${token}>`), line ?? "")
			.replaceAll("\u001b[39m", "</>")
			.replaceAll("\u001b[1m", "*")
			.replaceAll("\u001b[22m", "*")
			.trimEnd();
	};
	const question = { header: "Scope", question: "How broad?", options: [{ label: "Small", description: "" }] };
	const answered = {
		content: [{ type: "text", text: "{}" }],
		details: {
			cancelled: false,
			questions: [question],
			answers: [{ header: "Scope", answer: "Small", wasCustom: false, optionIndex: 1 }],
		},
	};
	const cancelled = { content: [{ type: "text", text: "{}" }], details: { cancelled: true, questions: [question] } };
	const row = (width: number, context: ToolRenderContext, result?: typeof answered | typeof cancelled) => {
		const call = renderPlanModeQuestionCall({ questions: [question] }, theme, context);
		if (result) renderPlanModeQuestion(result, { expanded: context.expanded }, theme, context);
		return show(call.render(width)[0], width);
	};
	// The status bullet of collapsed tool activity leads the row; no arrow, no second icon.
	const label = "<muted>plan question \u00b7 </>";
	const [waiting, settled, idle] = ["<muted>\u25cb</> ", "<success>\u25cf</> ", "<dim>\u25cf</> "];

	// Pending, answered and cancelled: no tint; the padding column, then the two-column indent.
	for (const width of [140, 80, 54]) {
		assert.equal(row(width, makeContext({ outputPad: 1, isPartial: true })), `   ${waiting}${label}<accent>Scope</>`);
		assert.equal(
			row(width, makeContext({ outputPad: 1 }), answered),
			`   ${settled}${label}<accent>Scope \u2192 Small</>`,
		);
		assert.equal(row(width, makeContext({ outputPad: 1 }), cancelled), `   ${idle}${label}<muted>cancelled</>`);
		const proposed = renderPlanModeCompletionCall({ plan: "# Tiny plan" }, theme, makeContext({ outputPad: 1 }));
		assert.equal(
			show(proposed.render(width)[0], width),
			`   ${settled}<muted>plan proposed \u00b7 </><accent>Tiny plan</>`,
		);
		const pending = renderPlanModeCompletionCall(
			{ plan: "# Tiny plan" },
			theme,
			makeContext({ outputPad: 1, isPartial: true }),
		);
		assert.equal(
			show(pending.render(width)[0], width),
			`   ${waiting}<muted>plan proposed \u00b7 </><accent>Tiny plan</>`,
		);
	}
	// A question without headers has no outcome to accent.
	const bare = renderPlanModeQuestionCall({}, theme, makeContext());
	assert.equal(show(bare.render(40)[0], 40), `  ${settled}<muted>plan question</>`);
	// A row narrower than 32 columns gives the indent back to the text.
	assert.equal(row(31, makeContext(), cancelled), `${idle}${label}<muted>cancelled</>`);
	assert.equal(row(32, makeContext(), cancelled), `  ${idle}${label}<muted>cancelled</>`);
	// A clipped title stays inside the row, and nothing is painted behind it.
	const long = renderPlanModeCompletionCall({ plan: "word ".repeat(30) }, theme, makeContext({ outputPad: 1 }));
	const clipped = show(long.render(54)[0], 54);
	assert.ok(clipped.startsWith(`   ${settled}<muted>plan proposed`), clipped);
	assert.ok(stripVTControlCharacters(clipped).endsWith("..."), clipped);
	assert.equal(clipped.includes("Bg]"), false);

	// Failed rows drop the block too, with their own mark and error text. Expanded rows keep their card.
	assert.equal(
		row(80, makeContext({ outputPad: 1, isError: true })),
		"   <error>\u2717</> <toolTitle>*plan question*</><muted> \u00b7 </><error>Scope</>",
	);
	assert.match(
		row(80, makeContext({ outputPad: 1, expanded: true }), answered),
		/^\[toolSuccessBg\] <accent>\u25be<\/> <toolTitle>\*plan question\*<\/>.*\[\/toolSuccessBg\]$/u,
	);
	// Expanded while still waiting for an answer, the card keeps the pending tint.
	assert.match(
		row(80, makeContext({ outputPad: 1, expanded: true, isPartial: true })),
		/^\[toolPendingBg\] <accent>\u25be<\/> .*<toolOutput>Scope<\/> +\[\/toolPendingBg\]$/u,
	);
	const expandedContext = makeContext({ outputPad: 1, expanded: true });
	const body = renderPlanModeQuestion(answered, { expanded: true }, theme, expandedContext);
	assert.match(body.render(80)[0] ?? "", /^\[toolSuccessBg\] Scope: How broad\?/u);
	// An export snapshot keeps its look: no indent, no tint, the card's own colors.
	const snapshot = () =>
		makeContext({ outputPad: 1, state: {}, executionStarted: true, argsComplete: true, isPartial: true });
	assert.equal(
		row(80, snapshot()),
		" <dim>\u25b8</> <toolTitle>*plan question*</><muted> \u00b7 </><toolOutput>Scope</>",
	);
	const exportedPlan = renderPlanModeCompletionCall({ plan: "# Tiny plan" }, theme, snapshot());
	assert.equal(
		show(exportedPlan.render(80)[0], 80),
		" <dim>\u25b8</> <toolTitle>*plan proposed*</><muted> \u00b7 </><toolOutput>Tiny plan</>",
	);
	// A collapsed result drawn without its call header is quiet as well, unless it failed.
	const alone = renderPlanModeCompletion(planModeCompleted("# Tiny plan"), { expanded: false }, theme, makeContext());
	assert.equal(show(alone.render(40)[0], 40), "  plan proposed \u00b7 Tiny plan");
	const aloneFailed = renderPlanModeCompletion(
		{ content: [{ type: "text", text: "not in Plan mode" }] },
		{ expanded: false },
		theme,
		makeContext({ isError: true }),
	);
	assert.equal(show(aloneFailed.render(40)[0], 40), "  <error>\u2717</> <error>not in Plan mode</>");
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

	// Partial call is 1 quiet line with zero vertical padding and no pending tint.
	const partialCall = renderPlanModeCompletionCall(
		{ plan: PLAN },
		theme,
		makeContext({ state, isPartial: true, outputPad: 1 }),
	);
	const partialLines = partialCall.render(80);
	assert.equal(partialLines.length, 1);
	assert.match(partialLines[0] ?? "", /^ {3}○ plan proposed · Ship the thing +$/);
	partialCall.invalidate();

	// Settled collapsed call + result: 1 quiet line total, zero duplicated result row.
	const settledState = {};
	const callCtx = makeContext({ state: settledState, isPartial: false, outputPad: 1 });
	const callComp = renderPlanModeCompletionCall({ plan: PLAN }, theme, callCtx);
	const resComp = renderPlanModeCompletion(result, { expanded: false }, theme, callCtx);
	assert.deepEqual(resComp.render(80), []);
	resComp.invalidate();
	const collapsedLines = callComp.render(80);
	assert.equal(collapsedLines.length, 1);
	assert.match(collapsedLines[0] ?? "", /^ {3}● plan proposed · Ship the thing +$/);

	// Missing args.plan falls back to settled result details.
	const fallbackState = {};
	const fallbackCtx = makeContext({ state: fallbackState });
	const fallbackCall = renderPlanModeCompletionCall({}, theme, fallbackCtx);
	renderPlanModeCompletion(result, { expanded: false }, theme, fallbackCtx);
	assert.match(fallbackCall.render(80)[0] ?? "", /^ {2}● plan proposed · Ship the thing +$/);

	// Error result marks the row in the error color, without a block, and surfaces the rejection reason instead of `plan proposed`.
	const errorState = {};
	const errorCtx = makeContext({ state: errorState, isError: true });
	const errorCall = renderPlanModeCompletionCall({ plan: PLAN }, theme, errorCtx);
	assert.match(errorCall.render(80)[0] ?? "", /^ {2}✗ plan error · error +$/);
	renderPlanModeCompletion(
		{ content: [{ type: "text", text: "plan_mode_complete is only available while Plan mode is active" }] },
		{ expanded: false },
		theme,
		errorCtx,
	);
	assert.match(errorCall.render(80)[0] ?? "", /^ {2}✗ plan error · plan_mode_complete is only available while Plan/);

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
