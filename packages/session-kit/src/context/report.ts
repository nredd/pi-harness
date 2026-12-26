/**
 * What fills a model's context, as sizes only: no content, no paths, no arguments.
 * The analysis writes this report. `/context` and the context check read it.
 */

import { formatTokens, percent } from "../stats/format.ts";

/** Every row a report can have, with its name for the reader and the letter that stands for its color. */
export const CATEGORIES = {
	results: { label: "Tool results", letter: "R" },
	calls: { label: "Tool calls", letter: "C" },
	tools: { label: "Tool definitions", letter: "D" },
	agents: { label: "Subagent reports", letter: "S" },
	text: { label: "Agent text", letter: "A" },
	thinking: { label: "Thinking", letter: "T" },
	images: { label: "Images", letter: "M" },
	user: { label: "Your messages", letter: "U" },
	instructions: { label: "Instructions", letter: "I" },
	prompt: { label: "System prompt", letter: "P" },
	resent: { label: "Prompt sent again", letter: "G" },
	skills: { label: "Skill list", letter: "K" },
	summary: { label: "Summary", letter: "Y" },
	extensions: { label: "Extension messages", letter: "X" },
} as const;

export type Category = keyof typeof CATEGORIES;

/** One row: everything of a category that is in the context. */
export interface ContextRow {
	category: Category;
	tokens: number;
	/** How many parts it has, e.g. results or definitions. */
	count: number;
}

/** What a row is made of: a tool for results and calls, a package for definitions, a type for messages. */
export interface ContextSource extends ContextRow {
	name: string;
	/** The tools whose definitions these are, by name. Only set for definitions. */
	tools?: string[];
}

export interface ContextReport {
	version: 1;
	/** Messages of a session in this process, or what a session file says. */
	source: "live" | "session";
	/** `provider/id` of the model that answered last. Not set before the first reply. */
	model?: string;
	/** Tokens in the context. */
	used: number;
	/** Whether the provider reported `used`. An estimate before the first reply, after a compaction and after a model switch. */
	exact: boolean;
	/** The model's window, if it's known. */
	window?: number;
	/** Where the session compacts by itself, and whose limit that is. Not set while compaction is off. */
	compaction?: { tokens: number; by: "session-kit" | "pi" };
	/** Largest first, without empty ones. */
	rows: ContextRow[];
	/** `used` minus all rows. Shown as it is, never spread over them. Negative when the rows are too large. */
	unexplained: number;
	/** The parts of every row, largest first. */
	sources: ContextSource[];
	/** The largest single tool results, largest first. */
	largest: { tool: string; tokens: number }[];
}

/** The share of the context that may stay unexplained without a warning. */
export const MAX_UNEXPLAINED = 0.1;

/** What the table and the view both work out from a report, so that they say the same. */
export function summarize({ model, used, window, compaction, unexplained }: ContextReport) {
	/** Where the session compacts by itself, else the window: what shares are of. */
	const end = compaction?.tokens ?? window;
	const left = end === undefined ? undefined : end - used;
	const by = compaction?.by === "pi" ? "Pi compacts at" : "Compacts at";
	return {
		model: model ?? "No reply yet",
		end,
		left,
		compacts: compaction
			? `${by} ${formatTokens(compaction.tokens)}`
			: window
				? "Doesn't compact by itself"
				: undefined,
		room: left === undefined ? undefined : `${formatTokens(Math.abs(left))} ${left < 0 ? "over" : "left"}`,
		window: window ? `window ${formatTokens(window)}` : compaction ? undefined : "window unknown",
		/** The share that isn't explained, when it's worth a warning. */
		warn: Math.abs(unexplained) > used * MAX_UNEXPLAINED ? percent(Math.abs(unexplained), used) : undefined,
	};
}
