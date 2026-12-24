/** What a simulated fleet's requests must satisfy, and the byte counts the budget pins. */
import { realpathSync } from "node:fs";
import { type Message, type ModelRequest, mark, type Run, report, TICKS, textOf } from "./orchestrator-sim.ts";

export type Rule = "prefix" | "once" | "growth" | "wakes";

/** Drop cache breakpoints, which move to the newest message without changing the cached prefix. */
const withoutBreakpoints = (value: unknown): string =>
	JSON.stringify(value, (key, inner) => (key === "cache_control" ? undefined : inner));

/** Replace what differs between equivalent runs: locations, identities, dates and durations. */
function normalize(text: string, root: string): string {
	let result = text;
	for (const [path, name] of [
		[root, "<ROOT>"],
		[realpathSync("."), "<REPO>"],
	] as const)
		result = result.replaceAll(path, name).replaceAll(path.slice(1).replaceAll("/", "-"), name);
	return result
		.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "<UUID>")
		.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{3}(?![0-9a-f])/g, "<AGENT>")
		.replace(/toolu_\d+_\d+/g, "<CALL>")
		.replace(/<duration_ms>\d+/g, "<duration_ms>0")
		.replace(/\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?Z?)?/g, "<DATE>");
}

/** Split a request where the provider's prefix cache does: each tool, system block and message in order. */
function segments({ tools = [], system = [], messages }: ModelRequest) {
	return {
		tools: tools.map(withoutBreakpoints),
		system: system.map(withoutBreakpoints),
		messages: messages.map(({ content, ...rest }) =>
			withoutBreakpoints({
				...rest,
				content: typeof content === "string" ? [{ type: "text", text: content }] : content,
			}),
		),
	};
}
const flat = (body: ModelRequest): string[] => Object.values(segments(body)).flat();
const from = (run: Run, actor: string): ModelRequest[] =>
	run.requests.filter((request) => request.actor === actor).map(({ body }) => body);
const actorsOf = (run: Run): string[] => ["root", ...Array.from({ length: run.workers }, (_, n) => `worker-${n}`)];

/** One actor's requests in a form that is equal across equivalent runs. */
export const normalized = (run: Run, actor: string): string[][] =>
	from(run, actor).map((body) => flat(body).map((segment) => normalize(segment, run.root)));

/** Every actor's normalized requests. Arrival order between actors is a race, so it isn't compared. */
export const transcript = (run: Run): Record<string, string[][]> =>
	Object.fromEntries(actorsOf(run).map((actor) => [actor, normalized(run, actor)]));

const finalRequest = (run: Run, actor: string): ModelRequest => {
	const last = from(run, actor).at(-1);
	if (!last) throw new Error(`No requests from ${actor}`);
	return last;
};

