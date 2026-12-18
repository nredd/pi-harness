import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { type Component, Markdown } from "@earendil-works/pi-tui";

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

export function planModeCompleted(plan: string) {
	return {
		content: [{ type: "text" as const, text: `**Proposed Plan**\n\n${plan}` }],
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

export function planModeCompletionMarkdown(result: PlanModeCompletionRenderResult) {
	const content = result.content
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n")
		.trim();
	if (content) return content;
	const plan = planFromCompletionDetails(result.details);
	return plan ? `**Proposed Plan**\n\n${plan}` : "";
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

/** `renderCall`: the plan title, so the collapsed row's first segment is meaningful. */
export function renderPlanModeCompletionCall(args: unknown): Component {
	return { render: () => [planTitle(isRecord(args) ? args.plan : undefined)], invalidate() {} };
}

/**
 * `renderResult`: `plan proposed` collapsed, the full plan expanded. Stock core renders
 * the result on a separate row after the title from `renderCall`.
 */
export function renderPlanModeCompletion(result: PlanModeCompletionRenderResult, options?: { expanded?: boolean }) {
	if (options?.expanded) return new Markdown(planModeCompletionMarkdown(result), 0, 0, getMarkdownTheme());
	const plan = planFromCompletionDetails(result.details);
	const line = plan
		? "plan proposed"
		: (planModeCompletionMarkdown(result)
				.split("\n")
				.find((text) => text.trim()) ?? "plan");
	return { render: () => [line], invalidate() {} } satisfies Component;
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
