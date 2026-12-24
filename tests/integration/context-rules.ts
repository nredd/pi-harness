/** What a simulated fleet's requests must satisfy, and the byte counts the budget pins. */
import { realpathSync } from "node:fs";
import { type Message, type ModelRequest, mark, NUDGE, type Run, TICKS, textOf } from "./orchestrator-sim.ts";

/** A way to waste context that needs no baseline to detect. See `violations`. */
export type Rule = "prefix" | "once" | "growth" | "wakes" | "isolation";

/** Drop cache breakpoints, which move to the newest message without changing the cached prefix. */
const withoutBreakpoints = (value: unknown): string =>
	JSON.stringify(value, (key, inner) => (key === "cache_control" ? undefined : inner));

/** Replace what differs between equivalent runs: locations, identities, dates, durations and the host. */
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
		.replace(/Platform: \w+/g, "Platform: <PLATFORM>")
		.replace(/\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?Z?)?/g, "<DATE>");
}

/**
 * Split a request where the provider's prefix cache does: each tool, system block and message in order.
 * The cache also depends on the model, the thinking and effort settings and the tool choice, so those come first.
 */
function segments({ model, thinking, output_config, tool_choice, tools = [], system = [], messages }: ModelRequest) {
	return {
		settings: [JSON.stringify({ model, thinking, output_config, tool_choice })],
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
const from = (run: Run, actor: string): ModelRequest[] => {
	const requests = run.requests.filter((request) => request.actor === actor).map(({ body }) => body);
	if (requests.length === 0) throw new Error(`No requests from ${actor}`);
	return requests;
};
const actorsOf = (run: Run): string[] => ["root", ...Array.from({ length: run.workers }, (_, n) => `worker-${n}`)];

/** One actor's requests in a form that is equal across equivalent runs. */
export const normalized = (run: Run, actor: string): string[][] =>
	from(run, actor).map((body) => flat(body).map((segment) => normalize(segment, run.root)));

/** Every actor's normalized requests. Arrival order between actors is a race, so it isn't compared. */
export const transcript = (run: Run): Record<string, string[][]> =>
	Object.fromEntries(actorsOf(run).map((actor) => [actor, normalized(run, actor)]));

const COMPLETION = "<task-notification>";
const finalRequest = (run: Run, actor: string): ModelRequest => from(run, actor).at(-1) as ModelRequest;

/** Bytes the root's history gains in each idle turn, up to the next tick or the first completion, ignoring counters. */
function idleTurns(run: Run): number[] {
	const { messages } = segments(finalRequest(run, "root"));
	const history = messages.map((m) => normalize(m, run.root).replace(/(epoch\\*":\s*)\d+/g, "$10"));
	const edges = [...Array.from({ length: TICKS }, (_, n) => mark(`TICK_${n}`)), COMPLETION].map((edge) =>
		history.findIndex((m) => m.includes(edge)),
	);
	return edges.slice(1).map((end, n) => history.slice(edges[n], end).reduce((sum, m) => sum + Buffer.byteLength(m), 0));
}

const isPrompt = (m: Message): boolean => /\[\[(?:SCOPE|TICK_\d+)\]\]/.test(textOf(m));
/** A completion message carries one report for each notice in it. */
const isCompletion = (m: Message): boolean => {
	const notices = textOf(m).split(COMPLETION).length - 1;
	return notices > 0 && notices === [...textOf(m).matchAll(/\[\[REPORT_\d+\]\]/g)].length;
};
const isNudge = (m: Message): boolean => textOf(m).includes(NUDGE);
/** Messages the harness or the user put in front of an actor, which is every user message except tool results. */
const wakesOf = (run: Run, actor: string): Message[] =>
	finalRequest(run, actor).messages.filter(
		({ role, content }) =>
			role === "user" && !(Array.isArray(content) && content.some((block) => block.type === "tool_result")),
	);

/**
 * Check the rules that need no baseline.
 *
 * - `prefix`: each request starts with the same actor's previous one and marks its tools, system prompt
 *   and newest user message for caching. This scenario has no compaction or other event that may rewrite
 *   history, so there are no exceptions.
 * - `once`: planted content and the skills list appear at most once per request, no other lone `<name>` line
 *   appears twice in the system prompt, and the root ends up with all of its planted content.
 * - `growth`: every idle turn adds the same number of bytes.
 * - `wakes`: a prompt, a completion or a watchdog nudge explains each message put in front of the root,
 *   with at most one nudge after each of the others. A worker gets its brief and nothing else. Every
 *   request after an actor's first brings a new user message or tool result.
 * - `isolation`: every worker sent the same requests apart from its number, and the same as in `smaller`,
 *   the same fleet with fewer siblings.
 */
export function violations(run: Run, smaller?: Run): Partial<Record<Rule, string[]>> {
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
		let seen = 0;
		for (const [n, { tools, system, messages }] of requests.entries()) {
			const received = messages.filter(({ role }) => role === "user");
			if (received.length <= seen) add("wakes", `${actor} request ${n} has nothing new in it`);
			seen = received.length;
			const parts = {
				// Deferred tools follow the breakpoint, because they aren't part of the cached prompt.
				tools: tools?.filter((tool) => !tool.defer_loading).at(-1),
				"system prompt": system?.at(-1),
				"newest user message": received.at(-1),
			};
			for (const [name, part] of Object.entries(parts))
				if (!JSON.stringify(part ?? null).includes('"cache_control"'))
					add("prefix", `${actor} request ${n} has no cache breakpoint on its ${name}`);
		}
		for (const [n, body] of requests.entries()) {
			const counts = new Map<string, number>();
			// A section is a tag alone on its line, and only counts in the system prompt: messages may repeat one.
			const sections = (body.system ?? []).map((block) => textOf({ content: [block] })).join("\n");
			for (const [marker] of [
				...flat(body)
					.join("\n")
					.matchAll(/\[\[[A-Z]+(?:_\d+)?\]\]|<available_skills>/g),
				// The skills list is counted above, wherever it is.
				...sections.matchAll(/^<(?!available_skills>)[a-z][a-z0-9_-]*>$/gm),
			])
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
	const wakes = wakesOf(run, "root");
	const unexplained = [
		...wakes.filter((wake) => !isPrompt(wake) && !isCompletion(wake) && !isNudge(wake)),
		...actorsOf(run)
			.slice(1)
			.flatMap((worker, n) => wakesOf(run, worker).filter((wake) => !textOf(wake).includes(mark(`BRIEF_${n}`)))),
	];
	for (const wake of unexplained) add("wakes", `unexplained: ${textOf(wake).slice(0, 200)}`);
	for (const [n, wake] of wakes.entries())
		if (isNudge(wake) && (n === 0 || isNudge(wakes[n - 1] as Message)))
			add("wakes", `nudge ${n} follows no new prompt or completion`);
	const work = (worker: string) =>
		JSON.stringify(normalized(run, worker)).replace(/(\[\[(?:BRIEF|PAYLOAD|REPORT)_|payload-)\d+/g, "$1N");
	for (const worker of actorsOf(run).slice(2))
		if (work(worker) !== work("worker-0")) add("isolation", `${worker} sent different requests than worker-0`);
	if (smaller)
		for (const worker of actorsOf(smaller).slice(1))
			if (JSON.stringify(normalized(run, worker)) !== JSON.stringify(normalized(smaller, worker)))
				add("isolation", `${worker} sent different requests with ${run.workers} workers than with ${smaller.workers}`);
	return found;
}

/** Fixed costs in bytes of normalized JSON, plus the counts that multiply them. */
export function surface(run: Run) {
	const bytes = (parts: string[]) => parts.reduce((sum, part) => sum + Buffer.byteLength(normalize(part, run.root)), 0);
	const fixed = (actor: string) => {
		const requests = from(run, actor);
		const { tools, system, messages } = segments(requests[0] as ModelRequest);
		return {
			toolCount: tools.length,
			tools: bytes(tools),
			system: bytes(system),
			firstMessage: bytes(messages.slice(0, 1)),
			history: bytes(segments(finalRequest(run, actor)).messages),
			requests: requests.length,
		};
	};
	const wakes = wakesOf(run, "root");
	const completions = wakes.filter(isCompletion);
	const reports = bytes(
		completions.flatMap((m) => [...textOf(m).matchAll(/<result>([\s\S]*?)<\/result>/g)].map(([, text = ""]) => text)),
	);
	return {
		root: fixed("root"),
		worker: fixed("worker-0"),
		idleTurn: idleTurns(run)[0],
		nudges: wakes.filter(isNudge).length,
		// A report is payload and its wrapper is overhead, so they are counted apart.
		reports,
		completionOverhead: bytes(completions.map(withoutBreakpoints)) - reports,
	};
}
