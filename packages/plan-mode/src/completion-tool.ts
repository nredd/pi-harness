import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Markdown } from "@earendil-works/pi-tui";
import { isExportCall } from "@nredd/pi-compact-tools/row";
import {
	EMPTY_COMPONENT,
	failedPlanTone,
	isQuietPlanRow,
	planResultLine,
	planRowHeader,
	planRowState,
	planToolRow,
	singleLineComponent,
	type ToolRenderContext,
} from "./tool-row.ts";

export const PLAN_MODE_COMPLETE_TOOL_NAME = "plan_mode_complete";
/** Tool name for AGY-style Plan-Execute handoff from planning to execution. */
export const EXIT_PLAN_MODE_TOOL_NAME = "exit_plan_mode";
/** Tool name for executor-initiated `[plan review]` re-entry into Plan mode. */
export const REQUEST_PLAN_REVIEW_TOOL_NAME = "request_plan_review";
export const PLAN_MODE_COMPLETE_VERSION = 1;
export const PLAN_MODE_MAX_CHARS = 50_000;

/** JSON Schema for {@link REQUEST_PLAN_REVIEW_TOOL_NAME} parameters. */
export const REQUEST_PLAN_REVIEW_PARAMS = {
	type: "object",
	additionalProperties: false,
	required: ["reason", "summary"],
	properties: {
		reason: {
			type: "string",
			minLength: 1,
			maxLength: 2000,
			description: "Why the plan needs review or adjustment.",
		},
		summary: {
			type: "string",
			minLength: 1,
			maxLength: PLAN_MODE_MAX_CHARS,
			description: "Summary of progress, findings, blockers, or replan trigger encountered.",
		},
	},
} as const;

export type PlanModeCompletionDetails = {
	version: typeof PLAN_MODE_COMPLETE_VERSION;
	source: typeof PLAN_MODE_COMPLETE_TOOL_NAME;
	plan: string;
};

export const PLAN_MODE_COMPLETE_PARAMS = {
	type: "object",
	additionalProperties: false,
	required: ["plan"],
	properties: {
		plan: {
			type: "string",
			minLength: 1,
			maxLength: PLAN_MODE_MAX_CHARS,
			description: "The complete decision-ready implementation plan in Markdown.",
		},
	},
} as const;

type NormalizePlanModeCompletionResult = { ok: true; plan: string } | { ok: false; error: string };

export function normalizePlanModeCompletion(input: unknown): NormalizePlanModeCompletionResult {
	if (!isRecord(input) || typeof input.plan !== "string") {
		return { ok: false, error: "plan must be a string" };
	}
	const plan = input.plan.trim();
	if (!plan) return { ok: false, error: "plan must not be empty" };
	if (plan.length > PLAN_MODE_MAX_CHARS) {
		return {
			ok: false,
			error: `plan must not exceed ${PLAN_MODE_MAX_CHARS} characters`,
		};
	}
	return { ok: true, plan };
}

export function planFromCompletionDetails(value: unknown) {
	if (!isRecord(value)) return undefined;
	if (value.version !== PLAN_MODE_COMPLETE_VERSION || value.source !== PLAN_MODE_COMPLETE_TOOL_NAME) {
		return undefined;
	}
	const normalized = normalizePlanModeCompletion({ plan: value.plan });
	return normalized.ok ? normalized.plan : undefined;
}

/** Wrap a plan in the label that the tool response carries. */
function proposedPlanMarkdown(plan: string) {
	return `**Proposed Plan**\n\n${plan}`;
}

export function planModeCompleted(plan: string) {
	return {
		content: [{ type: "text" as const, text: proposedPlanMarkdown(plan) }],
		details: {
			version: PLAN_MODE_COMPLETE_VERSION,
			source: PLAN_MODE_COMPLETE_TOOL_NAME,
			plan,
		} satisfies PlanModeCompletionDetails,
		terminate: true,
	};
}

type PlanModeCompletionRenderResult = {
	content: Array<{ type: string; text?: string }>;
	details?: unknown;
};

