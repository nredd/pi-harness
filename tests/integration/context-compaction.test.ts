/**
 * Fails when automatic compaction doesn't run at the trigger the settings name or at the model's own limit, loses
 * standing context, or leaves no room, and when a provider format the preset routes to rewrites what its cache
 * already holds.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type Check, misreports } from "./context-report.ts";
import { violations } from "./context-rules.ts";
import { WIRES, type WireName } from "./context-wires.ts";
import { type Run, renderPreset, type SimulationOptions, SUMMARIES, simulate, WINDOW } from "./orchestrator-sim.ts";

const FORMATS = Object.keys(WIRES) as WireName[];

const { dir, remove } = makeOwnedTempDir("context-compaction-");
const preset = join(dir, "agent");
/** One fleet per format that never compacts. */
const plain = new Map<WireName, Run>();
beforeAll(async () => {
	mkdirSync(join(dir, "home"));
	renderPreset(preset, join(dir, "home"));
	await Promise.all(FORMATS.map(async (wire) => plain.set(wire, await simulate(preset, { wire }))));
}, 60_000);
afterAll(remove);

/**
 * The model and the sizes in tokens of the root's first request in the plain fleet. A scenario gives that model its
 * window and derives every trigger and file from the sizes, so neither a new model that the router prefers nor a
 * larger or smaller prompt can move a run across its trigger.
 *
 * - `model`: what the router's default route picked, as only the format's provider has credentials.
 * - `first`: the whole request.
 * - `file`: half the system prompt and tools, which no compaction removes, but no more than one `read` returns.
 * - `trigger`: room for the first file but not for two. A compaction on the second turn keeps that turn's file, and
 *   is left with the system prompt, tools and that file, which is under 80% of it. That holds up to about 30,000
 *   tokens of system prompt and tools, twice today's, and past it the run fails.
 */
function sizes(wire: WireName) {
	const request = plain.get(wire)?.requests.find(({ actor }) => actor === "root");
	if (!request) throw new Error(`The plain ${wire} fleet sent nothing from the root`);
	const { model, system, tools } = request.body;
	// `read` cuts a result off at 50 KB.
	const file = Math.min(12_000, Math.round(JSON.stringify({ system, tools }).length / 8));
	return { model, first: request.tokens, file, trigger: Math.round(request.tokens + 1.75 * file) };
}

/** Three idle turns of which the first two read a large file, four characters a token. */
function compacting(wire: WireName, under: string, trigger = sizes(wire).trigger) {
	const { model, file } = sizes(wire);
	const chars = file * 4;
	return { wire, payload: [chars, chars], auto: { trigger, model, under } } satisfies SimulationOptions;
}

/**
 * The same idle turns, with a window for the serving model that puts its own limit at room for two files. The
 * second file takes the context over it, and by less than what is left up to Pi's trigger.
 */
function atItsLimit(wire: WireName) {
	const { model, first, file } = sizes(wire);
	const chars = file * 4;
	const limit = { trigger: first + 2 * file, model };
	return { wire, payload: [chars, chars], limit, inspect: true } satisfies SimulationOptions;
}

/** The `provider/id` of the model that serves the root. */
const served = (wire: WireName): string => `${WIRES[wire].provider}/${sizes(wire).model}`;

/** Install a package after the shipped ones, so that its handlers get what theirs returned, or ahead of the last. */
const after =
	(body: string, ahead = 0) =>
	(agentDir: string) => {
		const dir = join(agentDir, `seed-package-${ahead}`);
		mkdirSync(dir);
		writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "seed", pi: { extensions: ["./seed.ts"] } }));
		writeFileSync(join(dir, "seed.ts"), `export default (pi: any) => {\n${body}\n};\n`);
		const path = join(agentDir, "settings.json");
		const settings = JSON.parse(readFileSync(path, "utf8"));
		const packages = settings.packages.toSpliced(settings.packages.length - ahead, 0, dir);
		writeFileSync(path, JSON.stringify({ ...settings, packages }));
	};

/** Install an extension beside the shipped ones. */
const extension = (body: string) => (agentDir: string) => {
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	writeFileSync(join(agentDir, "extensions", "seed.ts"), `export default (pi: any) => {\n${body}\n};\n`);
};

