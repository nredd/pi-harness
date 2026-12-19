import assert from "node:assert/strict";
import type { Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createTuiHarness } from "@narumitw/pi-tui-kit/testing";
import { test } from "vitest";
import planMode, { normalizePlanModeQuestionParams } from "../src/plan-mode.ts";
import {
	answerPlanModeQuestions,
	askPlanModeQuestions,
	MAX_PLAN_MODE_RESPONSE_LENGTH,
	type PlanModeQuestion,
	planModeQuestionAnswered,
	planModeQuestionCallSummary,
	planModeQuestionCancelled,
	planModeQuestionCollapsedText,
	planModeQuestionExpandedText,
	REPROPOSAL_CONFIRMATION_MODE,
	REPROPOSAL_CONFIRMATION_OPTIONS,
	REPROPOSAL_CONFIRMATION_QUESTION,
	renderPlanModeQuestion,
	renderPlanModeQuestionCall,
} from "../src/question-tool.ts";
import { createPlanContext, createPlanPi } from "./fixtures/support.ts";

const questions: [PlanModeQuestion, PlanModeQuestion] = [
	{
		id: "scope",
		header: "Scope",
		question: "How broad?",
		options: [
			{ label: "Small", description: "Only the bug." },
			{ label: "Broad", description: "Include cleanup." },
		],
	},
	{
		id: "tests",
		header: "Tests",
		question: "Which checks?",
		options: [
			{ label: "Focused", description: "Run focused checks." },
			{ label: "Full", description: "Run all checks." },
		],
	},
];

function paste(tui: ReturnType<typeof createTuiHarness>, text: string) {
	tui.send(`\u001b[200~${text}\u001b[201~`);
}

test("plan_mode_question reports non-interactive cancellation", async () => {
	const mock = createPlanPi();
	planMode(mock.pi);
	const execute = [...mock.tools.values()][0]?.execute as
		| ((...args: unknown[]) => Promise<{ details?: { reason?: string } }>)
		| undefined;
	assert.ok(execute);
	const context = createPlanContext({ hasUI: false });
	await mock.commands.get("plan")?.handler("start", context.ctx);
	const result = await execute("call-1", { questions: [questions[0]] }, undefined, undefined, context.ctx);
	assert.equal(result.details?.reason, "ui_unavailable");
});

