/** What a simulated fleet's requests must satisfy, and the byte counts the budget pins. */
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { convertToLlm, stripFrontmatter } from "@earendil-works/pi-coding-agent";
import { createDeclineContractMessage } from "../../packages/plan-mode/src/decline-contract.ts";
import { FINALIZE_PLAN_PROMPT } from "../../packages/plan-mode/src/finalization-request.ts";
import { formatHistoryImplementationPrompt } from "../../packages/plan-mode/src/fresh-implementation.ts";
import { formatImplementationHandoff, PLAN_CLEARED_MESSAGE } from "../../packages/plan-mode/src/message-transform.ts";
import { modeContractContent } from "../../packages/plan-mode/src/mode-contract.ts";
import { kickoffPrompt, newGoal } from "../../packages/session-kit/src/goal/state.ts";
import { nudgeText } from "../../packages/session-kit/src/watchdog/index.ts";
import { BACKGROUND_WAKE_HEADER, formatBackgroundWake } from "../../packages/subagents/src/background-wake.ts";
import { RESULT_FRAMING } from "../../packages/subagents/src/notification-result.ts";
import type { AgentRecord } from "../../packages/subagents/src/types.ts";
import { type Message, type ModelRequest, sent, WIRES } from "./context-wires.ts";
import { mark, NUDGE, planText, type Run, SCOPE_ARGS, STANDING, SUMMARIES, TICKS, textOf } from "./orchestrator-sim.ts";

/** A way to waste context that needs no baseline to detect. See `violations`. */
export type Rule = "prefix" | "once" | "growth" | "wakes" | "isolation" | "compaction" | "trigger";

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
		.replace(/(?:toolu|call|fc)_\d+_\d+|msg_\d+/g, "<CALL>")
		.replace(/<duration_ms>\d+/g, "<duration_ms>0")
		.replace(/Platform: \w+/g, "Platform: <PLATFORM>")
		.replace(/\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?Z?)?/g, "<DATE>");
}

/**
 * Split a request where the provider's prefix cache does: each tool, system block and message in order.
 * The cache also depends on the model, the thinking and effort settings and the tool choice, so those come first.
 */
function segments(body: ModelRequest) {
	const { model, thinking, output_config, tool_choice, settings, tools = [], system = [], messages } = body;
	return {
		// The output cap is left out, as Anthropic's `max_tokens` is: it changes what is generated, not the prefix,
		// and Pi lowers it as the context nears a model's window.
		settings: [
			JSON.stringify({ model, thinking, output_config, tool_choice, settings }, (key, inner) =>
				key === "max_output_tokens" ? undefined : inner,
			),
		],
		tools: tools.map(withoutBreakpoints),
		system: system.map(withoutBreakpoints),
		messages: messages.map(
			(message) =>
				sent(message) ??
				withoutBreakpoints({
					...message,
					content: typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content,
				}),
		),
	};
}
/** The lifetime of each cache breakpoint in `value`, in request order. Anthropic's default is five minutes. */
const lifetimes = (value: unknown): string[] => {
	const found: string[] = [];
	JSON.stringify(value, (key, inner) => {
		if (key === "cache_control") found.push(inner.ttl ?? "5m");
		return inner;
	});
	return found;
};
const flat = (body: ModelRequest): string[] => Object.values(segments(body)).flat();
const sentBy = (run: Run, actor: string): ModelRequest[] =>
	run.requests.filter((request) => request.actor === actor).map(({ body }) => body);
const from = (run: Run, actor: string): ModelRequest[] => {
	const requests = sentBy(run, actor);
	if (requests.length === 0) throw new Error(`No requests from ${actor}`);
	return requests;
};
const numbered = (kind: string, count: number): string[] => Array.from({ length: count }, (_, n) => `${kind}-${n}`);
const actorsOf = (run: Run): string[] => [
	"root",
	...numbered("worker", run.workers),
	...numbered("nested", run.nested ? run.workers : 0),
];
/** The mark that only an agent's brief holds. A nested agent's is in its caller's history too. */
const briefOf = (actor: string): string => {
	const [kind, n] = actor.split("-");
	return mark(`${kind === "worker" ? "BRIEF" : "NEST"}_${n}`);
};

