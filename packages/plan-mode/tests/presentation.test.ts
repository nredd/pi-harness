import assert from "node:assert/strict";
import type { MessageRenderer, Theme } from "@earendil-works/pi-coding-agent";
import { initTheme, keyHint, keyText } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { createTuiHarness } from "@narumitw/pi-tui-kit/testing";
import { test, vi } from "vitest";
import planMode from "../src/plan-mode.ts";
import {
	AUTO_HANDOFF_MESSAGE_TYPE,
	AUTO_REVIEW_MESSAGE_TYPE,
	PLAN_MESSAGE_TYPE,
	planMessageParts,
	renderAutoHandoffMessage,
	renderAutoReviewMessage,
	renderPlanMessage,
	renderPlanModeWidget,
	sanitizePlanModeWidgetLine,
	showStoredPlan,
	updatePlanModeUi,
} from "../src/presentation.ts";
import type { DisabledPlanModeState, PlanModeState, PlanModeWorkflowToolPolicy } from "../src/state.ts";
import { createPlanContext, createPlanPi } from "./fixtures/support.ts";

const BASE_STATE: DisabledPlanModeState = {
	enabled: false,
	awaitingAction: false,
	declinedPlans: 0,
};

const PLAN_POLICY: PlanModeWorkflowToolPolicy = { kind: "automatic", allowedNames: [], resolved: true };

function fgTrackingTheme() {
	const calls: Array<{ role: string; text: string }> = [];
	const theme = {
		fg(role: string, text: string) {
			calls.push({ role, text });
			return `[${role}]${text}[/${role}]`;
		},
	} as unknown as Theme;
	return { calls, theme };
}

test("empty plan uses the inspector or its RPC and headless fallback", async () => {
	const mock = createPlanPi();
	let body: string | undefined;
	mock.bus.on("pi-harness:inspector:v1:open", (value) => {
		const payload = value as { body: string; claim: (handle: unknown) => void };
		body = payload.body;
		payload.claim({ update() {}, close() {}, closed: Promise.resolve() });
	});
	const lifecycle = { signal: new AbortController().signal, isCurrent: () => true };
	const tui = createPlanContext({ mode: "tui", hasUI: true });
	const tuiNotify = vi.spyOn(tui.ctx.ui, "notify");
	await showStoredPlan(mock.pi, tui.ctx, BASE_STATE, lifecycle);
	assert.match(body ?? "", /No completed plan/);
	assert.equal(tuiNotify.mock.calls.length, 0);
	const rpc = createPlanContext({ mode: "rpc", hasUI: true });
	await showStoredPlan(mock.pi, rpc.ctx, BASE_STATE, lifecycle);
	assert.deepEqual(rpc.notifications, [{ message: body, level: "info" }]);
	assert.deepEqual(await headlessShow("print", BASE_STATE), [`${body}\n`]);
});

/** Text `/plan show` writes to stderr without a UI; it must neither notify nor send a message. */
async function headlessShow(mode: string, state: PlanModeState) {
	const mock = createPlanPi();
	const { ctx, notifications } = createPlanContext({ mode, hasUI: false });
	const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	try {
		await showStoredPlan(mock.pi, ctx, state, { signal: new AbortController().signal, isCurrent: () => true });
		assert.deepEqual(notifications, []);
		assert.deepEqual(mock.sentMessages, []);
		return stderr.mock.calls.map(([text]) => String(text));
	} finally {
		stderr.mockRestore();
	}
}

test("renders an editor-style divider above bounded Plan mode content", () => {
	const roles: string[] = [];
	const theme = {
		fg(role: string, text: string) {
			roles.push(role);
			return text;
		},
	} as unknown as Theme;

	const lines = renderPlanModeWidget(["Plan mode: planning", "A longer status line"], theme, 12);

	assert.deepEqual(lines.map(stripTerminalSequences), ["─".repeat(12), "Plan mode: p", "A longer sta"]);
	assert.deepEqual(roles, ["borderMuted"]);
	assert.ok(lines.every((line) => visibleWidth(line) <= 12));
});

test("sanitizes terminal and bidi controls before truncating Plan mode content", () => {
	const hostile = "safe\u001b]8;;https://evil\u0007link\u001b]8;;\u0007\n界界\u202e";
	assert.equal(sanitizePlanModeWidgetLine(hostile), "safelink 界界");
});