test("plan_mode_question collapses to `H1 -> answer` segments and expands to the full questions", () => {
	const result = planModeQuestionAnswered(questions, [
		{ id: "scope", header: "Scope", question: "How broad?", answer: "Small", wasCustom: false, optionIndex: 1 },
		{
			id: "tests",
			header: "Tests",
			question: "Which checks?",
			answer: "Run the linter too",
			wasCustom: true,
			note: "Only the linter, skip the full suite.",
		},
	]);

	const collapsed = planModeQuestionCollapsedText(result);
	assert.equal(collapsed, "Scope \u2192 Small \u00b7 Tests \u2192 Run the linter too");
	assert.deepEqual(
		renderPlanModeQuestion(result, { expanded: false })
			.render(80)
			.map((line) => line.trim()),
		[collapsed],
	);

	const expanded = renderPlanModeQuestion(result, { expanded: true })
		.render(80)
		.map((line) => line.trimEnd())
		.join("\n");
	assert.equal(expanded, planModeQuestionExpandedText(result));
	assert.doesNotMatch(expanded, /\{/);
	assert.match(expanded, /Scope: How broad\?/);
	assert.match(expanded, /\u25cf Small -- Only the bug\./);
	assert.match(expanded, /\u25cb Broad -- Include cleanup\./);
	assert.match(expanded, /\u25cf \(custom\) Run the linter too/);
	assert.match(expanded, /note: Only the linter, skip the full suite\./);

	// Interactive renderShell: "self" 1-line row, expanded Q&A, error bg, and export snapshot.
	const mock = createPlanPi();
	planMode(mock.pi);
	const questionTool = [...mock.tools.values()].find((candidate) => candidate.name === "plan_mode_question");
	assert.equal(questionTool?.renderShell, "self");
	type ToolRenderContext = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];
	const theme = {
		fg: (_token: string, text: string) => text,
		bg: (token: string, text: string) => `[${token}]${text}[/${token}]`,
		bold: (text: string) => text,
	} as unknown as Theme;
	const makeContext = (overrides: Partial<ToolRenderContext> = {}): ToolRenderContext => ({
		args: {},
		toolCallId: "q-1",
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
	});

	// Partial call shows headers on 1 shaded line with toolPendingBg.
	const partialState = {};
	const partialCall = renderPlanModeQuestionCall(
		{ questions },
		theme,
		makeContext({ state: partialState, isPartial: true, outputPad: 1 }),
	);
	const partialLines = partialCall.render(80);
	assert.equal(partialLines.length, 1);
	assert.match(partialLines[0] ?? "", /^\[toolPendingBg\] ▸ plan question · Scope, Tests/);
	partialCall.invalidate();

	// Empty-header call without theme or with theme renders `▸ plan question`.
	assert.equal((renderPlanModeQuestionCall({}).render(80)[0] ?? "").trim(), "▸ plan question");
	assert.match(
		renderPlanModeQuestionCall({}, theme, makeContext({ state: {}, isError: true })).render(80)[0] ?? "",
		/^\[toolErrorBg\]▸ plan question\s+\[\/toolErrorBg\]$/,
	);

	// Settled collapsed call + result: 1 shaded line with answer summary, zero result duplication.
	const settledState = {};
	const settledCtx = makeContext({ state: settledState, outputPad: 1 });
	const settledCall = renderPlanModeQuestionCall({ questions }, theme, settledCtx);
	const settledRes = renderPlanModeQuestion(result, { expanded: false }, theme, settledCtx);
	assert.deepEqual(settledRes.render(80), []);
	settledRes.invalidate();
	const settledLines = settledCall.render(80);
	assert.equal(settledLines.length, 1);
	assert.match(
		settledLines[0] ?? "",
		/^\[toolSuccessBg\] ▸ plan question · Scope → Small · Tests → Run the linter too/,
	);

	// Settled expanded: ▾ header + full Q&A lines, paddingY: 0.
	const expandedCtx = makeContext({ state: settledState, expanded: true, outputPad: 1 });
	const expandedCallLines = renderPlanModeQuestionCall({ questions }, theme, expandedCtx).render(80);
	const expandedBodyLines = renderPlanModeQuestion(result, { expanded: true }, theme, expandedCtx).render(80);
	assert.equal(expandedCallLines.length, 1);
	assert.match(
		expandedCallLines[0] ?? "",
		/^\[toolSuccessBg\] ▾ plan question · Scope → Small · Tests → Run the linter too/,
	);
	assert.ok(expandedBodyLines.length > 1);
	assert.match(expandedBodyLines[0] ?? "", /^\[toolSuccessBg\] Scope: How broad\?/);

	const cancelled = planModeQuestionCancelled(questions, "cancelled", "Cancelled.");
	const cancelledCtx = makeContext({ expanded: true });
	const cancelledCall = renderPlanModeQuestionCall({ questions }, theme, cancelledCtx);
	const body = renderPlanModeQuestion(cancelled, { expanded: true }, theme, cancelledCtx).render(80);
	assert.match(cancelledCall.render(80)[0] ?? "", /▾ plan question · cancelled/);
	assert.match(body.join("\n"), /Scope: How broad\?/);
	assert.doesNotMatch(body.join("\n"), /cancelled/);

	const invalid = planModeQuestionCancelled([], "invalid_input", "Invalid input.");
	assert.equal(planModeQuestionExpandedText(invalid), "cancelled (invalid input)");
	assert.deepEqual(renderPlanModeQuestion(invalid, { expanded: true }, theme, cancelledCtx).render(80), []);
	assert.match(cancelledCall.render(80)[0] ?? "", /cancelled \(invalid input\)/);

	// Export snapshot: no toolPendingBg on call, collapsed result renders cleanly.
	const exportState = {};
	const exportCallLines = renderPlanModeQuestionCall(
		{ questions },
		theme,
		makeContext({
			state: exportState,
			executionStarted: true,
			argsComplete: true,
			isPartial: true,
			lastComponent: undefined,
		}),
	).render(80);
	assert.equal(exportCallLines.length, 1);
	assert.doesNotMatch(exportCallLines[0] ?? "", /toolPendingBg/);
	assert.equal((exportCallLines[0] ?? "").trim(), "▸ plan question · Scope, Tests");
	const exportCollapsed = renderPlanModeQuestion(
		result,
		{ expanded: false },
		theme,
		makeContext({ state: exportState, executionStarted: true, argsComplete: true }),
	).render(80);
	assert.equal(exportCollapsed.length, 1);
	assert.equal((exportCollapsed[0] ?? "").trim(), collapsed);
	const snapshot = renderPlanModeQuestion(cancelled, { expanded: true }, theme, makeContext({ state: exportState }));
	assert.equal(snapshot.render(80).at(-1)?.trim(), "cancelled");
});

