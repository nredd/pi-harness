/**
 * What fills a context: the messages of one request, and the replies after it, split into the rows of a
 * `ContextReport`. Pure, and it keeps no content.
 *
 * Only the total of a request is known, and it's exact. The growth from one request to the next is the size of what
 * was added in between, and a reply comes back at the size of its output. So characters only have to split one step.
 * Without such an anchor they are all there is, and the report isn't `exact`:
 * - before the first reply of a model
 * - after a compaction, where older replies counted a longer history. The growth between two kept ones still holds
 *
 * Counting thinking by the reported tokens and never by its text or signature, and summaries as `convertToLlm` sends
 * them, are ideas from `pi-context-view` (https://github.com/dimk90/pi-context-view, MIT). No code is taken from it.
 */

import { type ContextWithSystemEvent, convertToLlm } from "@earendil-works/pi-coding-agent";
import type { Category, ContextReport, ContextRow, ContextSource } from "./report.ts";

/** The transcript as Pi hands it to a provider's adapter, system messages included. */
export type Transcript = ContextWithSystemEvent["messages"];
type Message = Transcript[number];
type Of<Role extends Message["role"]> = Extract<Message, { role: Role }>;

/** What the analysis has to know of a model. */
export interface ModelFacts {
	window?: number;
	compaction?: ContextReport["compaction"];
	/** Whether later system messages stay where they are. Otherwise the adapter folds them into the first one. */
	keepsSystem?: boolean;
	/** Whether a tool that was removed stays declared, because later changes are sent as messages. */
	keepsTools?: boolean;
}

export interface ContextInput {
	messages: Transcript;
	/**
	 * When each compaction of the branch was made. Pi keeps the summary of the newest one only, so nothing in the
	 * messages marks the older ones.
	 */
	compactions?: readonly number[];
	/** `provider/id` of the model picked for the next request. Not set for a virtual one, which can be any. */
	selected?: string;
	facts: (model: string) => ModelFacts | undefined;
	/** The package a tool belongs to. */
	owner: (tool: string) => string;
}

/**
 * Characters per token by model family: a property of its tokenizer, measured on the growth between requests of real
 * sessions. Inside a family, prose, code, JSON and command output differ by 10 to 15%.
 */
const CHARS_PER_TOKEN: readonly (readonly [family: RegExp, ratio: number])[] = [
	[/claude/i, 2.4],
	[/gpt/i, 3.6],
	[/gemini/i, 3.1],
];
const OTHER_CHARS_PER_TOKEN = 4;

/** The ratio for `model`. */
export function charsPerToken(model = ""): number {
	return CHARS_PER_TOKEN.find(([family]) => family.test(model))?.[1] ?? OTHER_CHARS_PER_TOKEN;
}

/** What Pi counts for an image. The real size depends on the provider and the resolution. */
const IMAGE_TOKENS = 1_200;
/** How far the size of a step may be from its estimate, as a factor. What is past that isn't its parts. */
const TOLERANCE = 1.5;
/** Room for what a message has besides its text (its role, IDs), and for an image larger than usual. */
const FRAMING_TOKENS = 50;
const LARGE_IMAGE_TOKENS = 4_000;
/** How many single results a report lists. */
const LARGEST = 5;

/** The prompt sections that have a row of their own. Every other one is `prompt`. */
const SECTIONS: Readonly<Record<string, Category>> = { project_context: "instructions", skills: "skills" };

/** One thing in the context. `tokens` is an estimate until its step is settled. */
interface Part {
	category: Category;
	name: string;
	tokens: number;
	tool?: string;
}

const sum = (parts: readonly Part[]): number => parts.reduce((total, { tokens }) => total + tokens, 0);

