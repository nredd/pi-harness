import type { Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { sanitizeTerminalText } from "./sanitize.ts";
import { isRecord, isStepStatus, type StepItem, type StepStatus, type StepsToolDetails } from "./types.ts";

/** Status glyph table for step rendering. */
export const STEP_GLYPH: Readonly<Record<StepStatus, string>> = {
	pending: "○",
	in_progress: "●",
	done: "✓",
	skipped: "⊘",
	failed: "✗",
};

/** Theme color role for each step status. */
export const STEP_COLOR: Readonly<Record<StepStatus, "dim" | "warning" | "success" | "muted" | "error">> = {
	pending: "dim",
	in_progress: "warning",
	done: "success",
	skipped: "muted",
	failed: "error",
};

const INLINE_TITLE_LIMIT = 40;

function compactTitle(title: string): string {
	const safe = sanitizeTerminalText(title);
	if (safe.length <= INLINE_TITLE_LIMIT) return safe;
	return `${safe.slice(0, INLINE_TITLE_LIMIT - 3).trimEnd()}...`;
}

function extractStepsFromDetails(details: unknown): readonly StepItem[] | undefined {
	if (!isRecord(details) || !Array.isArray(details.steps)) return undefined;
	const steps: StepItem[] = [];
	for (const item of details.steps) {
		if (!isRecord(item) || typeof item.title !== "string" || !isStepStatus(item.status)) return undefined;
		steps.push({ title: item.title, status: item.status });
	}
	return steps;
}

/** Render a compact 1-line `update_steps` tool call header. */
export function renderStepsCall(args: unknown, theme: Theme): Text {
	const title = theme.fg("toolTitle", theme.bold("update_steps"));
	if (!isRecord(args) || !Array.isArray(args.steps)) {
		return new Text(title, 0, 0);
	}
	const count = args.steps.length;
	const suffix = count === 0 ? "clear" : `${count} ${count === 1 ? "step" : "steps"}`;
	return new Text(`${title} ${theme.fg("dim", `(${suffix})`)}`, 0, 0);
}

/**
 * Render an `update_steps` tool result.
 *
 * Collapsed view shows a compact 1-line summary (`✓ <done> · ● <in_progress> [done/total]`).
 * Expanded view shows the full ordered checklist.
 */
export function renderStepsResult(
	result: { details?: unknown; content?: readonly { type: string; text?: string }[] },
	options: { expanded?: boolean; isError?: boolean },
	theme: Theme,
): Text {
	const details = isRecord(result.details) ? (result.details as Partial<StepsToolDetails>) : undefined;
	if (details?.error || options.isError) {
		const message = details?.error ?? result.content?.find((item) => item.type === "text")?.text ?? "";
		const newline = message.indexOf("\n");
		const lines = options.expanded ? message.split(/\r?\n/) : [newline < 0 ? message : message.slice(0, newline)];
		const text = lines.map(sanitizeTerminalText).join("\n");
		return new Text(theme.fg("error", text ? `✗ ${text}` : "✗"), 0, 0);
	}

	const steps = extractStepsFromDetails(result.details);
	if (!steps) {
		return new Text(theme.fg("success", "✓"), 0, 0);
	}
	const first = steps[0];
	if (!first) {
		return new Text(theme.fg("muted", "✓ Cleared steps"), 0, 0);
	}

	const doneCount = steps.filter((step) => step.status === "done").length;
	const counter = theme.fg("dim", `[${doneCount}/${steps.length}]`);

	if (options.expanded) {
		const lines = steps.map((step) => {
			const glyph = theme.fg(STEP_COLOR[step.status], STEP_GLYPH[step.status]);
			const label = sanitizeTerminalText(step.title);
			const styledTitle =
				step.status === "done" || step.status === "skipped"
					? theme.fg("muted", label)
					: step.status === "in_progress"
						? theme.fg("accent", label)
						: step.status === "failed"
							? theme.fg("error", label)
							: theme.fg("text", label);
			return `${glyph} ${styledTitle}`;
		});
		return new Text(`${theme.fg("toolTitle", "Steps")} ${counter}\n${lines.join("\n")}`, 0, 0);
	}

	const lastDone = [...steps].reverse().find((step) => step.status === "done");
	const active = steps.find((step) => step.status === "in_progress");
	const failed = steps.find((step) => step.status === "failed");
	const segments: string[] = [];

	if (lastDone) {
		segments.push(theme.fg("success", `${STEP_GLYPH.done} ${compactTitle(lastDone.title)}`));
	}
	if (active) {
		segments.push(theme.fg("warning", `${STEP_GLYPH.in_progress} ${compactTitle(active.title)}`));
	} else if (failed) {
		segments.push(theme.fg("error", `${STEP_GLYPH.failed} ${compactTitle(failed.title)}`));
	}
	if (segments.length === 0) {
		segments.push(theme.fg(STEP_COLOR[first.status], `${STEP_GLYPH[first.status]} ${compactTitle(first.title)}`));
	}

	const summary = segments.join(theme.fg("dim", " · "));
	return new Text(`${summary} ${counter}`, 0, 0);
}

/** Format the current step checklist for `/steps` and `/todos`. */
export function formatStepsChecklist(steps: readonly StepItem[]): string {
	if (steps.length === 0) return "No active steps.";
	const doneCount = steps.filter((step) => step.status === "done").length;
	const lines = [`Steps [${doneCount}/${steps.length}]`];
	for (const step of steps) {
		lines.push(`  ${STEP_GLYPH[step.status]} ${sanitizeTerminalText(step.title)} (${step.status})`);
	}
	return lines.join("\n");
}

/** Format the one-shot post-compaction reminder listing active steps. */
export function formatCompactionReminder(steps: readonly StepItem[]): string {
	const doneCount = steps.filter((step) => step.status === "done").length;
	const lines = [
		`[steps] Context was compacted. Current checklist [${doneCount}/${steps.length}]:`,
		...steps.map((step) => `- [${step.status}] ${sanitizeTerminalText(step.title)}`),
		"Keep updating the full ordered list via `update_steps` as you finish remaining steps.",
	];
	return lines.join("\n");
}

/** Format the once-per-prompt settle continuation reminder for `in_progress` steps. */
export function formatSettleReminder(inProgress: readonly StepItem[]): string {
	const lines = [
		"[steps] These steps are still marked `in_progress`:",
		...inProgress.map((step) => `- ${sanitizeTerminalText(step.title)}`),
		"Continue working on them now, or update their status via `update_steps` (`done`, `skipped`, or `failed`) before finishing.",
	];
	return lines.join("\n");
}
