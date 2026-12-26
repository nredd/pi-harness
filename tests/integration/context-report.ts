/** What `/context --json` said about the requests of a simulated fleet, against the bodies that arrived. */
import { charsPerToken } from "../../packages/session-kit/src/context/analysis.ts";
import type { Category, ContextReport } from "../../packages/session-kit/src/context/report.ts";
import { isPrompt } from "./context-rules.ts";
import { type Message, type ModelRequest, sent, WIRES } from "./context-wires.ts";
import { mark, type Run, textOf, windowFor } from "./orchestrator-sim.ts";

/** A way for the report to be wrong. See `misreports`. */
export type Check = "total" | "sections" | "tools" | "results" | "hidden" | "history" | "limit";

/** What Anthropic's adapter adds to the tools, to anchor those that are deferred. */
const PLACEHOLDER = "__pi_deferred_placeholder__";
/**
 * How far a size may be from the body's, as a share and in tokens for each part. The server reports the same few
 * tokens for every reply, so the size of a call lands on its result.
 */
const SHARE = 0.15;
const PART_TOKENS = 100;
/** A prompt section isn't split from anything, so it has less room. */
const SECTION_TOKENS = 10;
/** How far the total may be off. */
const TOTAL_SHARE = 0.05;
/** What the server reports for every reply, whatever its size. */
const REPLY_TOKENS = 3;
/** A top-level section of a system prompt: a tag alone on its line, up to where it closes. */
const SECTION = /^<([a-z][a-z0-9_-]*)>\n[\s\S]*?\n<\/\1>$/gm;

/** Something the body has: its text, and all of its bytes. */
interface Piece {
	name: string;
	chars: number;
	bytes: number;
	/** The position of its message. */
	at: number;
}

const pieceOf = (name: string, at: number, content: Message["content"], whole: unknown): Piece => {
	const bytes = Buffer.byteLength(typeof whole === "string" ? whole : JSON.stringify(whole));
	return { name, at, chars: textOf({ content }).length, bytes };
};

/** The body's calls, results and messages, each with what it's called there. */
function piecesOf({ messages }: ModelRequest) {
	const [calls, results, texts, users]: [Piece[], Piece[], Piece[], Piece[]] = [[], [], [], []];
	for (const [at, message] of messages.entries()) {
		const { role, content } = message;
		if (role !== "user" && role !== "assistant") continue;
		const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
		for (const block of blocks) {
			// Every format but Anthropic's has one item for each call and result.
			const piece = pieceOf(block.name ?? "", at, [block], blocks.length === 1 ? (sent(message) ?? block) : block);
			if (block.type === "tool_use") calls.push(piece);
			// Results come in the order of their calls, and not every format names them.
			else if (block.type === "tool_result") results.push({ ...piece, name: calls[results.length]?.name ?? "" });
			else if (role === "assistant") texts.push(piece);
		}
		if (role === "user" && !blocks.some(({ type }) => type === "tool_result"))
			users.push(pieceOf(userKind(message), at, content, sent(message) ?? message));
	}
	return { calls, results, texts, users };
}
/** To an agent, its brief is what the user typed. */
const userKind = (message: Message): string => {
	const text = textOf(message);
	if (text.includes(mark("SUMMARY"))) return "summary";
	return isPrompt(message) || text.startsWith("[[BRIEF_") ? "typed" : "hidden";
};

/** The sections of the body's system prompt by name. The text ahead of them is the preamble. */
function sectionsOf({ system = [] }: ModelRequest): [name: string, text: string][] {
	const prompt = system.map((block) => textOf({ content: [block] })).join("\n\n");
	const sections = [...prompt.matchAll(SECTION)].map(([text, name = ""]): [string, string] => [name, text]);
	const preamble = prompt.replace(SECTION, "").trim();
	return preamble ? [["preamble", preamble], ...sections] : sections;
}