/** Give `parts` the `size` of their step, as whole numbers that add up, as far as their estimates allow it. */
function settle(parts: readonly Part[], size: number): Part[] {
	const estimate = sum(parts);
	const room = parts.reduce((n, { category }) => n + (category === "images" ? LARGE_IMAGE_TOKENS : FRAMING_TOKENS), 0);
	const total = Math.round(Math.min(Math.max(size, estimate / TOLERANCE), estimate * TOLERANCE + room));
	// Without any text, the parts of a step are equally large.
	const share = (tokens: number) => (estimate > 0 ? tokens / estimate : 1 / parts.length);
	let [before, given] = [0, 0];
	return parts.map((part) => {
		before += share(part.tokens);
		const tokens = Math.round(before * total) - given;
		given += tokens;
		return { ...part, tokens };
	});
}

type Block = { type: string; text?: string };

/** The parts of one message's content: its text, and each image apart from it. */
function contentParts(content: string | readonly Block[], ratio: number, category: Category, name: string): Part[] {
	const blocks: readonly Block[] = typeof content === "string" ? [{ type: "text", text: content }] : content;
	const images = blocks.filter(({ type }) => type === "image");
	const chars = blocks
		.filter(({ type }) => type !== "image")
		.reduce((total, block) => total + (block.text ?? JSON.stringify(block)).length, 0);
	return [
		{ category, name, tokens: chars / ratio },
		...images.map((): Part => ({ category: "images", name, tokens: IMAGE_TOKENS })),
	];
}

/** Any message but a reply and a system message. What Pi leaves out of a request has no parts. */
function messageParts(message: Message, ratio: number): Part[] {
	const [sent] = convertToLlm([message]);
	if (!sent) return [];
	const parts = (category: Category, name: string) =>
		contentParts(sent.content as string | readonly Block[], ratio, category, name);
	switch (message.role) {
		case "toolResult":
			return parts("results", message.toolName);
		case "user":
			return parts("user", "message");
		case "bashExecution":
			return parts("user", "! command");
		case "compactionSummary":
			return parts("summary", "compaction");
		case "branchSummary":
			return parts("summary", "branch");
		default: {
			const { customType } = message as Of<"custom">;
			return parts(/^subagent/.test(customType) ? "agents" : "extensions", customType);
		}
	}
}

/** The parts of a reply but its thinking. */
function replyParts({ content }: Of<"assistant">, ratio: number): Part[] {
	return content.flatMap((block): Part[] => {
		if (block.type === "text") return [{ category: "text", name: "text", tokens: block.text.length / ratio }];
		if (block.type !== "toolCall") return [];
		const chars = block.name.length + JSON.stringify(block.arguments).length;
		return [{ category: "calls", name: block.name, tokens: chars / ratio }];
	});
}

const thinking = (tokens: number): Part[] => (tokens > 0 ? [{ category: "thinking", name: "thinking", tokens }] : []);

/** The visible text of a reply's thinking, or `undefined` without any thinking. */
function thought({ content }: Of<"assistant">): string | undefined {
	const blocks = content.filter((block) => block.type === "thinking");
	return blocks.length > 0 ? blocks.map((block) => block.thinking).join("") : undefined;
}

/** A reply with the size its provider reported. Its thinking is what's left when the provider doesn't say. */
function settleReply(message: Of<"assistant">, output: number, ratio: number): Part[] {
	const visible = replyParts(message, ratio);
	const rest = thought(message) === undefined ? 0 : Math.max(0, output - sum(visible));
	const hidden = Math.round(message.usage.reasoning || rest);
	return [...settle(visible, output - hidden), ...thinking(hidden)];
}

/** What a later system message does to a part that the head of the request already has. */
interface Change {
	category: Category;
	name: string;
	tool?: string;
	/** Tokens the request grows by. */
	by: number;
	gone?: true;
}

/**
 * Reads system messages in order. A tool counts once, at the size of its last definition. A section counts where it
 * was first sent, and in `resent` for every later value. What the adapter folds into the head instead, a section or a
 * removed tool, changes the part that is there.
 */