describe.each(FORMATS)("%s", (wire) => {
	test("a plain fleet satisfies every rule", () => {
		expect(violations(plain.get(wire) as Run)).toEqual({});
	});

	// `once` also holds the memory section, which changes during the compaction, to one copy.
	test.concurrent.each([
		["a routed root", false],
		["a directly selected root", true],
	])("%s compacts once, at the trigger filed under the name it selected", async (_root, direct) => {
		const options = compacting(wire, direct ? served(wire) : "router/default");
		const run = await simulate(preset, { ...options, direct: direct ? options.auto.model : undefined });
		expect(violations(run)).toEqual({});
	});

	test.concurrent.each([
		["a routed root", false],
		["a directly selected root", true],
	])("%s compacts at its model's limit while the task goes on, for one summary", async (_root, direct) => {
		const options = atItsLimit(wire);
		const run = await simulate(preset, { ...options, direct: direct ? options.limit.model : undefined });
		expect(violations(run)).toEqual({});
		// Put in from `turn_end`: Pi compacted nothing itself.
		expect(run.compactions.map(({ boundary }) => boundary)).toEqual([true]);
		// While the task goes on: the root sent a request above its limit before the summary was in.
		const [compaction] = run.compactions;
		const above = run.requests
			.slice(0, compaction?.before)
			.filter(({ actor, tokens }) => actor === "root" && tokens > options.limit.trigger);
		expect(above.length).toBeGreaterThan(0);
		expect(run.requests.filter(({ actor }) => actor === SUMMARIES.history)).toHaveLength(1);
		// `/context`, asked while each request of the root and of its workers was held, agrees with its body.
		const summaries = Object.values(SUMMARIES);
		expect(run.contexts.length).toBe(run.requests.filter(({ actor }) => !summaries.includes(actor)).length);
		expect(run.contexts.every(({ report }) => report.source === "live")).toBe(true);
		expect(misreports(run)).toEqual({});
	});

	// What a trimmer does: shorten long tool results but the newest, in the request only.
	test.concurrent("prefix fails when a hook shortens old tool results", async () => {
		const seed = extension(`pi.on("context", ({ messages }: any) => {
			const long = messages.filter((m: any) => m.role === "toolResult" && JSON.stringify(m.content).length > 2000);
			const old = new Set(long.slice(0, -1));
			const content = [{ type: "text", text: "[trimmed]" }];
			return { messages: messages.map((m: any) => (old.has(m) ? { ...m, content } : m)) };
		});`);
		const run = await simulate(preset, { wire, payload: [3_000, 3_000], seed });
		expect(violations(run).prefix?.[0]).toMatch(/^root request \d+ changed segment \d+ of \d+: .*\[trimmed\]/);
	});
});

