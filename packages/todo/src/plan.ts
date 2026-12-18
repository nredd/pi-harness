import { MAX_STEPS, MAX_TITLE_LENGTH, type StepItem } from "./types.ts";

const CONTEXT_LABEL =
	/^(summary|overview|context|background|(key )?findings|not adopted|non-goals|out of scope|assumptions|risks|re-?plan if|open questions|notes|references|alternatives( considered)?|rejected|decisions?|scope|diagnosis|current state|constraints|defaults?|goals?|success criteria|intent|compatibility|rationale|approved)\b/i;

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const BULLET = /^(?:[-*+]|\d+[.)])\s+(.*)$/;
const FENCE_OPEN = /^\s*(`{3,}|~{3,})/;

function plainLabel(text: string): string {
	return text
		.replace(/[*_`]/g, "")
		.replace(/^\d+(?:\.\d+)*[.)]?\s+/, "")
		.trim();
}

function isContextLabel(text: string): boolean {
	return CONTEXT_LABEL.test(plainLabel(text));
}

function cleanStepTitle(raw: string): string {
	const cleaned = raw
		.replace(/`+/g, "")
		.replace(/\*\*(.+?)\*\*/g, "$1")
		.replace(/__(.+?)__/g, "$1")
		.replace(/\*(.+?)\*/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
	if (cleaned.length <= MAX_TITLE_LENGTH) return cleaned;
	return `${cleaned.slice(0, MAX_TITLE_LENGTH - 3).trimEnd()}...`;
}

function indentOf(line: string): number {
	return line.length - line.trimStart().length;
}

/**
 * Extract up to {@link MAX_STEPS} concise imperative step titles from an approved
 * Markdown plan, skipping context sections (`Summary`, `Risks`, `Assumptions`,
 * `Re-plan if`, etc.) and fenced code blocks. All extracted steps start as
 * `"pending"`.
 */
export function extractPlanSteps(markdown: string): StepItem[] {
	const steps: StepItem[] = [];
	const headings: { level: number; text: string; context: boolean }[] = [];
	let sectionSkipped = false;
	let listSkipped = false;
	let sectionHasBullets = false;
	let sectionHasProse = false;
	let currentBulletIndent: number | undefined;
	let fence: { char: "`" | "~"; length: number } | undefined;

	const pushStep = (rawTitle: string): void => {
		if (steps.length >= MAX_STEPS) return;
		const title = cleanStepTitle(rawTitle);
		if (title.length === 0) return;
		steps.push({ title, status: "pending" });
	};

	const flushSection = (): void => {
		if (!sectionSkipped && !sectionHasBullets && sectionHasProse) {
			const nearestWorkHeading = [...headings].reverse().find((h) => h.level > 1);
			if (nearestWorkHeading) pushStep(nearestWorkHeading.text);
		}
		sectionHasBullets = false;
		sectionHasProse = false;
		currentBulletIndent = undefined;
		listSkipped = false;
	};

	for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
		const fenceMatch = FENCE_OPEN.exec(line)?.[1];
		if (fence) {
			if (fenceMatch && fenceMatch[0] === fence.char && fenceMatch.length >= fence.length) {
				fence = undefined;
			}
			continue;
		}
		if (fenceMatch) {
			fence = { char: fenceMatch[0] as "`" | "~", length: fenceMatch.length };
			continue;
		}

		const indent = indentOf(line);
		const headingMatch = indent === 0 ? HEADING.exec(line) : null;
		if (headingMatch?.[1] && headingMatch[2]) {
			flushSection();
			const level = headingMatch[1].length;
			const text = headingMatch[2];
			for (let top = headings.at(-1); top && top.level >= level; top = headings.at(-1)) {
				headings.pop();
			}
			headings.push({ level, text, context: isContextLabel(text) });
			sectionSkipped = headings.some((h) => h.level > 1 && h.context);
			continue;
		}

		const trimmed = line.trim();
		if (trimmed.length === 0) continue;

		if (currentBulletIndent !== undefined && indent > currentBulletIndent) {
			continue;
		}

		const bulletMatch = indent <= 3 ? BULLET.exec(line.trimStart()) : null;
		if (bulletMatch?.[1] !== undefined) {
			currentBulletIndent = indent;
			if (!sectionSkipped && !listSkipped) {
				sectionHasBullets = true;
				pushStep(bulletMatch[1]);
			}
			continue;
		}

		currentBulletIndent = undefined;
		if (sectionSkipped) continue;
		if (isContextLabel(trimmed) && /:\s*$/.test(trimmed)) {
			listSkipped = true;
			continue;
		}
		listSkipped = false;
		sectionHasProse = true;
	}

	flushSection();
	return steps;
}