function systemReader({ owner }: ContextInput, { keepsSystem, keepsTools }: ModelFacts, ratio: number) {
	/** The estimated size of each section and definition in the head, by name. */
	const [sections, tools] = [new Map<string, number>(), new Map<string, number>()];
	return ({ content, sections: patch = {}, toolsAdded = [], toolsRemoved = [] }: Of<"system">) => {
		const parts = contentParts(content, ratio, "prompt", "system prompt").filter(({ tokens }) => tokens > 0);
		const changes: Change[] = [];
		for (const [name, value] of Object.entries(patch)) {
			const [tokens, held] = [(value?.length ?? 0) / ratio, sections.get(name)];
			const category = SECTIONS[name] ?? "prompt";
			if (held !== undefined && keepsSystem) {
				if (value) parts.push({ category: "resent", name, tokens });
				continue;
			}
			if (!value) {
				if (held !== undefined) changes.push({ category, name, by: -held, gone: true });
				sections.delete(name);
				continue;
			}
			if (held === undefined) parts.push({ category, name, tokens });
			else changes.push({ category, name, by: tokens - held });
			sections.set(name, tokens);
		}
		// A removal that comes with a new definition of the same name is one change of that tool.
		for (const { name } of toolsRemoved) {
			const held = tools.get(name);
			if (keepsTools || held === undefined || toolsAdded.some((tool) => tool.name === name)) continue;
			changes.push({ category: "tools", name: owner(name), tool: name, by: -held, gone: true });
			tools.delete(name);
		}
		for (const { name, description, parameters } of toolsAdded) {
			const tokens = JSON.stringify({ name, description, parameters }).length / ratio;
			const held = tools.get(name);
			const part = { category: "tools", name: owner(name), tool: name } as const;
			if (held === undefined) parts.push({ ...part, tokens });
			else changes.push({ ...part, by: tokens - held });
			tools.set(name, tokens);
		}
		return { parts, changes };
	};
}

/** `parts` with `changes` made to them, in order. */
function changed(parts: readonly Part[], changes: readonly Change[]): Part[] {
	return changes.reduce(
		(current, { category, name, tool, by, gone }) =>
			current.flatMap((part) => {
				if (part.category !== category || part.name !== name || part.tool !== tool) return [part];
				return gone ? [] : [{ ...part, tokens: Math.max(0, Math.round(part.tokens + by)) }];
			}),
		[...parts],
	);
}

const growth = (changes: readonly Change[]): number => changes.reduce((total, { by }) => total + by, 0);

const bySize = (a: { tokens: number }, b: { tokens: number }): number => b.tokens - a.tokens;

/** Add up parts that share a key, largest first, without empty ones. */
function group<Row extends ContextRow>(
	parts: readonly Part[],
	key: (part: Part) => string,
	start: (part: Part) => Row,
) {
	const rows = new Map<string, Row>();
	for (const part of parts) {
		const row = rows.get(key(part)) ?? start(part);
		row.tokens += part.tokens;
		row.count++;
		rows.set(key(part), row);
	}
	return [...rows.values()].filter(({ tokens }) => tokens > 0).sort(bySize);
}

/** The part of a reply's usage that says how large the context was. */
function sizeOf({ usage }: Of<"assistant">): { prompt: number; total: number } {
	const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
	return { prompt, total: usage.totalTokens || prompt + usage.output };
}