// The rules below read every format the same way, so one format shows that they fail.
describe("seeded compaction faults", () => {
	const wire = "anthropic-messages";
	const routed = (trigger?: number) => compacting(wire, "router/default", trigger);

	test.concurrent("trigger fails when the reserve of a routed root is filed under the provider model", async () => {
		const options = compacting(wire, served(wire));
		const { trigger } = options.auto;
		const run = await simulate(preset, options);
		const found = violations(run);
		expect(Object.keys(found)).toEqual(["trigger"]);
		const above = new RegExp(`^root sent \\d+ tokens, above the trigger of ${trigger}, with no summary under way$`);
		expect(found.trigger?.[0]).toMatch(above);
		expect(found.trigger?.at(-1)).toBe("compacted 0 times, not 1");

		// The same run with a summary under way, as one written in the background would be.
		const over = run.requests.flatMap(({ actor, tokens }, n) => (actor === "root" && tokens > trigger ? [n] : []));
		const summary = { body: (run.requests[0] as Run["requests"][number]).body, actor: SUMMARIES.history, tokens: 0 };
		const asked = (at: number, request: Run["requests"][number] = summary) => ({
			...run,
			requests: [...run.requests.slice(0, at), request, ...run.requests.slice(at)],
		});
		const flagged = (altered: Run) => violations(altered).trigger?.filter((message) => above.test(message)) ?? [];
		expect(over.length).toBeGreaterThan(1);
		expect(flagged(asked(over[0] as number))).toEqual([]);
		// The first request may race the summary's own, the one after it may not.
		expect(flagged(asked(over[1] as number))).toEqual([]);
		expect(flagged(asked(over[2] as number))).toHaveLength(1);
		// Written at once and left unused: only the request that may already be on its way passes.
		const written = { ...summary, answered: (over[0] as number) + 1 };
		expect(flagged(asked(over[0] as number, written))).toHaveLength(over.length - 1);
		// Once a compaction has put that summary in place, the next request above the trigger needs its own.
		const before = (over[1] as number) + 1;
		const placed = { ...asked(over[0] as number), compactions: [{ summary: "", tokens: trigger + 1, before }] };
		expect(flagged(placed)).toHaveLength(over.length - 1);
	});

	test.concurrent("trigger fails when the reserve sets it 5,000 tokens too low", async () => {
		// Less than 5,000 above the first file, so that file already crosses what is left, whatever the prompt's size.
		const options = routed(sizes(wire).first + sizes(wire).file + 4_000);
		const seed = (agentDir: string) => {
			const path = join(agentDir, "settings.json");
			const settings = JSON.parse(readFileSync(path, "utf8"));
			settings.compaction.modelOverrides["router/default"].reserveTokens = WINDOW - options.auto.trigger + 5_000;
			writeFileSync(path, JSON.stringify(settings));
		};
		const found = violations(await simulate(preset, { ...options, seed }));
		const early = new RegExp(`^compacted at \\d+ tokens, within the trigger of ${options.auto.trigger}$`);
		expect(found.trigger).toContainEqual(expect.stringMatching(early));
	});

	test.concurrent("trigger fails when the trigger is close to the system prompt and tools", async () => {
		const options = routed(Math.round(sizes(wire).first * 1.1));
		const found = violations(await simulate(preset, options));
		const full = new RegExp(`^a compaction left \\d+ tokens, above 80% of the trigger of ${options.auto.trigger}$`);
		expect(found.trigger).toContainEqual(expect.stringMatching(full));
	});

	/**
	 * Once the second idle turn has read its file, put a compaction in place from `turn_end`, so Pi fires neither
	 * `session_before_compact` nor `session_compact`. It keeps the history from the last message of the `keep` role,
	 * and its summary every planted marker before that.
	 */
	const unannounced = (keep: "assistant" | "user", more = "") =>
		extension(`let done = false;
		pi.on("turn_end", ({ message, entries }: any, ctx: any) => {
			const branch = ctx.sessionManager.getBranch();
			const read = branch.some((e: any) => e.message?.role === "toolResult" && JSON.stringify(e).includes("[[NOTE_1]]"));
			if (done || !read || message.content.some((block: any) => block.type === "toolCall")) return undefined;
			done = true;
			const kept = branch.filter((e: any) => e.message?.role === "${keep}").at(-1);
			const old = branch.slice(0, branch.indexOf(kept)).filter((e: any) => e.message && e.message.role !== "system");
			const markers = new Set(JSON.stringify(old).match(/\\[\\[[A-Z]+(?:_\\d+)?\\]\\]/g));
			const summary = [...markers, "Synthetic summary."].join(" ");
			return { entries: [...entries, { type: "compaction", summary, firstKeptEntryId: kept.id }] };
		});
		${more}`);

	test.concurrent("a compaction that nobody announces still gets the path rule and the memory block again", async () => {
		const run = await simulate(preset, { standing: true, seed: unannounced("assistant") });
		expect(run.compactions).toHaveLength(1);
		expect(violations(run)).toEqual({});
	});

	// As if `rules` hadn't noticed the swap: the branch says the rule was sent after it.
	test.concurrent("compaction fails when a path rule isn't sent again after a swap at the limit", async () => {
		const seed = extension(`let done = false;
		pi.on("turn_start", (_event: any, ctx: any) => {
			if (done || !ctx.sessionManager.getBranch().some((e: any) => e.type === "compaction")) return;
			done = true;
			pi.appendEntry("session-kit:rule-injected", { rule: "project:ticks.md" });
		});`);
		const run = await simulate(preset, { ...atItsLimit(wire), seed });
		// In before the last idle turn, whose read is what gets the rule again.
		const before = run.requests.slice(0, run.compactions[0]?.before);
		expect(before.some(({ body }) => JSON.stringify(body.messages).includes("[[TICK_2]]"))).toBe(false);
		expect(violations(run)).toEqual({ compaction: ["the path rule wasn't sent again after the compaction"] });
	});

	test.concurrent("trigger fails when the summary for a limit is thrown away", async () => {
		const seed = after(`pi.on("turn_end", ({ entries }: any) => ({
			entries: entries.filter((entry: any) => entry.type !== "compaction"),
		}));`);
		const options = atItsLimit(wire);
		const run = await simulate(preset, { ...options, seed });
		const found = violations(run);
		// Only Pi's trigger gets the summary in, and by then the root has gone on above its limit.
		expect(run.compactions.map(({ boundary }) => boundary)).toEqual([false]);
		const above = new RegExp(
			`^root sent \\d+ tokens, above the trigger of ${options.limit.trigger}, with no summary under way$`,
		);
		expect(found.trigger).toContainEqual(expect.stringMatching(above));
	});

	test.concurrent("compaction fails when a kept message that was sent before is changed", async () => {
		const seed = unannounced(
			"user",
			`pi.on("context", ({ messages }: any) => {
				const edit = { type: "text", text: "Edited." };
				const edited = (m: any) => m.role === "user" && JSON.stringify(m.content).includes("[[TICK_1]]");
				return done
					? { messages: messages.map((m: any) => (edited(m) ? { ...m, content: [...m.content, edit] } : m)) }
					: undefined;
			});`,
		);
		const run = await simulate(preset, { standing: true, seed });
		expect(violations(run).compaction).toContain("no kept message follows the summary unchanged");
	});
});