test("plain planning state has no above-editor widget, only a colored footer chip", () => {
	const { calls, theme } = fgTrackingTheme();
	const context = createPlanContext({ hasUI: true, theme });
	const state: PlanModeState = { ...BASE_STATE, enabled: true, workflowToolPolicy: PLAN_POLICY };

	updatePlanModeUi(context.ctx, state);

	assert.equal(context.widgets.get("plan-mode-plan"), undefined);
	assert.equal(context.statuses.get("plan-mode"), "[accent]plan active[/accent]");
	assert.deepEqual(calls, [{ role: "accent", text: "plan active" }]);

	// A host whose theme is not initialized still gets an unstyled status.
	theme.fg = () => {
		throw new Error("Theme not initialized");
	};
	updatePlanModeUi(context.ctx, state);
	assert.equal(context.statuses.get("plan-mode"), "plan active");
});

test("a ready plan keeps its one-line widget and switches the footer chip to ready", () => {
	const { theme } = fgTrackingTheme();
	const context = createPlanContext({ hasUI: true, theme });
	const state: PlanModeState = {
		...BASE_STATE,
		enabled: true,
		workflowToolPolicy: PLAN_POLICY,
		latestPlan: "# Plan",
		awaitingAction: true,
	};

	updatePlanModeUi(context.ctx, state);

	assert.equal(context.statuses.get("plan-mode"), "[accent]plan ready[/accent]");
	const widget = context.widgets.get("plan-mode-plan");
	assert.ok(widget, "expected a widget for a ready plan");
});

test("implementing a plan has no above-editor widget, only a colored footer chip", () => {
	const { theme } = fgTrackingTheme();
	const context = createPlanContext({ hasUI: true, theme });
	const state: PlanModeState = {
		...BASE_STATE,
		activeImplementation: { id: "plan-1", plan: "# Plan", source: "plan_mode_complete", startedAt: 0 },
	};

	updatePlanModeUi(context.ctx, state);

	assert.equal(context.widgets.get("plan-mode-plan"), undefined);
	assert.equal(context.statuses.get("plan-mode"), "[accent]plan implementing[/accent]");
});

test("a saved plan keeps its one-line widget and switches the footer chip to saved", () => {
	const { theme } = fgTrackingTheme();
	const context = createPlanContext({ hasUI: true, theme });
	const state: PlanModeState = { ...BASE_STATE, savedPlan: { plan: "# Plan", source: "plan_mode_complete" } };

	updatePlanModeUi(context.ctx, state);

	assert.equal(context.statuses.get("plan-mode"), "[accent]plan saved[/accent]");
	const widget = context.widgets.get("plan-mode-plan");
	assert.ok(widget, "expected a widget for a saved plan");
});

test("clears the footer chip and widget once Plan mode is fully off", () => {
	const { theme } = fgTrackingTheme();
	const context = createPlanContext({ hasUI: true, theme });

	updatePlanModeUi(context.ctx, BASE_STATE);

	assert.equal(context.statuses.get("plan-mode"), undefined);
	assert.equal(context.widgets.get("plan-mode-plan"), undefined);
});

const PLAN = "Intro line\n\n## Ship the thing\n\n- step one\n- step two";

type PlanMessage = Parameters<MessageRenderer>[0];

function planMessage(overrides: Partial<PlanMessage> = {}): PlanMessage {
	return {
		role: "custom",
		customType: PLAN_MESSAGE_TYPE,
		content: `**Proposed Plan**\n\n${PLAN}`,
		display: true,
		timestamp: 0,
		...overrides,
	};
}