/** Split the context of `input.messages` into rows. See the top of the file for how sizes are found. */
export function analyzeContext(input: ContextInput): ContextReport {
	const { compactions = [], selected } = input;
	// Pi doesn't send failed replies again.
	const messages = input.messages.filter(
		(message) => message.role !== "assistant" || !["error", "aborted"].includes(message.stopReason),
	);
	const last = messages.filter((message) => message.role === "assistant").at(-1);
	const nameOf = ({ provider, model }: Of<"assistant">) => `${provider}/${model}`;
	const model = last && nameOf(last);
	const known = model ?? selected;
	const facts = (known && input.facts(known)) || {};
	// Pi checks the next request against the model that is picked, so its window and limit count.
	const next = (selected ? input.facts(selected) : facts) ?? {};
	const ratio = charsPerToken(known);
	const readSystem = systemReader(input, facts, ratio);
	// Pi sends the summary of the newest compaction only.
	const compactedAt = messages.find((message) => message.role === "compactionSummary")?.timestamp ?? 0;

	const settled: Part[] = [];
	/** What came since the last reply of this model, and before that what no reply has sized. */
	let [step, unsized]: [Part[], Part[]] = [[], []];
	/**
	 * Changes to the head: those that no reply has counted yet, and those to make to parts that were already
	 * settled at their earlier size.
	 */
	let [pending, later]: [Change[], Change[]] = [[], []];
	/** The tokens that `settled` stands for, with what it couldn't explain. */
	let covered = 0;
	let previous: { total: number; whole: boolean; at: number } | undefined;
	for (const message of messages) {
		if (message.role === "system") {
			const { parts, changes } = readSystem(message);
			step.push(...parts);
			pending.push(...changes);
			continue;
		}
		if (message.role !== "assistant") {
			step.push(...messageParts(message, ratio));
			continue;
		}
		const own = nameOf(message) === model;
		const { prompt, total } = sizeOf(message);
		if (!own || total <= 0) {
			// The thinking of another model isn't sent.
			step.push(...replyParts(message, ratio), ...thinking(own ? (thought(message) ?? "").length / ratio : 0));
			continue;
		}
		// A reply that a compaction kept has counted what came before it in a history that is gone.
		const whole = message.timestamp > compactedAt;
		/** What the prompt of this reply adds to, if that is known. */
		let before: number | undefined;
		if (whole) before = covered;
		// Between two kept replies the history grew by their difference, unless an older compaction is in between.
		else if (previous) {
			const { at: since, total: then } = previous;
			if (!compactions.some((at) => at > since && at <= message.timestamp)) before = then;
		}
		if (before !== undefined) {
			const size = prompt - before;
			const parts = whole ? [...unsized, ...step] : step;
			// Before the first reply that counted them, the changes are part of what it counted.
			if (previous) {
				settled.push(...settle(parts, size - growth(pending)));
				later.push(...pending);
			} else settled.push(...settle(changed(parts, pending), size));
			covered += size;
			if (whole) unsized = [];
			pending = [];
		} else unsized = [...unsized, ...step];
		step = [];
		settled.push(...settleReply(message, total - prompt, ratio));
		covered += total - prompt;
		previous = { total, whole, at: message.timestamp };
	}
	const rest = [...unsized, ...step].map((part) => ({ ...part, tokens: Math.round(part.tokens) }));
	const parts = changed([...settled, ...rest], [...later, ...pending]);
	const used = covered + sum(rest) + Math.round(growth(pending));

	return {
		version: 1,
		source: "live",
		...(model && { model }),
		used,
		exact:
			previous?.whole === true &&
			rest.length === 0 &&
			pending.length === 0 &&
			(selected === undefined || selected === model),
		...(next.window && { window: next.window }),
		...(next.compaction && { compaction: next.compaction }),
		rows: group(
			parts,
			({ category }) => category,
			({ category }): ContextRow => ({ category, tokens: 0, count: 0 }),
		),
		unexplained: used - sum(parts),
		sources: group(
			parts,
			({ category, name }) => `${category} ${name}`,
			({ category, name }): ContextSource => ({
				category,
				name,
				tokens: 0,
				count: 0,
				...(category === "tools" && {
					tools: parts.flatMap(({ tool, name: owner }) => (tool && owner === name ? [tool] : [])),
				}),
			}),
		),
		largest: parts
			.filter(({ category, tokens }) => category === "results" && tokens > 0)
			.sort(bySize)
			.slice(0, LARGEST)
			.map(({ name, tokens }) => ({ tool: name, tokens })),
	};
}