/**
 * Check each report of a run with `inspect` and a limit, the root's and those it got about its workers. The body is
 * read apart from the analysis, and only what both can see is compared.
 *
 * - `total`: the size of the whole body.
 * - `sections`: the same prompt sections by name, none of them twice, and their size. A worker inherits the root's
 *   prompt as one text, its preamble. The body doesn't show where that ends, so there a section that the report
 *   doesn't name counts as part of the preamble, and only its size tells whether it's missing.
 * - `tools`: the same definitions by name, and their size.
 * - `results`: as many results of each tool, and their size.
 * - `hidden`: as many messages from the user as were typed, and as many from extensions and subagents as the rest,
 *   with their size.
 * - `history`: as many replies, calls and summaries, so nothing from before a compaction.
 * - `limit`: the model that answered last, its window and the limit it compacts at.
 *
 * The server counts four bytes a token. What no reply has counted yet is an estimate by the ratio of the model. The
 * check takes that ratio from the analysis, so it can't show that a ratio is wrong.
 */
export function misreports(run: Run): Partial<Record<Check, string[]>> {
	const found: Partial<Record<Check, string[]>> = {};
	if (run.contexts.length === 0) throw new Error("The run has no reports. Set `inspect`");
	const asked = run.contexts.map(({ at }) => at).filter((at) => run.requests[at]?.actor === "root");
	const rewritten = asked.find((at) => at >= (run.compactions[0]?.before ?? Number.POSITIVE_INFINITY));
	for (const { at, report } of run.contexts) {
		const add = (check: Check, message: string) => {
			found[check] = [...(found[check] ?? []), `${actor} request ${at} ${message}`];
		};
		const { actor, body } = run.requests[at] as Run["requests"][number];
		const { calls, results, texts, users } = piecesOf(body);
		const row = (...categories: Category[]) => {
			const rows = report.rows.filter(({ category }) => categories.includes(category));
			return { tokens: rows.reduce((n, { tokens }) => n + tokens, 0), count: rows.reduce((n, r) => n + r.count, 0) };
		};
		const answered = body.messages
			.map(({ role, content }) => role === "assistant" && content.length > 0)
			.lastIndexOf(true);
		// Without a window, the report didn't know the model either.
		const ratio = charsPerToken(report.window ? body.model : undefined);
		/** Compare a size with `pieces`: by their bytes once a reply has counted them, by their text before. */
		const size = (check: Check, what: string, tokens: number, pieces: Piece[], each = PART_TOKENS) => {
			const counted = ({ at: position }: Piece) => position < answered;
			const byText = ({ chars }: Piece) => chars / ratio;
			const byBytes = ({ bytes }: Piece) => bytes / 4;
			const sum = (of: (piece: Piece) => number) => pieces.reduce((n, piece) => n + of(piece), 0);
			const expected = sum((piece) => (counted(piece) ? byBytes(piece) : byText(piece)));
			// Right after a compaction only what lies between two kept replies has a counted size.
			const [low, high] =
				at === rewritten
					? [sum((p) => Math.min(byText(p), byBytes(p))), sum((p) => Math.max(byText(p), byBytes(p)))]
					: [expected, expected];
			const room = each * pieces.length;
			if (tokens < low * (1 - SHARE) - room || tokens > high * (1 + SHARE) + room)
				add(check, `has ${Math.round(expected)} tokens of ${what}, the report ${tokens}`);
		};
		const count = (check: Check, what: string, reported: number, actual: number) => {
			if (reported !== actual) add(check, `has ${actual} ${what}, the report ${reported}`);
		};

		const tools = (body.tools ?? []).filter(({ name }) => name !== PLACEHOLDER);
		// Before the first reply the text of the body. Then all of it, but what came after the last reply by its text,
		// and that reply at what the server said.
		const { tokens: whole } = run.requests[at] as Run["requests"][number];
		const text = [...(body.system ?? []).map((block) => textOf({ content: [block] })), ...body.messages.map(textOf)];
		let total = [(JSON.stringify(tools).length + text.join("").length) / ratio];
		if (answered >= 0) {
			const after = body.messages.slice(answered);
			const bytes = after.reduce((n, message) => n + Buffer.byteLength(sent(message) ?? JSON.stringify(message)), 0);
			const chars = after.slice(1).reduce((n, message) => n + textOf(message).length, 0);
			total = [whole - bytes / 4 + REPLY_TOKENS + chars / ratio];
		}
		// Right after a compaction, how much of it a reply has counted is for the analysis to say.
		if (at === rewritten) total = [whole, (whole * 4) / ratio];
		const [low, high] = [Math.min(...total), Math.max(...total)];
		if (report.used < low * (1 - TOTAL_SHARE) || report.used > high * (1 + TOTAL_SHARE))
			add("total", `has ${Math.round(low)} tokens in all, the report ${report.used}`);

		const prompt = report.sources.filter(({ category }) =>
			["prompt", "instructions", "skills", "resent"].includes(category),
		);
		const listedSections = prompt.map(({ name }) => name).sort();
		let sections = sectionsOf(body);
		if (actor !== "root") {
			const [[preamble = "", text = ""] = [], ...others] = sections;
			const inherited = others.filter(([name]) => !listedSections.includes(name));
			sections = others.filter(([name]) => listedSections.includes(name));
			sections.unshift([preamble, [text, ...inherited.map(([, part]) => part)].join("\n\n")]);
		}
		const sentSections = sections.map(([name]) => name).sort();
		if (listedSections.join() !== sentSections.join())
			add("sections", `has the sections ${sentSections.join(", ")}, the report ${listedSections.join(", ")}`);
		for (const [name, text] of sections) {
			const piece = { name, at: -1, chars: text.length, bytes: JSON.stringify(text).length - 2 };
			const tokens = prompt.find((source) => source.name === name)?.tokens ?? 0;
			size("sections", `the section ${name}`, tokens, [piece], SECTION_TOKENS);
		}

		const listed = report.sources.flatMap((source) => source.tools ?? []);
		const names = tools.map(({ name }) => name);
		for (const name of names) if (!listed.includes(name)) add("tools", `declares ${name}, the report doesn't`);
		for (const name of listed) if (!names.includes(name)) add("tools", `doesn't declare ${name}, the report does`);
		count("tools", "definitions", row("tools").count, tools.length);
		const definitions = tools.map((tool) => {
			const bytes = JSON.stringify(tool).length;
			return { name: tool.name, at: -1, chars: bytes, bytes };
		});
		size("tools", "definitions", row("tools").tokens, definitions);

		for (const name of new Set([...results.map((piece) => piece.name), ...sourcesOf(report, "results")])) {
			const own = results.filter((piece) => piece.name === name);
			const source = report.sources.find((s) => s.category === "results" && s.name === name);
			count("results", `results of ${name}`, source?.count ?? 0, own.length);
			size("results", `results of ${name}`, source?.tokens ?? 0, own);
		}

		const kind = (name: string) => users.filter((piece) => piece.name === name);
		count("hidden", "messages from the user", row("user").count, kind("typed").length);
		count("hidden", "hidden messages", row("extensions", "agents").count, kind("hidden").length);
		size("hidden", "hidden messages", row("extensions", "agents").tokens, kind("hidden"));

		count("history", "replies with text", row("text").count, texts.length);
		count("history", "calls", row("calls").count, calls.length);
		count("history", "summaries", row("summary").count, kind("summary").length);

		// Behind a router nobody knows the model before it answers.
		if (answered < 0) continue;
		const model = `${WIRES[run.wire].provider}/${body.model}`;
		if (report.model !== model) add("limit", `went to ${model}, the report names ${report.model}`);
		const limit = report.compaction?.tokens;
		if (limit !== run.trigger || report.compaction?.by !== "session-kit")
			add("limit", `compacts at ${run.trigger}, the report says ${limit} by ${report.compaction?.by}`);
		if (report.window !== windowFor(run.trigger ?? 0))
			add("limit", `has a window of ${windowFor(run.trigger ?? 0)}, the report says ${report.window}`);
	}
	return found;
}

const sourcesOf = (report: ContextReport, category: Category): string[] =>
	report.sources.filter((source) => source.category === category).map(({ name }) => name);