/** One actor's requests in a form that is equal across equivalent runs. */
export const normalized = (run: Run, actor: string): string[][] =>
	from(run, actor).map((body) => flat(body).map((segment) => normalize(segment, run.root)));

/** Every actor's normalized requests. Arrival order between actors is a race, so it isn't compared. */
export const transcript = (run: Run): Record<string, string[][]> =>
	Object.fromEntries(actorsOf(run).map((actor) => [actor, normalized(run, actor)]));

const COMPLETION = "<task-notification>";
/**
 * The sections an `append` agent has of its own on top of the ones it inherits from an `append` caller. The
 * `subagents` README says that a caller's are inherited with the rest of its prompt.
 */
const INHERITED = ["<sub_agent_context>", "<agent_instructions>"];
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
	const history = [...last.messages, ...(root.at(-1) as ModelRequest).messages.slice(end)];
	return { ...compaction, at, last, first, end, history };
}

/** An actor's last request. The root's holds its whole history, including what a compaction summarized. */
function finalRequest(run: Run, actor: string): ModelRequest {
	const last = from(run, actor).at(-1) as ModelRequest;
	const compacted = actor === "root" ? rewrite(run) : undefined;
	return compacted ? { ...last, messages: compacted.history } : last;
}

/** Bytes the root's history gains in each idle turn, up to what comes next, ignoring counters. */
function idleTurns(run: Run): number[] {
	const { messages } = segments(finalRequest(run, "root"));
	const history = messages.map((m) => normalize(m, run.root).replace(/(epoch\\*":\s*)\d+/g, "$10"));
	const ticks = Array.from({ length: TICKS }, (_, n) => history.findIndex((m) => m.includes(mark(`TICK_${n}`))));
	// The last turn ends at the first completion, or where Plan mode says something first.
	const after = finalRequest(run, "root").messages.findIndex((m) => textOf(m).includes(COMPLETION) || contractOf(m));
	const edges = [...ticks, after];
	return edges.slice(1).map((end, n) => history.slice(edges[n], end).reduce((sum, m) => sum + Buffer.byteLength(m), 0));
}

/** What the root is asked in Plan mode and after it, and the prompts Plan mode sends for the user. */
const PLANNING = ["PLAN", "REVISE", "FOLLOW", "AGAIN", "AFTER"];
const SENT_FOR_USER = [
	FINALIZE_PLAN_PROMPT,
	formatImplementationHandoff(planText(2)),
	formatHistoryImplementationPrompt(),
];
/** Whether a message is one of the prompts the driver or Plan mode types for the user. */
export const isPrompt = (m: Message): boolean =>
	/\[\[(?:SCOPE|TICK_\d+|GOAL)\]\]/.test(textOf(m)) ||
	PLANNING.some((name) => textOf(m) === mark(name)) ||
	SENT_FOR_USER.includes(textOf(m));
/** A completion message carries one report for each notice in it. */
const isCompletion = (m: Message): boolean => {
	const notices = textOf(m).split(COMPLETION).length - 1;
	return notices > 0 && notices === [...textOf(m).matchAll(/\[\[REPORT_\d+\]\]/g)].length;
};
const isNudge = (m: Message): boolean => textOf(m).includes(NUDGE);
/**
 * A prompt is what the user typed. Pi replaces `/skill:orchestrator`, which `/orchestrator` becomes, with the skill's
 * file, and keeps what was typed after it.
 */
function asTyped(text: string): boolean {
	if (/^\[\[TICK_\d+\]\]$/.test(text)) return true;
	if (PLANNING.some((name) => text === mark(name)) || SENT_FOR_USER.includes(text)) return true;
	// `/goal` puts its own words around the objective.
	if (text === kickoffPrompt(newGoal(mark("GOAL")), false)) return true;
	const skill = /^<skill name="orchestrator" location="([^"]+\/orchestrator\/SKILL\.md)">\n/.exec(text)?.[1];
	if (!skill) return false;
	const body = stripFrontmatter(readFileSync(skill, "utf8")).trim();
	return (
		text ===
		`<skill name="orchestrator" location="${skill}">\nReferences are relative to ${dirname(skill)}.\n\n${body}\n</skill>\n\n${SCOPE_ARGS}`
	);
}

/** `text` as a regular expression that matches just it. */
const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** One notice of a finished worker, as `subagents` writes it. */
const NOTICE = new RegExp(
	`^${[
		"<task-notification>",
		"<task-id>[\\w-]+</task-id>",
		"<tool-use-id>[^<\n]+</tool-use-id>",
		"<output-file>[^<\n]+</output-file>",
		"<status>Done</status>",
		'<summary>Agent "Worker \\d+" completed</summary>',
		"<model-note>Model: \\S+ -&gt; \\S+ via \\S+</model-note>",
		literal(RESULT_FRAMING),
		"<result>\\[\\[REPORT_\\d+\\]\\] synthetic result</result>",
		"<usage>(?:<[a-z_]+>[\\d.]+</[a-z_]+>)+</usage>",
		"</task-notification>",
	].join("\n")}$`,
);
/** Several notices come under a header. One alone may instead point at its transcript. */
function knownNotices(text: string): boolean {
	const group =
		/^Background agent group completed: \d+ agent\(s\) finished(?: \(partial — others still running\))?\n\n/;
	const notices = group.test(text)
		? text.replace(group, "").split(/\n\n(?=<task-notification>)/)
		: [text.replace(/\nFull transcript available at: \S+$/, "")];
	return notices.every((notice) => NOTICE.test(notice));
}

/** The watchdog's text, apart from the assignment and epoch it names. */
const isKnownNudge = (text: string): boolean =>
	text.replace(/"assignment":"[0-9a-f-]{36}","epoch":\d+/, '"assignment":"","epoch":0') ===
	nudgeText({ assignment: "", epoch: 0 });

/** The notice a worker gets for the agent it started itself, as `subagents` words it, with what varies left open. */
const CHILD_NOTICE = new RegExp(
	`^${Object.entries({ "@id@": "[\\w-]+", "@n@": "\\d+", "@file@": "\\S+", "@model@": "\\S+" }).reduce(
		(pattern, [slot, any]) => pattern.replaceAll(slot, any),
		literal(
			formatBackgroundWake(
				[
					{
						id: "@id@",
						type: "general-purpose",
						description: "Nested @n@",
						status: "completed",
						outputFile: "@file@",
					} as AgentRecord,
				],
				() => "Model: @model@ -> @model@ via @model@\n\n[[DONE_@n@]] synthetic result",
			),
		),
	)}$`,
);
const isChildNotice = (m: Message): boolean => textOf(m).startsWith(BACKGROUND_WAKE_HEADER);

/** Every agent any request shows being started: its brief and type. */
const calls = (run: Run): { prompt: string; type: string }[] =>
	run.requests.flatMap(({ body }) =>
		body.messages.flatMap(({ content }) =>
			typeof content === "string"
				? []
				: content.flatMap(({ type, name, input }) =>
						type === "tool_use" && name === "Agent"
							? [{ prompt: String(input?.prompt), type: String(input?.subagent_type) }]
							: [],
					),
		),
	);

/** What the harness added to or changed in a message it was expected to put in front of an actor. */
function altered(run: Run): string[] {
	const found: string[] = [];
	const check = (known: boolean, what: string, text: string) => {
		if (!known) found.push(`${what}, ending: ${text.slice(-200)}`);
	};
	for (const wake of wakesOf(run, "root")) {
		const text = textOf(wake);
		if (isPrompt(wake)) check(asTyped(text), "a prompt isn't what was typed", text);
		else if (isCompletion(wake)) check(knownNotices(text), "a completion notice has another shape", text);
		else if (isNudge(wake)) check(isKnownNudge(text), "a watchdog nudge has another text", text);
	}
	// An agent's brief is exactly what the call that started it says.
	const briefs = calls(run).map(({ prompt }) => prompt);
	for (const actor of actorsOf(run).slice(1))
		for (const wake of wakesOf(run, actor)) {
			const text = textOf(wake);
			if (text.includes(briefOf(actor)))
				check(briefs.includes(text), `${actor}'s brief isn't what its caller wrote`, text);
			else if (isChildNotice(wake)) check(CHILD_NOTICE.test(text), `${actor}'s notice has another shape`, text);
		}
	return found;
}
/** What Plan mode tells the model when it's entered or left, exactly. */
const contractOf = (m: Message): string | undefined => {
	const text = textOf(m);
	if (text === createDeclineContractMessage(1).content) return "declined";
	if (text === PLAN_CLEARED_MESSAGE.content) return "cleared";
	return (["plan", "plan-auto", "normal"] as const).find((mode) => text === modeContractContent(mode));
};
const usersIn = (messages: Message[]): Message[] => messages.filter(({ role }) => role === "user");

/** Every planted marker anywhere in these requests. */
const markers = (bodies: ModelRequest[]): Set<string> =>
	new Set(bodies.flatMap((body) => flat(body).join("\n").match(MARKER) ?? []));

/** A compaction asks for at most one summary of each kind: the history's, and a cut turn's. */
function summaryViolations(run: Run): string[] {
	return Object.entries(SUMMARIES).flatMap(([kind, actor]) => {
		const count = sentBy(run, actor).length;
		return count > run.compactions.length
			? [`${count} ${kind} summaries asked for ${run.compactions.length} compactions`]
			: [];
	});
}

/** An agent is told one name and directory, its own, and a nested one sees nothing its caller was given. */
function placementViolations(run: Run): string[] {
	const started = calls(run);
	return actorsOf(run)
		.slice(1)
		.flatMap((actor) => {
			const found: string[] = [];
			const type = started.find(({ prompt }) => prompt.includes(briefOf(actor)))?.type;
			const directory = `<cwd>\n${join(run.root, "work")}\n</cwd>`;
			for (const body of sentBy(run, actor)) {
				const system = (body.system ?? []).map((block) => textOf({ content: [block] })).join("\n");
				const names = [...system.matchAll(/<active_agent name="([^"]*)"\/>/g)].map(([, name]) => name);
				if (names.join() !== type) found.push(`${actor} is told it is ${names.join(" and ") || "nobody"}, not ${type}`);
				if (!system.includes(directory)) found.push(`${actor} isn't told its directory`);
				const n = actor.split("-")[1];
				for (const name of actor.startsWith("nested-") ? ["BRIEF", "PAYLOAD"] : [])
					if (JSON.stringify(body).includes(mark(`${name}_${n}`)))
						found.push(`${actor} was sent ${mark(`${name}_${n}`)}, which is its caller's`);
			}
			return [...new Set(found)];
		});
}

/** What the one compaction must leave behind. See `violations`. */
function compactionViolations(run: Run): string[] {
	const found = summaryViolations(run);
	const compacted = rewrite(run);
	if (!compacted) return found;
	const { summary, at, last, first, end } = compacted;
	if (run.compactions.length > 1) found.push(`compacted ${run.compactions.length} times`);
	// Pi's wrapping of the reported summary, so nothing can be added to that message.
	const [opening] = convertToLlm([{ role: "compactionSummary", summary, tokensBefore: 0, timestamp: 0 }]);
	if (textOf(first.messages[0] as Message) !== textOf(opening as Message))
		found.push("the summary doesn't open the history");
	const summarized = markers(Object.values(SUMMARIES).flatMap((actor) => sentBy(run, actor)));
	// A compaction in the middle of a turn may keep nothing that was sent before. Everything sent is then in the
	// summary's requests, or in a summary that nobody asked for here.
	const gone = new Set([...summarized, ...(textOf(first.messages[0] as Message).match(MARKER) ?? [])]);
	const before = markers([{ ...last, system: [], tools: [] }]);
	if (end === 1 && [...before].some((marker) => !gone.has(marker)))
		found.push("no kept message follows the summary unchanged");
	const carried = markers([first]);
	for (const marker of markers([last]))
		if (!summarized.has(marker) && !carried.has(marker)) found.push(`neither summarized nor kept ${marker}`);
	if (run.standing) {
		const after = from(run, "root").slice(at);
		const sees = (text: string) => after.some((body) => JSON.stringify(body).includes(text));
		if (!sees(STANDING.rule)) found.push("the path rule wasn't sent again after the compaction");
		if (!sees(STANDING.memory)) found.push("the memory snapshot wasn't refreshed for the compaction");
	}
	const later = markers(from(run, "root").slice(at));
	for (const marker of summarized) if (later.has(marker)) found.push(`root sent summarized ${marker} again`);
	return found;
}

/** The share of the trigger a compaction may leave, so that the next turn doesn't compact again. */
const ROOM = 0.8;

/** What a trigger for automatic compaction must do. See `violations`. */
function triggerViolations({ trigger, requests, compactions }: Run): string[] {
	if (trigger === undefined) return [];
	const found: string[] = [];
	const summarizers = new Set(Object.values(SUMMARIES));
	for (const [n, { actor, tokens }] of requests.entries()) {
		if (actor !== "root" || tokens <= trigger) continue;
		// A summary is under way from its request until it's written. It's asked for while the root carries on, so
		// one root request may pass at either end: the one that races its request, and the one that races its reply.
		const next = requests.findIndex((later, i) => i > n && later.actor === "root");
		const until = next < 0 ? requests.length : next;
		const since = compactions.filter(({ before }) => before <= n).at(-1)?.before ?? 0;
		const underway = ({ actor, answered = n }: Run["requests"][number]) =>
			summarizers.has(actor) && !requests.slice(answered, n).some((later) => later.actor === "root");
		if (!requests.slice(since, until).some(underway))
			found.push(`root sent ${tokens} tokens, above the trigger of ${trigger}, with no summary under way`);
	}
	if (compactions.length !== 1) found.push(`compacted ${compactions.length} times, not 1`);
	for (const { tokens, before } of compactions) {
		if (tokens <= trigger) found.push(`compacted at ${tokens} tokens, within the trigger of ${trigger}`);
		const next = requests.slice(before).find(({ actor }) => actor === "root");
		if (next && next.tokens > trigger * ROOM)
			found.push(`a compaction left ${next.tokens} tokens, above ${ROOM * 100}% of the trigger of ${trigger}`);
	}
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
 *   and newest user message for caching, or a system message that comes last. The one exception is a
 *   compaction Pi reports: the root's next request may replace its messages and the system prompt's
 *   `<memory>` section. Each of those breakpoints keeps its lifetime, and no one hour breakpoint follows
 *   a five minute one, which Anthropic refuses.
 * - `once`: planted content and the skills list appear at most once per request, no other lone `<name>` line
 *   appears twice in the system prompt, and the root ends up with all of its planted content. Only a nested
 *   agent may have the two sections it inherits from an `append` caller twice. A worker that loses the report
 *   of its own agent fails it too. An approved plan may be there three times, in the call that submitted it, that
 *   call's result and the hand-off, and a root that planned keeps all of it, also after the plan is cleared.
 * - `growth`: every idle turn adds the same number of bytes. Not checked with `STANDING`, which one turn reads
 *   first.
 * - `wakes`: a prompt, a completion or a watchdog nudge explains each message put in front of the root,
 *   apart from what Plan mode says of itself, with at most one nudge after each prompt and completion. Plan mode says
 *   each thing once: that it's entered, that a plan was declined and that it's left, in the order the run does them,
 *   and nothing in a run that never enters it. A worker
 *   gets its brief, and nothing else but the one report of an agent it started. None of these messages holds more
 *   than it should: a prompt is what was typed, after the skill's file for `/orchestrator`, a brief
 *   what the `Agent` call says, and a notice and a nudge have their known text. Every request after an actor's
 *   first brings a new user message or tool result.
 * - `isolation`: every worker sent the same requests apart from its number, and so did every nested agent. Each
 *   agent is told one name, its own, and its directory, and a nested one is sent nothing of its caller's brief
 *   or file. `other` is the same fleet with fewer siblings, whose workers must have sent the same, or without
 *   nested agents, which may change neither the root's requests nor a worker's first.
 * - `compaction`: the history after it is the summary Pi reported, then kept messages unchanged, unless all that
 *   was sent before is summarized. Every planted marker was either summarized or is still there, nothing
 *   summarized is sent again, and no summary is asked for without a reported compaction. With `STANDING`, the
 *   path rule and the memory fact are sent again.
 * - `trigger`: with a trigger set, the root compacts once, only when its context is above it, and is left with at
 *   most 80% of it. It sends a request above the trigger only while a summary is being written.
 */
export function violations(run: Run, other?: Run): Partial<Record<Rule, string[]>> {
	const found: Partial<Record<Rule, string[]>> = {};
	const add = (rule: Rule, message: string) => {
		found[rule] = [...(found[rule] ?? []), message];
	};
	for (const actor of actorsOf(run)) {
		const requests = from(run, actor);
		const compacted = actor === "root" ? rewrite(run) : undefined;
		// A compaction may replace the messages and the saved memory, once. Everything else ahead of them stays.
		const ahead = ({ system, ...body }: ModelRequest) => [
			...flat({
				...body,
				system: system?.map((part) => ({ ...part, text: part.text?.replace(/<memory>[\s\S]*<\/memory>/, "") })),
				messages: [],
			}),
			"messages",
		];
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
		const kept: Record<string, string> = {};
		for (const [n, { tools, system, messages }] of requests.entries()) {
			const received = usersIn(messages);
			if (compacted?.at === n) seen = usersIn(messages.slice(0, compacted.end)).length;
			if (received.length <= seen) add("wakes", `${actor} request ${n} has nothing new in it`);
			seen = received.length;
			// Pi's adapter marks the last message with content, which can be a system message.
			const last = messages.filter(({ content }) => content.length > 0).at(-1);
			const markedLast = last?.role === "system" && JSON.stringify(last).includes('"cache_control"');
			const parts = {
				// Deferred tools follow the breakpoint, because they aren't part of the cached prompt.
				tools: tools?.filter((tool) => !tool.defer_loading).at(-1),
				"system prompt": system?.at(-1),
				"newest user message": markedLast ? last : received.at(-1),
			};
			for (const [name, part] of WIRES[run.wire].breakpoints ? Object.entries(parts) : []) {
				const [lifetime] = lifetimes(part);
				if (!lifetime) add("prefix", `${actor} request ${n} has no cache breakpoint on its ${name}`);
				else {
					const before = kept[name] ?? lifetime;
					if (before !== lifetime)
						add(
							"prefix",
							`${actor} request ${n} changed the cache lifetime of its ${name} from ${before} to ${lifetime}`,
						);
					kept[name] = lifetime;
				}
			}
			const order = lifetimes([tools, system, messages]);
			if (order.includes("5m") && order.lastIndexOf("1h") > order.indexOf("5m"))
				add("prefix", `${actor} request ${n} has a one hour cache breakpoint after a five minute one`);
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
			// An approved plan is in the call that submitted it, that call's result and the hand-off.
			const allowed = (marker: string) =>
				marker.startsWith("[[PROPOSAL_") ? 3 : actor.startsWith("nested-") && INHERITED.includes(marker) ? 2 : 1;
			for (const [marker, count] of counts)
				if (count > allowed(marker)) add("once", `${actor} request ${n} has ${marker} x${count}`);
		}
	}
	// A report that reached its caller twice is caught above, one that never did here.
	for (const [n, worker] of numbered("worker", run.nested ? run.workers : 0).entries())
		if (
			!flat(finalRequest(run, worker))
				.join("\n")
				.includes(mark(`DONE_${n}`))
		)
			add("once", `${worker} lost ${mark(`DONE_${n}`)}`);
	for (const message of placementViolations(run)) add("isolation", message);
	for (const message of compactionViolations(run)) add("compaction", message);
	for (const message of triggerViolations(run)) add("trigger", message);
	const final = flat(finalRequest(run, "root")).join("\n");
	const each = (count: number, ...names: string[]) =>
		names.flatMap((name) => Array.from({ length: count }, (_, n) => mark(`${name}_${n}`)));
	for (const marker of [
		...["SCOPE", "RULES", "MEMORY"].map(mark),
		...each(TICKS, "TICK", "NOTE"),
		...each(run.workers, "BRIEF", "REPORT"),
		// What was planned stays.
		...(run.planned ? [...PLANNING, "SURVEY", "PROPOSAL_1", "PROPOSAL_2", "BUILT"].map(mark) : []),
	])
		if (!final.includes(marker)) add("once", `root lost ${marker}`);
	const turns = idleTurns(run);
	if (!run.standing && new Set(turns).size > 1) add("growth", `idle turns added ${turns.join(", ")} bytes`);
	const wakes = wakesOf(run, "root");
	const unexplained = [
		...wakes.filter((wake) => !isPrompt(wake) && !isCompletion(wake) && !isNudge(wake) && !contractOf(wake)),
		...actorsOf(run)
			.slice(1)
			.flatMap((actor) => {
				const own = wakesOf(run, actor);
				// Only a worker that started an agent has a second thing to hear: that agent's report, once.
				const notice = run.nested && actor.startsWith("worker-") ? own.find(isChildNotice) : undefined;
				return own.filter((wake) => !textOf(wake).includes(briefOf(actor)) && wake !== notice);
			}),
	];
	for (const wake of unexplained) add("wakes", `unexplained: ${textOf(wake).slice(0, 200)}`);
	const announced = run.planned
		? ["plan", "declined", "normal", "plan", "normal"]
		: run.blocked
			? ["plan", "normal"]
			: [];
	for (const [n, { messages }] of sentBy(run, "root").entries()) {
		const said = usersIn(messages).flatMap((m) => contractOf(m) ?? []);
		// Only a run that planned can supersede a plan it guaranteed, and only once.
		const cleared = said.filter((mode) => mode === "cleared").length;
		if (
			cleared > (run.planned ? 1 : 0) ||
			said.filter((mode) => mode !== "cleared").some((mode, i) => mode !== announced[i])
		)
			add("wakes", `root request ${n} has Plan mode say ${said.join(", ")}`);
	}
	for (const message of altered(run)) add("wakes", message);
	// Plan mode's word on itself wakes nobody.
	const causes = wakes.filter((wake) => !contractOf(wake));
	for (const [n, wake] of causes.entries())
		if (isNudge(wake) && (n === 0 || isNudge(causes[n - 1] as Message)))
			add("wakes", `nudge ${n} follows no new prompt or completion`);
	// Only an agent's own number is replaced, so that one which names another agent differs.
	const work = (actor: string) =>
		JSON.stringify(normalized(run, actor)).replace(
			new RegExp(
				`(\\[\\[(?:BRIEF|PAYLOAD|REPORT|NEST|DEEP|DONE)_|payload-|nested-|Nested |Worker )${actor.split("-")[1]}(?!\\d)`,
				"g",
			),
			"$1N",
		);
	for (const actor of actorsOf(run).slice(1)) {
		const first = actor.replace(/\d+$/, "0");
		if (work(actor) !== work(first)) add("isolation", `${actor} sent different requests than ${first}`);
	}
	if (other && other.nested === run.nested)
		for (const worker of actorsOf(other).slice(1))
			if (JSON.stringify(normalized(run, worker)) !== JSON.stringify(normalized(other, worker)))
				add("isolation", `${worker} sent different requests with ${run.workers} workers than with ${other.workers}`);
	if (other && other.nested !== run.nested) {
		// What an agent used shows in the notice its caller gets, and a nested agent is something it used.
		const root = (fleet: Run) => JSON.stringify(normalized(fleet, "root")).replace(/<usage>.*?<\/usage>/g, "");
		if (root(run) !== root(other)) add("isolation", "root sent different requests because of the nested agents");
		for (const worker of numbered("worker", run.workers))
			if (JSON.stringify(normalized(run, worker)[0]) !== JSON.stringify(normalized(other, worker)[0]))
				add("isolation", `${worker} sent a different first request because of its nested agent`);
	}
	return found;
}

const bytesIn = (run: Run, parts: string[]) =>
	parts.reduce((sum, part) => sum + Buffer.byteLength(normalize(part, run.root)), 0);

/**
 * The bytes of the tool definitions in the first request of `actor`, by the package that `/context` names for each. So
 * the run needs `inspect`. A tool `/context` doesn't know counts under its own name.
 */
export function toolPackages(run: Run, actor: string): Record<string, number> {
	const [first] = from(run, actor) as [ModelRequest];
	const report = run.contexts.find(({ at }) => run.requests[at]?.body === first)?.report;
	if (!report) throw new Error(`No report on ${actor}. Set \`inspect\``);
	const { tools } = segments(first);
	const packages: Record<string, number> = {};
	for (const [n, { name }] of (first.tools ?? []).entries()) {
		const owner = report.sources.find((source) => source.tools?.includes(name))?.name ?? name;
		packages[owner] = (packages[owner] ?? 0) + bytesIn(run, tools.slice(n, n + 1));
	}
	return packages;
}

/** Fixed costs in bytes of normalized JSON, plus the counts that multiply them. */
export function surface(run: Run) {
	const bytes = (parts: string[]) => bytesIn(run, parts);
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