/**
 * Show `/context` other messages than the ones that are sent. A package ahead of `session-kit`, the last one, hands on
 * what `fault` makes of them, and one behind it puts the real ones back, so only the report can be wrong.
 */
const misled = (fault: string) => (agentDir: string) => {
	const sent = `const sent: Map<string, any[]> = ((globalThis as any).seededMessages ??= new Map());`;
	after(
		`${sent}
		let before: any[] = [];
		pi.on("context_with_system", ({ messages }: any, ctx: any) => {
			sent.set(ctx.sessionManager.getSessionId(), messages);
			${fault}
		});`,
		1,
	)(agentDir);
	after(`${sent}
		pi.on("context_with_system", (_event: any, ctx: any) =>
			({ messages: sent.get(ctx.sessionManager.getSessionId()) }));`)(agentDir);
};
const each = (change: string) => `return { messages: messages.flatMap((m: any) => ${change}) };`;

describe("seeded faults of /context", () => {
	test.concurrent.each<[Check, string, string, string]>([
		[
			"total",
			"a reply is said to have been larger than it was",
			"tokens in all",
			each('m.role === "assistant" ? { ...m, usage: { ...m.usage, input: m.usage.input * 2, totalTokens: 0 } } : m'),
		],
		[
			"sections",
			"a prompt section is dropped",
			"has the sections",
			each(
				'm.sections ? { ...m, sections: Object.fromEntries(Object.entries(m.sections).filter(([k]) => k !== "rules")) } : m',
			),
		],
		[
			"tools",
			"a tool is dropped",
			"declares read, the report doesn't",
			each('m.toolsAdded ? { ...m, toolsAdded: m.toolsAdded.filter(({ name }: any) => name !== "read") } : m'),
		],
		[
			"tools",
			"what a subagent's request leaves out is counted",
			"doesn't declare list_capabilities, the report does",
			`const declared = new Set(messages.flatMap((m: any) => m.toolsAdded ?? []).map(({ name }: any) => name));
			const toolsAdded = pi.getAllTools().filter(({ name }: any) => !declared.has(name));
			if (pi.getSessionName()?.startsWith("general-purpose#"))
				return { messages: [...messages, { role: "system", content: "", toolsAdded, timestamp: 0 }] };`,
		],
		["results", "a result is counted twice", "results of read, the report", each('m.toolName === "read" ? [m, m] : m')],
		[
			"hidden",
			"a hidden message is counted as the user's",
			"messages from the user, the report",
			each('m.role === "custom" ? { role: "user", content: m.content, timestamp: m.timestamp } : m'),
		],
		[
			"history",
			"the history from before a compaction is still there",
			"calls, the report",
			`if (messages.some((m: any) => m.role === "compactionSummary"))
				return { messages: [...messages, ...before.slice(1)] };
			before = messages;`,
		],
		[
			"limit",
			"the limit is another model's",
			"compacts at",
			`const other = ({ provider, model }: any) =>
				ctx.modelRegistry.getAll().find((m: any) => m.provider === provider && m.id !== model).id;
			${each('m.role === "assistant" ? { ...m, model: other(m) } : m')}`,
		],
	])("%s fails when %s", async (check, _fault, message, fault) => {
		const run = await simulate(preset, { ...atItsLimit("anthropic-messages"), seed: misled(fault) });
		// What was sent is as it should be.
		expect(violations(run)).toEqual({});
		const found = misreports(run);
		expect(found[check]).toContainEqual(expect.stringContaining(message));
	});
});
