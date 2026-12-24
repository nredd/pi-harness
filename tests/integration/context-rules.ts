/** What a simulated fleet's requests must satisfy, and the byte counts the budget pins. */
import { realpathSync } from "node:fs";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { type Message, type ModelRequest, mark, NUDGE, type Run, TICKS, textOf } from "./orchestrator-sim.ts";

/** A way to waste context that needs no baseline to detect. See `violations`. */
export type Rule = "prefix" | "once" | "growth" | "wakes" | "isolation" | "compaction";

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
/** Content the harness plants to find it again. */
const MARKER = /\[\[[A-Z]+(?:_\d+)?\]\]/g;

/**
 * Where the compaction Pi reported rewrote the root's history: `at` is the root's first request after it, `end`
 * counts the summary and the unchanged kept messages that open it, and `history` is what it would have been.
 */
function rewrite(run: Run) {
	const [compaction] = run.compactions;
	if (!compaction) return undefined;
	const root = from(run, "root");
	const at = run.requests.slice(0, compaction.before).filter(({ actor }) => actor === "root").length;
	const [last, first] = [root[at - 1], root[at]];
	if (!last || !first) throw new Error(`Root request ${at} of ${root.length} can't be on both sides of the compaction`);
	const [old, next] = [segments(last).messages, segments(first).messages];
	const cut = old.findIndex((_, k) => k > 0 && old.slice(k).every((message, i) => message === next[i + 1]));
	const end = cut < 0 ? 1 : 1 + old.length - cut;
	const added = (root.at(-1) as ModelRequest).messages.slice(end);
	return { ...compaction, at, last, first, end, added, history: [...last.messages, ...added] };
}

/** An actor's last request. The root's holds its whole history, including what a compaction summarized. */
function finalRequest(run: Run, actor: string): ModelRequest {
	const last = from(run, actor).at(-1) as ModelRequest;
	const compacted = actor === "root" ? rewrite(run) : undefined;
	return compacted ? { ...last, messages: compacted.history } : last;
}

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
const usersIn = (messages: Message[]): Message[] => messages.filter(({ role }) => role === "user");

/** Every planted marker anywhere in these requests. */
const markers = (bodies: ModelRequest[]): Set<string> =>
	new Set(bodies.flatMap((body) => flat(body).join("\n").match(MARKER) ?? []));

/** Pi asks for at most one summary of each kind per compaction: the history's, and a cut turn's. */
function summaryViolations(run: Run): string[] {
	const asked = run.requests
		.filter(({ actor }) => actor === "summarizer")
		.map(({ body }) => textOf(body.messages[0] as Message));
	return Object.entries({ history: "<conversation>", "split turn": "# Conversation" }).flatMap(([kind, opening]) => {
		const count = asked.filter((text) => text.startsWith(opening)).length;
		return count > run.compactions.length
			? [`${count} ${kind} summaries asked for ${run.compactions.length} compactions`]
			: [];
	});
}

/** What the one compaction must leave behind. See `violations`. */
function compactionViolations(run: Run): string[] {
	const found = summaryViolations(run);
	const compacted = rewrite(run);
	if (!compacted) return found;
	const { summary, at, last, first, end, added } = compacted;
	if (run.compactions.length > 1) found.push(`compacted ${run.compactions.length} times`);
	// Pi's own wrapping of the summary it reported, so nothing can be added to that message.
	const [opening] = convertToLlm([{ role: "compactionSummary", summary, tokensBefore: 0, timestamp: 0 }]);
	if (textOf(first.messages[0] as Message) !== textOf(opening as Message))
		found.push("the summary doesn't open the history");
	if (end === 1) found.push("no kept message follows the summary unchanged");
	const summarized = markers(run.requests.filter(({ actor }) => actor === "summarizer").map(({ body }) => body));
	const carried = markers([first]);
	for (const marker of markers([last]))
		if (!summarized.has(marker) && !carried.has(marker)) found.push(`neither summarized nor kept ${marker}`);
	const later = markers(from(run, "root").slice(at));
	for (const marker of summarized) if (later.has(marker)) found.push(`root sent summarized ${marker} again`);
	const assignment = /"assignment":"([^"]+)"/.exec(last.messages.map(textOf).join("\n"))?.[1];
	const nudged = added.findIndex(isNudge);
	const accepted = added
		.slice(nudged)
		.flatMap(({ content }) => (Array.isArray(content) ? content : []))
		.some((block) => {
			// A rejected or stale call names the assignment too, but records no receipt.
			if (block.type !== "tool_result" || block.is_error) return false;
			const text = textOf({ content: block.content ?? "" });
			const { stale, receipt } = JSON.parse(text.startsWith("{") ? text : "{}");
			return !stale && receipt?.assignment === assignment && receipt.result === "external_wait";
		});
	if (!assignment || nudged < 0 || !accepted)
		found.push("root's watchdog assignment got no checkpoint after the compaction");
	return found;
}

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
 *   and newest user message for caching. The one exception is a compaction Pi reports: the root's next request
 *   may replace its messages.
 * - `once`: planted content and the skills list appear at most once per request, and the root ends up with all of
 *   its planted content.
 * - `growth`: every idle turn adds the same number of bytes.
 * - `wakes`: a prompt, a completion or a watchdog nudge explains each message put in front of the root,
 *   with at most one nudge after each of the others. A worker gets its brief and nothing else. Every
 *   request after an actor's first brings a new user message or tool result.
 * - `isolation`: every worker sent the same requests apart from its number, and the same as in `smaller`,
 *   the same fleet with fewer siblings.
 * - `compaction`: the history after it is Pi's summary message, then kept messages unchanged. Every planted
 *   marker was either summarized or is still there, nothing summarized is sent again, the root still answers a
 *   watchdog nudge for the same assignment, and Pi asks for no summary without a reported compaction.
 */
export function violations(run: Run, smaller?: Run): Partial<Record<Rule, string[]>> {
	const found: Partial<Record<Rule, string[]>> = {};
	const add = (rule: Rule, message: string) => {
		found[rule] = [...(found[rule] ?? []), message];
	};
	for (const actor of actorsOf(run)) {
		const requests = from(run, actor);
		const compacted = actor === "root" ? rewrite(run) : undefined;
		// A compaction may replace the messages, once. Everything ahead of them stays.
		const ahead = (body: ModelRequest) => [...flat({ ...body, messages: [] }), "messages"];
		for (const [n, body] of requests.slice(1).entries()) {
			const cut = compacted?.at === n + 1;
			const [previous, next] = [requests[n] as ModelRequest, body].map(cut ? ahead : flat) as [string[], string[]];
			const at = previous.findIndex((segment, i) => segment !== next[i]);
			if (at >= 0)
				add(
					"prefix",
					`${actor} request ${n + 1} changed segment ${at} of ${previous.length}: ${next[at]?.slice(0, 200)}`,
				);
		}
		let seen = 0;
		for (const [n, { tools, system, messages }] of requests.entries()) {
			const received = usersIn(messages);
			if (compacted?.at === n) seen = usersIn(messages.slice(0, compacted.end)).length;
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
			for (const [marker] of flat(body)
				.join("\n")
				.matchAll(/\[\[[A-Z]+(?:_\d+)?\]\]|<available_skills>/g))
				counts.set(marker, (counts.get(marker) ?? 0) + 1);
			for (const [marker, count] of counts) if (count > 1) add("once", `${actor} request ${n} has ${marker} x${count}`);
		}
	}
	for (const message of compactionViolations(run)) add("compaction", message);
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