test("plan_mode_question shows one cancellation and keeps reason codes in the tool payload", () => {
	for (const [reason, label] of [
		["cancelled", "cancelled"],
		["ui_unavailable", "cancelled (UI unavailable)"],
		["plan_mode_inactive", "cancelled (Plan mode inactive)"],
		["invalid_input", "cancelled (invalid input)"],
	] as const) {
		const result = planModeQuestionCancelled(questions, reason, "Unable to ask.");
		assert.equal(planModeQuestionCollapsedText(result), label);
		const expanded = planModeQuestionExpandedText(result);
		assert.match(expanded, /Scope: How broad\?/);
		assert.equal(expanded.split("\n").at(-1), label);
		assert.doesNotMatch(expanded, /\{/);
		assert.equal(result.details.reason, reason);
		assert.deepEqual(JSON.parse(result.content[0]?.text ?? ""), { cancelled: true, reason, message: "Unable to ask." });
	}
});

test("plan_mode_question renders cancellations without a reason and options without descriptions", () => {
	const plain: PlanModeQuestion[] = [
		{
			id: "scope",
			header: "Scope",
			question: "How broad?",
			options: [{ label: "Small" }, { label: "Broad" }],
		},
	];
	const details = { version: 1, cancelled: true, questions: plain };
	const result = { content: [{ type: "text", text: "no answer" }], details };
	assert.equal(planModeQuestionCollapsedText(result), "cancelled");
	const expanded = planModeQuestionExpandedText(result);
	assert.match(expanded, /\u25cb Small$/mu);
	assert.match(expanded, /\u25cb Broad$/mu);
	assert.match(expanded, /^cancelled$/mu);
});

test("plan_mode_question collapses an uncancelled result without answers to its text content", () => {
	const result = {
		content: [{ type: "text", text: "waiting\non the user" }],
		details: { version: 1, cancelled: false, questions },
	};
	assert.equal(planModeQuestionCollapsedText(result), "waiting on the user");
});

test("plan_mode_question renderCall skips arguments that are not question objects", () => {
	assert.equal(
		planModeQuestionCallSummary({ questions: ["Scope", null, { header: "Tests" }, { header: 3 }] }),
		"plan question \u00b7 Tests",
	);
});

test("plan_mode_question renderCall lists the headers", () => {
	assert.equal(planModeQuestionCallSummary({ questions }), "plan question \u00b7 Scope, Tests");
	assert.equal(planModeQuestionCallSummary({}), "plan question");
	const tool = createPlanPi();
	planMode(tool.pi);
	const registered = [...tool.tools.values()].find((candidate) => candidate.name === "plan_mode_question");
	const renderCall = registered?.renderCall as unknown as (args: unknown) => { render(width: number): string[] };
	assert.deepEqual(
		renderCall({ questions })
			.render(80)
			.map((line) => line.trim()),
		["\u25b8 plan question \u00b7 Scope, Tests"],
	);
});

test("normalizePlanModeQuestionParams validates question shape without changing schema", () => {
	const result = normalizePlanModeQuestionParams({ questions: [questions[0]] });
	assert.equal(result.ok, true);
	if (result.ok) assert.equal(result.questions[0]?.options[1]?.label, "Broad");
	assert.deepEqual(normalizePlanModeQuestionParams({ questions: [] }), {
		ok: false,
		error: "questions must contain 1-3 items",
	});
});

test("re-proposal confirmation mode supplies canonical UI choices", () => {
	const result = normalizePlanModeQuestionParams({
		mode: REPROPOSAL_CONFIRMATION_MODE,
		questions: [{ ...questions[0], options: questions[0]?.options.slice(0, 1) }],
	});
	assert.equal(result.ok, false);

	const canonical = normalizePlanModeQuestionParams({
		mode: REPROPOSAL_CONFIRMATION_MODE,
		questions: [
			{
				...questions[0],
				options: [
					{ label: "Yes", description: "Model-supplied text is not authoritative." },
					{ label: "No", description: "The tool replaces these labels." },
				],
			},
		],
	});
	assert.equal(canonical.ok, true);
	if (canonical.ok) {
		assert.equal(canonical.mode, REPROPOSAL_CONFIRMATION_MODE);
		assert.equal(canonical.questions[0]?.question, REPROPOSAL_CONFIRMATION_QUESTION);
		assert.deepEqual(canonical.questions[0]?.options, REPROPOSAL_CONFIRMATION_OPTIONS);
	}
});

test("the Kit runner preserves domain fields, notes, raw answers, and duplicate domain ids", async () => {
	const duplicateIds = questions.map((question) => ({ ...question, id: "decision" }));
	const tui = createTuiHarness({ width: 60, rows: 30 });
	const context = createPlanContext({
		mode: "tui",
		hasUI: true,
		custom: (factory: Parameters<typeof tui.custom>[0], opts?: unknown) => {
			assert.deepEqual(opts, { blocked: { kind: "question", message: "Plan question" } });
			return tui.custom(factory);
		},
	});
	const running = askPlanModeQuestions(duplicateIds, context.ctx);
	await tui.waitForOpen();
	tui.setFocused(true);

	tui.press("tui.select.down");
	tui.type("n");
	paste(tui, "keep this note");
	tui.press("tui.input.submit");
	tui.press("tui.select.confirm");
	tui.press("tui.select.down");
	tui.press("tui.select.down");
	tui.press("tui.select.confirm");
	paste(tui, "  custom answer  ");
	tui.press("tui.input.submit");
	tui.press("tui.select.confirm");

	assert.deepEqual(await running, [
		{
			id: "decision",
			header: "Scope",
			question: "How broad?",
			answer: "Broad",
			wasCustom: false,
			optionIndex: 2,
			note: "keep this note",
		},
		{
			id: "decision",
			header: "Tests",
			question: "Which checks?",
			answer: "  custom answer  ",
			wasCustom: true,
		},
	]);
});

test("the Kit RPC runner preserves limits, ordering, and answer metadata", async () => {
	const selections = ["1. Small — Only the bug.", "3. Other (free-form)"];
	const editorAnswers = ["x".repeat(MAX_PLAN_MODE_RESPONSE_LENGTH + 1), "rpc custom"];
	const context = createPlanContext({
		mode: "rpc",
		hasUI: true,
		select: async () => selections.shift(),
		editor: async () => editorAnswers.shift(),
		custom: async () => assert.fail("RPC must not open custom TUI"),
	});
	assert.deepEqual(await askPlanModeQuestions(questions, context.ctx), [
		{
			id: "scope",
			header: "Scope",
			question: "How broad?",
			answer: "Small",
			wasCustom: false,
			optionIndex: 1,
		},
		{
			id: "tests",
			header: "Tests",
			question: "Which checks?",
			answer: "rpc custom",
			wasCustom: true,
		},
	]);
	assert.ok(context.notifications.some(({ message }) => message.includes("4,000")));
});

test("the adapter sanitizes mixed display text without mutating raw domain answers", async () => {
	const control = "\u001b[31m";
	const rawHeader = `Visible${control}`;
	const rawLabel = `Unsafe${control}`;
	const unsafeQuestions: PlanModeQuestion[] = [
		{
			id: "unsafe",
			header: rawHeader,
			question: control,
			options: [
				{ label: rawLabel, description: "First choice." },
				{ label: "Safe", description: "Second choice." },
			],
		},
	];
	let offeredTitle = "";
	let offeredChoices: string[] = [];
	const context = createPlanContext({
		mode: "rpc",
		hasUI: true,
		select: async (title: string, choices: string[]) => {
			offeredTitle = title;
			offeredChoices = choices;
			return choices[0];
		},
	});
	const answers = await askPlanModeQuestions(unsafeQuestions, context.ctx);
	assert.equal(offeredTitle, "Visible: Question 1");
	assert.equal(offeredChoices[0], "1. Unsafe — First choice.");
	assert.equal(answers?.[0]?.answer, rawLabel);
	assert.equal(answers?.[0]?.header, rawHeader);
	assert.equal(answers?.[0]?.question, control);
});

test("the adapter maps closed, stale, unsupported, error, and blank RPC results to cancellation", async () => {
	const closed = createPlanContext({ mode: "rpc", hasUI: true, select: async () => undefined });
	assert.equal(await askPlanModeQuestions([questions[0]], closed.ctx), undefined);

	let current = true;
	const stale = createPlanContext({
		mode: "rpc",
		hasUI: true,
		select: async () => {
			current = false;
			return "1. Small — Only the bug.";
		},
	});
	assert.equal(await askPlanModeQuestions([questions[0]], stale.ctx, () => current), undefined);

	const unsupported = createPlanContext({ mode: "print", hasUI: false });
	assert.equal(await askPlanModeQuestions([questions[0]], unsupported.ctx), undefined);

	const invalid = createPlanContext({ mode: "rpc", hasUI: true });
	assert.equal(await askPlanModeQuestions([], invalid.ctx), undefined);
	assert.match(invalid.notifications[0]?.message ?? "", /at least one question/u);

	const blank = createPlanContext({
		mode: "rpc",
		hasUI: true,
		select: async () => "3. Other (free-form)",
		editor: async () => "   ",
	});
	assert.equal(await askPlanModeQuestions([questions[0]], blank.ctx), undefined);
});

test("answerPlanModeQuestions revalidates session and Plan mode after the runner", async () => {
	let current = true;
	const replaced = createPlanContext({
		mode: "rpc",
		hasUI: true,
		select: async () => {
			current = false;
			return "1. Small — Only the bug.";
		},
	});
	const staleResult = await answerPlanModeQuestions([questions[0]], replaced.ctx, {
		isCurrent: () => current,
		isEnabled: () => true,
	});
	assert.ok("reason" in staleResult.details);
	assert.equal(staleResult.details.reason, "cancelled");
	assert.match(staleResult.content[0]?.text ?? "", /session changed/u);

	let enabled = true;
	const deactivated = createPlanContext({
		mode: "rpc",
		hasUI: true,
		select: async () => {
			enabled = false;
			return "1. Small — Only the bug.";
		},
	});
	const inactiveResult = await answerPlanModeQuestions([questions[0]], deactivated.ctx, {
		isCurrent: () => true,
		isEnabled: () => enabled,
	});
	assert.ok("reason" in inactiveResult.details);
	assert.equal(inactiveResult.details.reason, "plan_mode_inactive");
	assert.match(inactiveResult.content[0]?.text ?? "", /no longer active/u);
});

test("owner abort closes the Kit interaction without publishing answers", async () => {
	const controller = new AbortController();
	const tui = createTuiHarness({ width: 60, rows: 30 });
	const context = createPlanContext({
		mode: "tui",
		hasUI: true,
		custom: (factory: Parameters<typeof tui.custom>[0], opts?: unknown) => {
			assert.deepEqual(opts, { blocked: { kind: "question", message: "Plan question" } });
			return tui.custom(factory);
		},
		signal: controller.signal,
	});
	const running = askPlanModeQuestions(questions, context.ctx);
	await tui.waitForOpen();
	controller.abort(new DOMException("Session replaced", "AbortError"));
	assert.equal(await running, undefined);
	assert.equal(tui.isOpen, false);
});