interface PlanCompletionRowState {
	hasCall?: boolean;
	exportSnapshot?: boolean;
	showingPlan?: boolean;
	result?: PlanModeCompletionRenderResult;
}

const COMPLETION_ROW_STATE = Symbol("plan-mode-completion-row");

function completionRowState(context?: ToolRenderContext): PlanCompletionRowState | undefined {
	return planRowState<PlanCompletionRowState>(COMPLETION_ROW_STATE, context);
}

/** True only when a Plan completion tool row is quiet (not expanded, error, or export snapshot). */
export function isQuietPlanCompletionJoinable(context: {
	isError: boolean;
	expanded?: boolean;
	state?: unknown;
}): boolean {
	const rowState =
		typeof context.state === "object" && context.state !== null
			? (context.state as Record<symbol, PlanCompletionRowState | undefined>)[COMPLETION_ROW_STATE]
			: undefined;
	return isQuietPlanRow(Boolean(context.expanded), Boolean(rowState?.exportSnapshot), context);
}

export function planModeCompletionMarkdown(result: PlanModeCompletionRenderResult) {
	const content = result.content
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n")
		.trim();
	if (content) return content;
	const plan = planFromCompletionDetails(result.details);
	return plan ? proposedPlanMarkdown(plan) : "";
}

/** First Markdown heading of the plan, else its first non-empty line, else `plan`. */
export function planTitle(plan: unknown): string {
	if (typeof plan !== "string") return "plan";
	const lines = plan.split("\n").map((line) => line.trim());
	const heading = lines.find((line) => /^#{1,6}\s+\S/u.test(line));
	const title = (heading ?? lines.find(Boolean) ?? "")
		.replace(/^#{1,6}\s+/u, "")
		.replace(/[*_`]/gu, "")
		.trim();
	return title || "plan";
}

/**
 * `renderCall` (`renderShell: "self"`): renders one row with `paddingY: 0`:
 * `● plan proposed · <planTitle>` collapsed (`○` until the result arrives), a quiet indented line without a tint. Expanded above a
 * completed plan it is a shaded `▾ plan proposed` alone, because the Markdown body supplies the title.
 * A collapsed failed row is `✗` and error text on the same line, without a tint.
 */
export function renderPlanModeCompletionCall(args: unknown, theme?: Theme, context?: ToolRenderContext): Component {
	const state = completionRowState(context);
	const exportSnapshot = isExportCall(context);
	if (state) {
		state.hasCall = true;
		if (exportSnapshot) state.exportSnapshot = true;
	}
	// The header keeps this context, and must not keep the one drawn before it with it.
	if (context) context.lastComponent = undefined;
	const expanded = Boolean(context?.expanded);
	const quiet = isQuietPlanRow(expanded, Boolean(state?.exportSnapshot), context);
	const header = singleLineComponent(() => {
		const failed = failedPlanTone(expanded, Boolean(state?.exportSnapshot), context);
		if (expanded && state?.showingPlan) return planRowHeader("plan proposed", "", true, theme);
		const resultPlan = planFromCompletionDetails(state?.result?.details);
		if (context?.isError && !resultPlan) {
			const errorText = state?.result ? planModeCompletionMarkdown(state.result) : "";
			const errorLine =
				errorText
					.split("\n")
					.find((text) => text.trim())
					?.trim() ?? "error";
			return planRowHeader("plan error", errorLine, expanded, theme, failed);
		}
		const rawPlan = isRecord(args) && typeof args.plan === "string" ? args.plan : resultPlan;
		const tone = context?.isPartial ? "live" : "done";
		return planRowHeader("plan proposed", planTitle(rawPlan), expanded, theme, quiet ? tone : failed);
	});
	return planToolRow(header, { expanded, exportSnapshot: Boolean(state?.exportSnapshot) }, theme, context);
}

/**
 * `renderResult` (`renderShell: "self"`): in TUI collapsed mode, returns an empty component so the
 * row stays 1 line without duplicating the call header; expanded renders the full Markdown plan
 * inside a horizontal-only shaded `Box(outputPad, 0, paint)`. A collapsed row drawn here without a call
 * header is quiet unless it failed.
 */
export function renderPlanModeCompletion(
	result: PlanModeCompletionRenderResult,
	options?: { expanded?: boolean },
	theme?: Theme,
	context?: ToolRenderContext,
): Component {
	const state = completionRowState(context);
	if (state) {
		state.result = result;
		state.showingPlan = false;
	}
	const expanded = Boolean(options?.expanded);
	if (!expanded && state?.hasCall && !state.exportSnapshot) {
		return EMPTY_COMPONENT;
	}
	const plan = planFromCompletionDetails(result.details);
	if (expanded) {
		const markdown = planModeCompletionMarkdown(result);
		// Strip only the wrapper we generated. Keep any other tool output intact.
		const showPlan =
			plan && state?.hasCall && !state.exportSnapshot && !context?.isError && markdown === proposedPlanMarkdown(plan);
		if (state) state.showingPlan = Boolean(showPlan);
		return planToolRow(
			new Markdown(showPlan ? plan : markdown, 0, 0, getMarkdownTheme()),
			{ expanded, exportSnapshot: Boolean(state?.exportSnapshot) },
			theme,
			context,
		);
	}
	const line = plan
		? `plan proposed \u00b7 ${planTitle(plan)}`
		: (planModeCompletionMarkdown(result)
				.split("\n")
				.find((text) => text.trim()) ?? "plan");
	const failed = failedPlanTone(false, Boolean(state?.exportSnapshot), context);
	return planToolRow(
		singleLineComponent(() => planResultLine(line, theme, failed)),
		{
			expanded: false,
			exportSnapshot: Boolean(state?.exportSnapshot),
		},
		theme,
		context,
	);
}

type NormalizePlanReviewResult = { ok: true; reason: string; summary: string } | { ok: false; error: string };

/** Validate `request_plan_review` parameters. */
export function normalizePlanReviewRequest(input: unknown): NormalizePlanReviewResult {
	if (!isRecord(input) || typeof input.reason !== "string" || typeof input.summary !== "string") {
		return { ok: false, error: "reason and summary must be strings" };
	}
	const reason = input.reason.trim();
	const summary = input.summary.trim();
	if (!reason) return { ok: false, error: "reason must not be empty" };
	if (!summary) return { ok: false, error: "summary must not be empty" };
	return { ok: true, reason, summary };
}

/**
 * Extract `Re-plan if:` trigger bullets from a Markdown plan.
 * Supports both inline `Re-plan if: <trigger>` and a `Re-plan if:` heading/label followed by bullets.
 */
export function extractReplanTriggers(plan: string): string[] {
	const lines = plan.split(/\r?\n/u);
	const triggers: string[] = [];
	let collecting = false;
	for (const rawLine of lines) {
		const line = rawLine.trim();
		if (!collecting) {
			const match = /^(?:#{1,6}\s+)?(?:\*\*)?re-?plan\s+if\s*:(?:\*\*)?(?:\s*(.+))?$/iu.exec(line);
			if (!match) continue;
			collecting = true;
			const inline = match[1]?.trim();
			if (inline) triggers.push(inline);
			continue;
		}
		if (!line) {
			if (triggers.length > 0) break;
			continue;
		}
		const bullet = /^(?:[-*+]|\d+[.)])\s+(.+)$/u.exec(line);
		if (!bullet?.[1]) break;
		triggers.push(bullet[1].trim());
	}
	return triggers;
}

/** Build the `[plan review]` framing injected when the executor calls `request_plan_review`. */
export function formatPlanReviewPrompt(reason: string, summary: string): string {
	return `[plan review]
Reason: ${reason}

Executor summary:
${summary}

Review the executor's report in read-only planning mode, revise the plan or ask the user if needed, and call exit_plan_mode when ready to resume execution.`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