test("Show scrolls through saved and active plans without publishing a message", async () => {
	const plan = ["# First step", ...Array.from({ length: 60 }, (_, i) => `- Step ${i}`), "Last step"].join("\n");
	for (const [title, state] of [
		["Saved Plan", { ...BASE_STATE, savedPlan: { plan, source: "plan_mode_complete" } }],
		[
			"Active Implementation Plan",
			{ ...BASE_STATE, activeImplementation: { id: "sample", plan, source: "plan_mode_complete", startedAt: 0 } },
		],
	] as const) {
		const mock = createPlanPi();
		const owner = new AbortController();
		const tui = createTuiHarness({ width: 56, rows: 18 });
		try {
			const context = createPlanContext({ mode: "tui", hasUI: true, custom: tui.custom });
			const show = showStoredPlan(mock.pi, context.ctx, state, { signal: owner.signal, isCurrent: () => true });
			await tui.waitForOpen();
			const first = tui.render().join("\n");
			assert.ok(first.includes(title), first);
			assert.match(first, /First step/u);
			assert.doesNotMatch(first, /Last step/u);
			for (let page = 0; page < 12; page++) tui.send("\x1b[6~");
			assert.match(tui.render().join("\n"), /Last step/u);
			// A replaced session closes the viewer; otherwise Escape does.
			if (state.savedPlan) owner.abort();
			else tui.press("tui.select.cancel");
			await show;
			assert.equal(mock.sentMessages.length, 0);
			// A stale owner opens nothing.
			await showStoredPlan(mock.pi, context.ctx, state, { signal: owner.signal, isCurrent: () => false });
			await showStoredPlan(mock.pi, context.ctx, state, {
				signal: new AbortController().signal,
				isCurrent: () => false,
			});
			assert.equal(tui.openCount, 1);
			assert.equal(mock.sentMessages.length, 0);
		} finally {
			tui.dispose();
		}
	}
});

test("plans shown outside the TUI are reports, not session messages", async () => {
	const plan = { plan: PLAN, source: "plan_mode_complete" } as const;
	for (const [title, state] of [
		["Proposed Plan", { ...BASE_STATE, enabled: true, latestPlan: PLAN, workflowToolPolicy: PLAN_POLICY }],
		["Saved Plan", { ...BASE_STATE, savedPlan: plan }],
		[
			"Active Implementation Plan",
			{ ...BASE_STATE, activeImplementation: { ...plan, id: "active", startedAt: 1, retention: "keep" } },
		],
	] as [string, PlanModeState][]) {
		const expected = `**${title}**\n\n${PLAN}`;
		const mock = createPlanPi();
		const lifecycle = { signal: new AbortController().signal, isCurrent: () => true };
		// RPC, and an SDK host that binds a UI while keeping print mode.
		for (const mode of ["rpc", "print"]) {
			const context = createPlanContext({ mode, hasUI: true });
			await showStoredPlan(mock.pi, context.ctx, state, lifecycle);
			assert.deepEqual(context.notifications, [{ message: expected, level: "info" }]);
		}
		assert.deepEqual(mock.sentMessages, []);
		for (const mode of ["print", "json"]) assert.deepEqual(await headlessShow(mode, state), [`${expected}\n`]);
	}
});

test("planMessageParts prefers details and falls back to the legacy bold-title content", () => {
	assert.deepEqual(planMessageParts(planMessage({ details: { version: 1, title: "Active Plan", plan: "# X" } })), {
		version: 1,
		title: "Active Plan",
		plan: "# X",
	});
	assert.deepEqual(planMessageParts(planMessage()), { version: 1, title: "Proposed Plan", plan: PLAN });
	assert.deepEqual(planMessageParts(planMessage({ content: [{ type: "text", text: "**Saved Plan**\n\nbody" }] })), {
		version: 1,
		title: "Saved Plan",
		plan: "body",
	});
	assert.deepEqual(planMessageParts(planMessage({ content: "no title here" })), {
		version: 1,
		title: "Plan",
		plan: "no title here",
	});
});

test("the proposed-plan renderer collapses to `Title · heading` and expands to the full plan", () => {
	const liveTheme = {
		fg: (role: string, text: string) => `[${role}]${text}[/${role}]`,
		bold: (text: string) => `[b]${text}[/b]`,
	} as unknown as Theme;
	const options = { expanded: false, outputPad: 1, keyText, keyHint };
	const collapsed = renderPlanMessage(planMessage(), options, liveTheme).render(80);
	assert.deepEqual(collapsed, ["[b]Proposed Plan[/b][muted] · [/muted]Ship the thing"]);

	const headingless = renderPlanMessage(
		planMessage({ details: { version: 1, title: "Saved Plan", plan: "" } }),
		options,
		liveTheme,
	).render(80);
	assert.deepEqual(headingless, ["[b]Saved Plan[/b]"]);

	initTheme("dark");
	const expanded = renderPlanMessage(planMessage(), { ...options, expanded: true, outputPad: 0 }, liveTheme)
		.render(80)
		.map(stripTerminalSequences)
		.join("\n");
	assert.match(expanded, /Proposed Plan/u);
	assert.match(expanded, /Ship the thing/u);
	assert.match(expanded, /step one/u);
	assert.match(expanded, /step two/u);
});