/** Bytes the root's history gains per idle turn, from one tick to the next, ignoring counters. */
function idleTurns(run: Run): number[] {
	const { messages } = segments(finalRequest(run, "root"));
	const history = messages.map((m) => normalize(m, run.root).replace(/(epoch\\*":\s*)\d+/g, "$10"));
	const starts = Array.from({ length: TICKS }, (_, n) => history.findIndex((m) => m.includes(mark(`TICK_${n}`))));
	return starts
		.slice(1)
		.map((end, n) => history.slice(starts[n], end).reduce((sum, m) => sum + Buffer.byteLength(m), 0));
}

const isPrompt = (m: Message): boolean => /\[\[(?:SCOPE|TICK_\d+)\]\]/.test(textOf(m));
const isCompletion = (m: Message): boolean => textOf(m).includes("<task-notification>");
const isNudge = (m: Message): boolean => textOf(m).includes("Orchestrator watchdog:");
/** Messages that started or extended a root turn, which is every user message except tool results. */
const wakesOf = (run: Run): Message[] =>
	finalRequest(run, "root").messages.filter(
		({ role, content }) =>
			role === "user" && !(Array.isArray(content) && content.some((block) => block.type === "tool_result")),
	);

/**
 * Check the rules that need no baseline.
 *
 * - `prefix`: each request starts with the same actor's previous one. This scenario has no compaction
 *   or other event that may rewrite history, so there are no exceptions.
 * - `once`: planted content appears at most once per request, and the root ends up with all of its own.
 * - `growth`: every idle turn adds the same number of bytes.
 * - `wakes`: a prompt, a completion or a watchdog nudge explains each root wake, with at most one
 *   nudge for each of the others.
 */
export function violations(run: Run): Partial<Record<Rule, string[]>> {
	const found: Partial<Record<Rule, string[]>> = {};
	const add = (rule: Rule, message: string) => {
		found[rule] = [...(found[rule] ?? []), message];
	};
	for (const actor of actorsOf(run)) {
		const requests = from(run, actor);
		const sent = requests.map(flat);
		for (const [n, next] of sent.slice(1).entries()) {
			const previous = sent[n] as string[];
			const at = previous.findIndex((segment, i) => segment !== next[i]);
			if (at >= 0)
				add(
					"prefix",
					`${actor} request ${n + 1} changed segment ${at} of ${previous.length}: ${next[at]?.slice(0, 200)}`,
				);
		}
		for (const [n, body] of requests.entries()) {
			const counts = new Map<string, number>();
			for (const [marker] of flat(body)
				.join("\n")
				.matchAll(/\[\[[A-Z]+(?:_\d+)?\]\]/g))
				counts.set(marker, (counts.get(marker) ?? 0) + 1);
			for (const [marker, count] of counts) if (count > 1) add("once", `${actor} request ${n} has ${marker} x${count}`);
		}
	}
	const final = flat(finalRequest(run, "root")).join("\n");
	const each = (count: number, ...names: string[]) =>
		names.flatMap((name) => Array.from({ length: count }, (_, n) => mark(`${name}_${n}`)));
	for (const marker of [
		...["SCOPE", "RULES", "MEMORY"].map(mark),
		...each(TICKS, "TICK", "NOTE"),
		...each(run.workers, "BRIEF", "REPORT"),
	])
		if (!final.includes(marker)) add("once", `root lost ${marker}`);
	const turns = idleTurns(run);
	if (new Set(turns).size > 1) add("growth", `idle turns added ${turns.join(", ")} bytes`);
	const wakes = wakesOf(run);
	for (const wake of wakes)
		if (!isPrompt(wake) && !isCompletion(wake) && !isNudge(wake))
			add("wakes", `unexplained: ${textOf(wake).slice(0, 200)}`);
	const nudges = wakes.filter(isNudge).length;
	const causes = wakes.filter((wake) => isPrompt(wake) || isCompletion(wake)).length;
	if (nudges > causes) add("wakes", `${nudges} nudges for ${causes} prompts and completions`);
	return found;
}

/** Fixed costs in bytes of normalized JSON, plus the counts that multiply them. */
export function surface(run: Run) {
	const bytes = (parts: string[]) => parts.reduce((sum, part) => sum + Buffer.byteLength(normalize(part, run.root)), 0);
	const fixed = (actor: string) => {
		const [first] = from(run, actor);
		if (!first) throw new Error(`No requests from ${actor}`);
		const { tools, system, messages } = segments(first);
		return {
			toolCount: tools.length,
			tools: bytes(tools),
			system: bytes(system),
			firstMessage: bytes(messages.slice(0, 1)),
			requests: from(run, actor).length,
		};
	};
	const wakes = wakesOf(run);
	const reports = bytes(Array.from({ length: run.workers }, (_, n) => report(n)));
	return {
		root: fixed("root"),
		worker: fixed("worker-0"),
		idleTurn: idleTurns(run)[0],
		nudges: wakes.filter(isNudge).length,
		// A report is payload and its wrapper is overhead, so they are counted apart.
		reports,
		completionOverhead: bytes(wakes.filter(isCompletion).map(withoutBreakpoints)) - reports,
	};
}
