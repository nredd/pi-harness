import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Markdown, truncateToWidth } from "@earendil-works/pi-tui";
import { rowBullet } from "@nredd/pi-compact-tools/row";
import { isQuietPlanRow, type PlanRowTone, planToolRow, type ToolRenderContext } from "./tool-row.ts";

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
const EMPTY_COMPONENT: Component = { render: () => [], invalidate() {} };

function completionRowState(context?: ToolRenderContext): PlanCompletionRowState | undefined {
	if (!context?.state) return undefined;
	const bag = context.state as Record<symbol, PlanCompletionRowState | undefined>;
	let state = bag[COMPLETION_ROW_STATE];
	if (!state) {
		state = {};
		bag[COMPLETION_ROW_STATE] = state;
	}
	return state;
}

function isExportSnapshot(context?: ToolRenderContext): boolean {
	return Boolean(context?.executionStarted && context.argsComplete && context.isPartial && !context.lastComponent);
}

function singleLineComponent(line: () => string): Component {
	return {
		render: (width: number) => [truncateToWidth(line(), Math.max(1, width))],
		invalidate() {},
	};
}

function formatCompletionHeader(
	label: string,
	detail: string,
	expanded: boolean,
	theme?: Theme,
	quiet?: PlanRowTone,
): string {
	const glyph = expanded ? "\u25be" : "\u25b8";
	if (!theme) return `${glyph} ${label}${detail ? ` \u00b7 ${detail}` : ""}`;
	// A quiet row leads with a status bullet and is muted like collapsed tool activity; the plan title is its one accent.
	if (quiet) {
		return `${rowBullet(theme, quiet)} ${theme.fg("muted", `${label} \u00b7 `)}${theme.fg("accent", detail)}`;
	}
	const arrow = expanded ? theme.fg("accent", glyph) : theme.fg("dim", glyph);
	const title = theme.fg("toolTitle", theme.bold(label));
	if (!detail) return `${arrow} ${title}`;
	return `${arrow} ${title}${theme.fg("muted", " \u00b7 ")}${theme.fg("toolOutput", detail)}`;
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
 * A failed row keeps its error block.
 */
export function renderPlanModeCompletionCall(args: unknown, theme?: Theme, context?: ToolRenderContext): Component {
	const state = completionRowState(context);
	const exportSnapshot = isExportSnapshot(context);
	if (state) {
		state.hasCall = true;
		if (exportSnapshot) state.exportSnapshot = true;
	}
	const expanded = Boolean(context?.expanded);
	const quiet = isQuietPlanRow(expanded, Boolean(state?.exportSnapshot), context);
	const header = singleLineComponent(() => {
		if (expanded && state?.showingPlan) return formatCompletionHeader("plan proposed", "", true, theme);
		const resultPlan = planFromCompletionDetails(state?.result?.details);
		if (context?.isError && !resultPlan) {
			const errorText = state?.result ? planModeCompletionMarkdown(state.result) : "";
			const errorLine =
				errorText
					.split("\n")
					.find((text) => text.trim())
					?.trim() ?? "error";
			return formatCompletionHeader("plan error", errorLine, expanded, theme);
		}
		const rawPlan = isRecord(args) && typeof args.plan === "string" ? args.plan : resultPlan;
		const tone = context?.isPartial ? "live" : "done";
		return formatCompletionHeader("plan proposed", planTitle(rawPlan), expanded, theme, quiet ? tone : undefined);
	});
	return planToolRow(header, { quiet, exportSnapshot: Boolean(state?.exportSnapshot) }, theme, context);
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
			{ quiet: false, exportSnapshot: Boolean(state?.exportSnapshot) },
			theme,
			context,
		);
	}
	const line = plan
		? `plan proposed \u00b7 ${planTitle(plan)}`
		: (planModeCompletionMarkdown(result)
				.split("\n")
				.find((text) => text.trim()) ?? "plan");
	return planToolRow(
		singleLineComponent(() => line),
		{
			quiet: isQuietPlanRow(false, Boolean(state?.exportSnapshot), context),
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