test("plan mode registers the proposed-plan and auto-transition message renderers", () => {
	const mock = createPlanPi();
	planMode(mock.pi);
	assert.equal(mock.messageRenderers.get(PLAN_MESSAGE_TYPE), renderPlanMessage);
	assert.equal(mock.messageRenderers.get(AUTO_HANDOFF_MESSAGE_TYPE), renderAutoHandoffMessage);
	assert.equal(mock.messageRenderers.get(AUTO_REVIEW_MESSAGE_TYPE), renderAutoReviewMessage);
});

test("auto-handoff and auto-review renderers collapse to 1-line pills and expand to full Markdown", () => {
	const liveTheme = {
		fg: (role: string, text: string) => `[${role}]${text}[/${role}]`,
		bold: (text: string) => `[b]${text}[/b]`,
	} as unknown as Theme;
	const options = { expanded: false, outputPad: 1, keyText, keyHint };

	const handoffWithTitle = renderAutoHandoffMessage(
		planMessage({
			customType: AUTO_HANDOFF_MESSAGE_TYPE,
			content: "Plan mode is now disabled.\n\n# Ship feature",
			details: { generation: 2, title: "Ship feature", plan: "# Ship feature" },
		}),
		options,
		liveTheme,
	);
	handoffWithTitle.invalidate();
	assert.deepEqual(handoffWithTitle.render(120), ["[accent]Executing approved plan[/accent]"]);

	const handoffFromPlan = renderAutoHandoffMessage(
		planMessage({
			customType: AUTO_HANDOFF_MESSAGE_TYPE,
			content: "Body",
			details: { generation: 2, plan: "# Derived Heading\n\nDetails" },
		}),
		options,
		liveTheme,
	);
	assert.deepEqual(handoffFromPlan.render(120), ["[accent]Executing approved plan[/accent]"]);

	const handoffGeneric = renderAutoHandoffMessage(
		planMessage({ customType: AUTO_HANDOFF_MESSAGE_TYPE, content: "Body", details: undefined }),
		options,
		liveTheme,
	);
	assert.deepEqual(handoffGeneric.render(120), ["[accent]Executing approved plan[/accent]"]);

	const reviewWithDetails = renderAutoReviewMessage(
		planMessage({
			customType: AUTO_REVIEW_MESSAGE_TYPE,
			content: "[plan review]\nReason: API mismatch\n\nExecutor summary:\nDetails",
			details: { generation: 3, reason: "API mismatch", summary: "Details" },
		}),
		options,
		liveTheme,
	);
	reviewWithDetails.invalidate();
	assert.deepEqual(reviewWithDetails.render(120), ["[warning]Plan review[/warning][muted] · [/muted]API mismatch"]);

	const reviewFromContent = renderAutoReviewMessage(
		planMessage({
			customType: AUTO_REVIEW_MESSAGE_TYPE,
			content: [{ type: "text", text: "[plan review]\nReason: Schema drift\n\nSummary" }],
			details: undefined,
		}),
		options,
		liveTheme,
	);
	assert.deepEqual(reviewFromContent.render(120), ["[warning]Plan review[/warning][muted] · [/muted]Schema drift"]);

	const reviewNoReason = renderAutoReviewMessage(
		planMessage({ customType: AUTO_REVIEW_MESSAGE_TYPE, content: "Unstructured review", details: {} }),
		options,
		liveTheme,
	);
	assert.deepEqual(reviewNoReason.render(120), ["[warning]Plan review[/warning]"]);

	initTheme("dark");
	const expandedHandoff = renderAutoHandoffMessage(
		planMessage({ customType: AUTO_HANDOFF_MESSAGE_TYPE, content: "# Ship feature\n\n- step 1" }),
		{ ...options, expanded: true, outputPad: 0 },
		liveTheme,
	)
		.render(80)
		.map(stripTerminalSequences)
		.join("\n");
	assert.match(expandedHandoff, /Ship feature/u);
	assert.match(expandedHandoff, /step 1/u);

	const expandedReview = renderAutoReviewMessage(
		planMessage({ customType: AUTO_REVIEW_MESSAGE_TYPE, content: "[plan review]\nReason: Blocker" }),
		{ ...options, expanded: true, outputPad: 0 },
		liveTheme,
	)
		.render(80)
		.map(stripTerminalSequences)
		.join("\n");
	assert.match(expandedReview, /Blocker/u);
});
