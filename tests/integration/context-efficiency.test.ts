/** Fails when the installed harness sends, resends or wakes more than an orchestrated fleet needs. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { formatImplementationHandoff, PLAN_CLEARED_MESSAGE } from "../../packages/plan-mode/src/message-transform.ts";
import { modeContractContent } from "../../packages/plan-mode/src/mode-contract.ts";
import { WAKE_MS } from "../../packages/session-kit/src/watchdog/index.ts";
import { BACKGROUND_WAKE_HEADER } from "../../packages/subagents/src/background-wake.ts";
import { type Rule, surface, toolPackages, transcript, violations } from "./context-rules.ts";
import { decide, mark, NUDGE, type Run, renderPreset, SUMMARIES, simulate, TICKS, textOf } from "./orchestrator-sim.ts";

const budget = JSON.parse(readFileSync(new URL("./context-budget.json", import.meta.url), "utf8"));
const { dir, remove } = makeOwnedTempDir("context-preset-");
const preset = join(dir, "agent");
let clean: Run;
/**
 * A wake that finds the root blocked looks again only 30 seconds later. The runs that wait that out start with the
 * file, so their waiting holds none of the places of the concurrent tests. The last tests read them.
 */
let blocked: Promise<Run>[] = [];

beforeAll(async () => {
	mkdirSync(join(dir, "home"));
	renderPreset(preset, join(dir, "home"));
	// The second run repeats the only nudge that reaches a root which has been idle this long.
	const twice = extension(`let settled = Date.now(), sent = false;
		pi.on("agent_settled", () => { settled = Date.now(); });
		pi.on("message_start", ({ message }: any) => {
			if (sent || message.customType !== "session-kit:orchestrator-watchdog" || Date.now() - settled < 15_000) return;
			sent = true;
			pi.sendMessage({ customType: "seed", content: message.content, display: false }, { deliverAs: "followUp" });
		});`);
	blocked = [simulate(preset, { blocked: true }), simulate(preset, { blocked: true, seed: twice })];
	// A failure is reported by the test that awaits the run.
	for (const run of blocked) run.catch(() => {});
	clean = await simulate(preset, { quiet: true, inspect: true });
}, 60_000);
afterAll(async () => {
	await Promise.allSettled(blocked);
	remove();
}, 120_000);

/** Install an extension beside the shipped ones. Children load it too. */
const extension = (body: string) => (agentDir: string) => {
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	writeFileSync(
		join(agentDir, "extensions", "seed.ts"),
		`import { readFileSync } from "node:fs";\nexport default (pi: any) => {\n${body}\n};\n`,
	);
};
/** Add text inside each message that holds `marker` and isn't the model's or a tool's. */
const padMessages = (marker: string) =>
	`pi.on("context", ({ messages }: any) => ({
		messages: messages.map((m: any) => {
			if (!["user", "custom"].includes(m.role) || !JSON.stringify(m.content).includes("${marker}")) return m;
			const added = " Padded.";
			return {
				...m,
				content: typeof m.content === "string" ? m.content + added : [...m.content, { type: "text", text: added }],
			};
		}),
	}));`;
const eachTurn = (content: string, when = "true") =>
	`pi.on("before_agent_start", ({ prompt }: any) =>
		${when} ? { message: { customType: "seed", content: ${content}, display: false } } : undefined);`;
const wake = (content: string) =>
	`pi.sendMessage({ customType: "seed", content: "${content}", display: false }, { triggerTurn: true });`;
/** Wake the root once, when its first turn settles. */
const wakeOnce = (content: string) =>
	`let armed = false;
	pi.on("before_agent_start", ({ prompt }: any) => { armed ||= prompt.includes("${mark("SCOPE")}"); });
	pi.on("agent_settled", () => {
		if (!armed) return;
		armed = false;
		${wake(content)}
	});`;
/** Pad every tool result that shows the model `marker`. */
const padResults = (marker: string, times = 50) =>
	`pi.on("tool_result", ({ content }: any) =>
		JSON.stringify(content).includes("${marker}")
			? { content: [...content, { type: "text", text: "Padding. ".repeat(${times}) }] }
			: undefined);`;

test("a fleet uses context without waste", () => {
	expect(violations(clean)).toEqual({});
});

// Tick notes big enough for a hook that shortens old tool results to rewrite them. The run has to be
// long enough too: the first note is more than eight turns old before it ends.
test.concurrent("big tool results are never rewritten", async () => {
	const run = await simulate(preset, { seed: extension(padResults("[[NOTE_", 700)) });
	expect(violations(run)).toEqual({});
});

test("no tool schema sends TypeBox's optional marker", () => {
	const marked = clean.requests
		.flatMap(({ body }) => body.tools ?? [])
		.filter((t) => JSON.stringify(t).includes("~optional"));
	expect([...new Set(marked.map(({ name }) => name))]).toEqual([]);
});

// Stock Pi's own prompt is part of the count, so only the pinned release has a budget.
test.skipIf(process.env.PI_CHANNEL === "latest")("fixed costs match the reviewed budget", () => {
	const packages = { root: toolPackages(clean, "root"), worker: toolPackages(clean, "worker-0") };
	expect(
		{ ...surface(clean), packages },
		"Explain the change in the PR, then edit context-budget.json by hand",
	).toEqual(budget);
});

// How an installation asks for one hour breakpoints.
test.concurrent("a fleet with long cache retention wastes nothing", async () => {
	const run = await simulate(preset, { quiet: true, env: { PI_CACHE_RETENTION: "long" } });
	expect(violations(run)).toEqual({});
	const breakpoints = JSON.stringify(run.requests).match(/"cache_control":\{[^}]*\}/g) ?? [];
	expect([...new Set(breakpoints)]).toEqual(['"cache_control":{"type":"ephemeral","ttl":"1h"}']);
});

/**
 * The plain fleet with a `/goal`, on a model that's told it can't change tools mid-chat, where a changed tool list
 * goes to the head of the request. The model is whatever the route picked for the plain fleet, selected directly.
 */
function goalFleet(seed?: (agentDir: string) => void): Promise<Run> {
	const model = clean.requests.find(({ actor }) => actor === "root")?.body.model as string;
	return simulate(preset, {
		direct: model,
		goal: true,
		seed: (agentDir) => {
			const path = join(agentDir, "models.json");
			const config = JSON.parse(readFileSync(path, "utf8"));
			config.providers.anthropic.modelOverrides = { [model]: { compat: { supportsMidConvoToolChanges: false } } };
			writeFileSync(path, JSON.stringify(config));
			seed?.(agentDir);
		},
	});
}

test.concurrent("a goal resends nothing on a model without native tool changes", async () => {
	const run = await goalFleet();
	expect(violations(run)).toEqual({});
	expect(run.requests.filter(({ body }) => JSON.stringify(body.messages).includes("Goal marked"))).not.toEqual([]);
	// The override took hold: no request carries a native tool change. The tool is there before the goal is set.
	const first = run.requests.find(({ actor }) => actor === "root")?.body.tools?.map(({ name }) => name);
	expect(first).toContain("goal_update");
	expect(JSON.stringify(run.requests)).not.toMatch(/"tool_(addition|removal)"/);
});

// To add the tool mid-session, a seed takes it out in the first turn and puts it back later. The shipped
// deferred-tools policy brings back a pinned tool a seed takes out and defers any it registers, so the run also
// drops the pin on `goal_update`.
test.concurrent.each([
	["added", mark("SCOPE"), mark("TICK_1")],
	["removed", mark("TICK_1"), "[[NEVER]]"],
])(
	"prefix fails when a tool is %s in the middle of a session without native tool changes",
	async (change, out, back) => {
		const seed = extension(`pi.on("before_agent_start", ({ prompt: turn }: any) => {
			const others = pi.getActiveTools().filter((name: string) => name !== "goal_update");
			if (turn.includes("${out}")) pi.setActiveTools(others);
			if (turn.includes("${back}")) pi.setActiveTools([...others, "goal_update"]);
		});`);
		const run = await goalFleet((agentDir) => {
			const path = join(agentDir, "deferred-tools.json");
			const config = JSON.parse(readFileSync(path, "utf8"));
			config.alwaysActive = config.alwaysActive.filter((name: string) => name !== "goal_update");
			writeFileSync(path, JSON.stringify(config));
			seed(agentDir);
		});
		expect(violations(run).prefix).toContainEqual(expect.stringContaining("changed segment"));
		// The first request already lacks a tool that's added later, so only the adding can have changed its list.
		const offered = run.requests
			.filter(({ actor }) => actor === "root")
			.map(({ body }) => body.tools?.some(({ name }) => name === "goal_update"));
		expect([offered[0], offered.includes(true), offered.includes(false)]).toEqual([change === "removed", true, true]);
	},
);

test.concurrent("equivalent runs send identical requests", async () => {
	const repeat = await simulate(preset, { prefix: "a-considerably-longer-context-sim-", timezone: "Asia/Tokyo" });
	expect(transcript(repeat)).toEqual(transcript(clean));
});

test.concurrent("another sibling leaves the other workers' requests unchanged", async () => {
	const larger = await simulate(preset, { workers: 3 });
	expect(violations(larger, clean)).toEqual({});
});

describe.concurrent("nested agents", () => {
	const fleet = (seed?: (agentDir: string) => void, nested = true) =>
		simulate(preset, { workerType: "orchestrator", nested, seed });
	let flat: Run;
	beforeAll(async () => {
		flat = await fleet(undefined, false);
	}, 60_000);

	test("a worker's own agent costs its brief and its report", async () => {
		const run = await fleet();
		expect(violations(run, flat)).toEqual({});
	});

	/** Run `body` as an extension that knows an agent's brief. */
	const onAgent = (brief: string, section: string) =>
		extension(`pi.on("before_agent_start", ({ prompt, systemPromptOptions }: any) => {
			if (prompt.includes("${brief}")) systemPromptOptions.sections.seed = ${section};
		});`);

	test.each<[Rule, string, string, (agentDir: string) => void]>([
		[
			"isolation",
			"nested-0 is told it is general-purpose and orchestrator",
			"a nested agent is told its caller's name",
			onAgent("[[NEST_", `'<active_agent name="orchestrator"/>'`),
		],
		[
			"once",
			"has <cwd> x2",
			"a nested agent is told a second directory",
			onAgent("[[NEST_", `"<cwd>\\n/somewhere/else\\n</cwd>"`),
		],
		[
			"isolation",
			"nested-0 was sent [[BRIEF_0]], which is its caller's",
			"a nested agent is told its caller's brief",
			onAgent("[[NEST_0]]", `"Your caller was asked: [[BRIEF_0]]"`),
		],
		[
			"wakes",
			"worker-0's notice has another shape",
			"text is added to the report a worker gets",
			extension(padMessages(BACKGROUND_WAKE_HEADER)),
		],
		[
			"once",
			"has [[DONE_0]] x2",
			"a worker gets its agent's report twice",
			extension(`pi.on("context", ({ messages }: any) => {
				const notice = messages.find((m: any) => m.role === "user" && JSON.stringify(m).includes("${BACKGROUND_WAKE_HEADER}"));
				return notice ? { messages: [...messages, notice] } : undefined;
			});`),
		],
		[
			"isolation",
			"root sent different requests because of the nested agents",
			"the root is told about them",
			extension(`const state: { nested?: boolean } = ((globalThis as any).seededNesting ??= {});
			pi.on("before_agent_start", ({ prompt }: any) => { state.nested ||= prompt.includes("[[NEST_"); });
			pi.on("context", ({ messages }: any) =>
				state.nested && JSON.stringify(messages).includes("</task-notification>")
					? { messages: [...messages, { role: "user", content: "Nested agents ran.", timestamp: 0 }] }
					: undefined);`),
		],
	])("%s reports %s when %s", async (rule, message, _fault, seed) => {
		expect(violations(await fleet(seed), flat)[rule]).toContainEqual(expect.stringContaining(message));
	});
});

describe.concurrent("a plan made, approved, implemented and followed up in Plan mode", () => {
	/** How often a request holds the notice that a guaranteed plan no longer applies. */
	const clearedNotices = (run: Run): number =>
		Math.max(
			...run.requests.map(({ body }) => body.messages.filter((m) => textOf(m) === PLAN_CLEARED_MESSAGE.content).length),
		);

	test("wastes nothing and keeps the plan", async () => {
		const run = await simulate(preset, { planned: true });
		expect(violations(run)).toEqual({});
		expect(clearedNotices(run)).toBe(0);
	}, 120_000);

	// Only `keep` still guarantees the plan when Plan mode starts again, which supersedes it.
	test.each([
		["keep", 1],
		["clear-on-start", 0],
	])(
		"does so with the plan's retention set to %s",
		async (retention, notices) => {
			const seed = (agentDir: string) => {
				const path = join(agentDir, "pi-plan-mode.json");
				const settings = JSON.parse(readFileSync(path, "utf8"));
				writeFileSync(path, JSON.stringify({ ...settings, implementationPlanRetention: retention }));
			};
			const run = await simulate(preset, { planned: true, seed });
			expect(violations(run)).toEqual({});
			expect(clearedNotices(run)).toBe(notices);
		},
		120_000,
	);

	// What `clear-after-first-run` did: the hand-off left the history once the run that had it settled.
	test("prefix fails when the hand-off goes after the first run", async () => {
		const handoff = JSON.stringify(formatImplementationHandoff("").trim());
		const seed = extension(`pi.on("context", ({ messages }: any) =>
			JSON.stringify(messages).includes("[[FOLLOW]]")
				? { messages: messages.filter((m: any) => !JSON.stringify(m.content).includes(${handoff})) }
				: undefined);`);
		const found = violations(await simulate(preset, { planned: true, seed }));
		expect(found.prefix).toContainEqual(expect.stringContaining("changed segment"));
	}, 120_000);
});

describe.concurrent("seeded faults", () => {
	test.concurrent.each<[Rule, string, string, string?]>([
		[
			"prefix",
			"an early message is rewritten on every request",
			`let n = 0;
			pi.on("context", ({ messages: [first, ...rest] }: any) => {
				const content = typeof first.content === "string" ? [{ type: "text", text: first.content }] : first.content;
				return { messages: [{ ...first, content: [{ type: "text", text: "Pass " + n++ }, ...content] }, ...rest] };
			});`,
		],
		[
			"prefix",
			"requests alternate between models",
			`let n = 0;
			pi.on("before_provider_request", ({ payload }: any) => ({ ...payload, model: "synthetic-" + (n++ % 2) }));`,
		],
		[
			"prefix",
			"requests alternate between effort levels",
			`let n = 0;
			pi.on("before_provider_request", ({ payload }: any) =>
				({ ...payload, output_config: { effort: n++ % 2 ? "high" : "low" } }));`,
		],
		[
			"prefix",
			"requests alternate between tool choices",
			`let n = 0;
			pi.on("before_provider_request", ({ payload }: any) =>
				({ ...payload, tool_choice: { type: n++ % 2 ? "any" : "auto" } }));`,
		],
		[
			"prefix",
			"cache breakpoints are dropped",
			`pi.on("before_provider_request", ({ payload }: any) =>
				JSON.parse(JSON.stringify(payload, (key, value) => (key === "cache_control" ? undefined : value))));`,
		],
		[
			"prefix",
			"only the tools lose their cache breakpoint",
			`pi.on("before_provider_request", ({ payload }: any) =>
				({ ...payload, tools: payload.tools?.map(({ cache_control, ...tool }: any) => tool) }));`,
		],
		[
			"once",
			"saved memory is injected again every turn",
			eachTurn(`readFileSync(process.env.PI_MEMORY_DIR + "/MEMORY.md", "utf8")`),
		],
		[
			"prefix",
			"cache breakpoints change their lifetime",
			`let n = 0;
			pi.on("before_provider_request", ({ payload }: any) =>
				n++ % 2
					? JSON.parse(JSON.stringify(payload, (key, value) =>
							key === "cache_control" ? { ...value, ttl: "1h" } : value))
					: undefined);`,
			"changed the cache lifetime of its tools from ",
		],
		[
			"prefix",
			"a one hour breakpoint comes after a five minute one",
			`pi.on("before_provider_request", ({ payload }: any) => ({
				...payload,
				messages: JSON.parse(JSON.stringify(payload.messages, (key, value) =>
					key === "cache_control" ? { ...value, ttl: "1h" } : value)),
			}));`,
			"has a one hour cache breakpoint after a five minute one",
		],
		[
			"once",
			"the skills list is repeated",
			`pi.on("before_agent_start", ({ systemPrompt, systemPromptOptions }: any) => {
				systemPromptOptions.sections.seed = /<available_skills>[\\s\\S]*?<\\/available_skills>/.exec(systemPrompt)?.[0];
			});`,
			// Workers inherit the seeded section and add their own, so the fault has to show in the root.
			"root request 0 has <available_skills> x2",
		],
		[
			"once",
			"the directory is named twice",
			`pi.on("before_agent_start", ({ systemPrompt, systemPromptOptions }: any) => {
				systemPromptOptions.sections.seed = /<cwd>\\n[\\s\\S]*?\\n<\\/cwd>/.exec(systemPrompt)?.[0];
			});`,
			"root request 0 has <cwd> x2",
		],
		[
			"once",
			"a section with a digit and a hyphen opens twice",
			`pi.on("before_agent_start", ({ systemPromptOptions }: any) => {
				systemPromptOptions.sections["seed-2"] = "x\\n</seed-2>\\n\\n<seed-2>\\nx";
			});`,
			"root request 0 has <seed-2> x2",
		],
		["growth", "a reminder accumulates", `let n = 0;\n${eachTurn(`"Remember this. ".repeat(++n)`)}`],
		["growth", "only the last idle turn is padded", padResults(mark(`NOTE_${TICKS - 1}`))],
		["wakes", "workers get a hidden message", eachTurn(`"Remember this."`, `prompt.includes("[[BRIEF_")`)],
		["wakes", "one prompt gets two nudges", eachTurn(`"${NUDGE} again"`, `prompt.includes("${mark("TICK_1")}")`)],
		["wakes", "text is added to a worker's brief", padMessages("[[BRIEF_"), "brief isn't what its caller wrote"],
		["wakes", "text is added to a prompt", padMessages(mark("TICK_1")), "a prompt isn't what was typed"],
		["wakes", "text is added inside the skill's prompt", padMessages("<skill name="), "a prompt isn't what was typed"],
		[
			"wakes",
			"text is added to a completion notice",
			padMessages("</task-notification>"),
			"a completion notice has another shape",
		],
		["wakes", "text is added to a nudge", padMessages(NUDGE), "a watchdog nudge has another text"],
		["isolation", "one worker's tool result is padded", padResults(mark("PAYLOAD_1"))],
		[
			"isolation",
			"each worker is told its sibling's number",
			`pi.on("before_agent_start", ({ prompt, systemPromptOptions }: any) => {
				const own = /\\[\\[BRIEF_(\\d)\\]\\]/.exec(prompt)?.[1];
				if (own) systemPromptOptions.sections.seed = "Your sibling is Worker " + (1 - Number(own));
			});`,
			"worker-1 sent different requests than worker-0",
		],
		["wakes", "the root is woken again after it settles", wakeOnce("Anything else?")],
		["wakes", "a completion notice has no report", wakeOnce("<task-notification>Done</task-notification>")],
		[
			"wakes",
			"the message that woke the root is removed",
			`${wakeOnce("Removed.")}
			pi.on("context", ({ messages }: any) =>
				({ messages: messages.filter((message: any) => !JSON.stringify(message).includes("Removed.")) }));`,
		],
	])("%s fails when %s", async (rule, _fault, body, message) => {
		const found = violations(await simulate(preset, { seed: extension(body) }));
		expect(found[rule]).toContainEqual(message ? expect.stringContaining(message) : expect.any(String));
	});

	test.concurrent.each([`TICK_${TICKS - 1}`, "REPORT_1"])(
		"wakes fails when a timer wakes the root after %s",
		async (marker) => {
			const seed = extension(`let armed = false, sent = false;
			pi.on("context", ({ messages }: any) => { armed ||= JSON.stringify(messages).includes("${mark(marker)}"); });
			pi.on("agent_settled", () => {
				if (!armed || sent) return;
				sent = true;
				setTimeout(() => { ${wake("Anything else?")} }, ${WAKE_MS});
			});`);
			expect(violations(await simulate(preset, { quiet: true, seed }))).toHaveProperty("wakes");
		},
	);

	test.concurrent("isolation fails when a worker's prompt lists its siblings", async () => {
		const seed = extension(`const names: string[] = ((globalThis as any).seededNames ??= []);
			pi.on("message_end", ({ message }: any) => {
				if (message.role !== "assistant") return;
				for (const block of message.content) if (block.name === "Agent") names.push(block.arguments.name);
			});
			pi.on("before_agent_start", (event: any) => {
				event.systemPromptOptions.sections.seed = "Agents: " + names.join(", ");
			});`);
		const [two, three] = await Promise.all([simulate(preset, { seed }), simulate(preset, { seed, workers: 3 })]);
		expect(violations(three, two)).toHaveProperty("isolation");
	});

	test.concurrent("the budget fails when another tool is always active", async () => {
		const run = await simulate(preset, {
			inspect: true,
			seed: (agentDir) => {
				const path = join(agentDir, "deferred-tools.json");
				const config = JSON.parse(readFileSync(path, "utf8"));
				for (const list of [config.alwaysActive, config.neverDefer]) list.push("cargo_bench");
				writeFileSync(path, JSON.stringify(config));
			},
		});
		expect(surface(run).root.toolCount).toBe(surface(clean).root.toolCount + 1);
		expect(surface(run).root.tools).toBeGreaterThan(surface(clean).root.tools);
		// It fails at the package that has the tool, and only there.
		const { "dev-tools": before, ...others } = toolPackages(clean, "root");
		const { "dev-tools": after, ...same } = toolPackages(run, "root");
		expect(after).toBeGreaterThan(before as number);
		expect(same).toEqual(others);
	});

	test.concurrent("the budget fails when a worker's tool result is padded", async () => {
		const run = await simulate(preset, { seed: extension(padResults("[[PAYLOAD_")) });
		expect(surface(run).worker.history).toBeGreaterThan(surface(clean).worker.history);
	});

	test.concurrent("a session entry the model never sees changes nothing", async () => {
		const run = await simulate(preset, {
			seed: extension(`pi.on("turn_end", () => pi.appendEntry("seed", { note: "session only" }));`),
		});
		expect(run.entries).toContain("seed");
		expect(transcript(run)).toEqual(transcript(clean));
	});
});

describe("after a compaction", () => {
	const compacted = (seed?: (agentDir: string) => void, quiet = false) =>
		simulate(preset, { compact: true, quiet, seed });
	/** Run `body` in the root once Pi reports a compaction, with `compacted` telling later hooks. */
	const onceCompacted = (body: string, hooks = "") =>
		extension(`let compacted: number | undefined;
		pi.on("session_compact", () => { compacted = Date.now(); ${body} });
		${hooks}`);
	const send = (content: string) => `pi.sendMessage({ customType: "seed", content: ${content}, display: false });`;
	/** Replace each request's messages with `expression` once a compaction has happened. */
	const rewriting = (expression: string) =>
		`pi.on("context", ({ messages }: any) => (compacted ? { messages: ${expression} } : undefined));`;
	const added = `{ role: "user", content: "Reminder.", timestamp: 0 }`;

	test.concurrent("a compaction rewrites the history once and wastes nothing", async () => {
		// Quiet, so a wake the compaction armed has time to arrive.
		const run = await compacted(undefined, true);
		expect(run.compactions).toHaveLength(1);
		expect(violations(run)).toEqual({});

		// The compaction summarizes `/orchestrator`'s instructions away, so each later request says where they are.
		const later = run.requests.slice(run.compactions[0]?.before).filter(({ actor }) => actor === "root");
		expect(later).not.toEqual([]);
		for (const { body } of later) {
			const history = body.messages.map(textOf).join("\n");
			const paths = [...history.matchAll(/^You are the orchestrator .* read `([^`]+)`/gm)].map(([, path]) => path);
			expect(paths).toHaveLength(1);
			expect(readFileSync(paths[0] as string, "utf8")).toContain("\n# Orchestrator\n");
		}

		// The same run, altered the ways Pi's own events can't be.
		const summary = run.requests.filter(({ actor }) => actor === SUMMARIES.history);
		const unreported = violations({ ...run, compactions: [] }).compaction;
		expect(unreported).toContain("1 history summaries asked for 0 compactions");
		expect(violations({ ...run, requests: [...run.requests, ...summary] }).compaction).toContain(
			"2 history summaries asked for 1 compactions",
		);
		const [{ before }] = run.compactions as [Run["compactions"][number]];
		const resent = run.requests.findIndex(({ actor }, n) => n >= before && actor === "root");
		const requests = run.requests.map((request, n) => {
			if (n !== resent) return request;
			const { messages } = request.body;
			const end = messages.map(({ role }) => role).lastIndexOf("assistant") + 1;
			return { ...request, body: { ...request.body, messages: messages.slice(0, end) } };
		});
		expect(violations({ ...run, requests }).wakes).toContainEqual(expect.stringContaining("has nothing new in it"));
	});

	test.each([
		["accepts", "with"],
		["rejects", "without"],
	])("prefix %s a system message that comes last %s a breakpoint", (_verdict, breakpoint) => {
		const marked = breakpoint === "with";
		const requests = clean.requests.map((request) => {
			const messages = JSON.parse(
				JSON.stringify(request.body.messages, (key, value) => (key === "cache_control" ? undefined : value)),
			);
			const text = { type: "text", text: "Updated.", ...(marked ? { cache_control: { type: "ephemeral" } } : {}) };
			return { ...request, body: { ...request.body, messages: [...messages, { role: "system", content: [text] }] } };
		});
		const missing = (violations({ ...clean, requests }).prefix ?? []).filter((m) => m.includes("newest user message"));
		expect(missing).toHaveLength(marked ? 0 : requests.length);
	});

	test("the server answers only Pi's two compaction summaries, and marks one of them", () => {
		const system = [{ type: "text", text: "You are a context summarization assistant." }];
		const ask = (content: string) => decide({ model: "any", system, messages: [{ role: "user", content }] }, 1);
		const conversation = "<conversation>\n</conversation>\n\n";
		expect(ask(`${conversation}The messages above are a conversation to summarize.\n## Goal\n`)).toEqual({
			actor: SUMMARIES.history,
			text: expect.stringContaining(mark("SUMMARY")),
		});
		// Only reached when the cut falls inside a turn.
		expect(ask("# Conversation\nThe messages above are earlier context from one turn.")).toEqual({
			actor: SUMMARIES["split turn"],
			text: expect.not.stringContaining(mark("SUMMARY")),
		});
		// A branch summary shares the system prompt and opening.
		expect(() => ask(`${conversation}Create a structured summary of this conversation branch.\n## Goal\n`)).toThrow(
			"Unknown request without tools",
		);
	});

	test.concurrent.each<[Rule, string, string, (agentDir: string) => void]>([
		[
			"prefix",
			"changed segment",
			"the history is rewritten a second time",
			onceCompacted("", `let sent = 0;\n${rewriting("sent++ ? messages.toSpliced(1, 1) : messages")}`),
		],
		[
			"prefix",
			"changed segment",
			"the system prompt changes with it",
			onceCompacted(
				"",
				`pi.on("before_provider_request", ({ payload }: any) =>
					compacted ? { ...payload, system: [...payload.system, { type: "text", text: "Compacted." }] } : undefined);`,
			),
		],
		[
			"once",
			`lost ${mark("MEMORY")}`,
			"saved memory is gone afterwards",
			onceCompacted(
				"",
				`pi.on("before_provider_request", ({ payload }: any) =>
					compacted
						? { ...payload, system: JSON.parse(JSON.stringify(payload.system).replaceAll("${mark("MEMORY")}", "")) }
						: undefined);`,
			),
		],
		[
			"prefix",
			"changed segment",
			"a tool changes with it",
			onceCompacted(
				"",
				`pi.on("before_provider_request", ({ payload }: any) =>
					compacted
						? { ...payload, tools: [{ ...payload.tools[0], description: "Changed." }, ...payload.tools.slice(1)] }
						: undefined);`,
			),
		],
		[
			"compaction",
			`summarized ${mark("TICK_0")} again`,
			"summarized content comes back",
			onceCompacted(send(`"${mark("TICK_0")}"`)),
		],
		[
			"compaction",
			"doesn't open",
			"the summary is replaced",
			onceCompacted(
				"",
				rewriting(`[{ ...messages[0], summary: "${mark("SUMMARY")} Reworded." }, ...messages.slice(1)]`),
			),
		],
		[
			"compaction",
			`summarized ${mark("TICK_0")} again`,
			"summarized content is added to the summary",
			onceCompacted(
				"",
				rewriting(`[{ ...messages[0], summary: messages[0].summary + " ${mark("TICK_0")}" }, ...messages.slice(1)]`),
			),
		],
		[
			"compaction",
			"neither summarized nor kept",
			"the oldest kept messages are dropped",
			onceCompacted(
				"",
				rewriting(`messages.toSpliced(1, messages.findIndex((m: any) =>
					JSON.stringify(m.content ?? "").includes("${mark("TICK_2")}")) - 1)`),
			),
		],
		[
			"compaction",
			"no kept message",
			"context is inserted ahead of the kept messages",
			onceCompacted("", rewriting(`messages.toSpliced(1, 0, ${added})`)),
		],
		["wakes", "unexplained: Anything else?", "it wakes the root", onceCompacted(wake("Anything else?"))],
	])("%s reports %s when %s", async (rule, message, _fault, seed) => {
		expect(violations(await compacted(seed))[rule]).toContainEqual(expect.stringContaining(message));
	});

	test.concurrent("compaction fails when the history is compacted again", async () => {
		const seed = extension(`let compactions = 0;
		pi.on("session_compact", () => { compactions++; });
		pi.on("agent_settled", (_event: any, ctx: any) => { if (compactions === 1) ctx.compact(); });`);
		// Quiet, so the second compaction finishes before Pi stops.
		expect(violations(await compacted(seed, true)).compaction).toContain("compacted 2 times");
	});
});

/** The nudges the root got after the last worker reported. */
const lateNudges = (run: Run): string[] => {
	const root = run.requests.filter(({ actor }) => actor === "root").at(-1) as Run["requests"][number];
	const texts = root.body.messages.filter(({ role }) => role === "user").map(textOf);
	const reported = texts.map((text) => text.includes("<task-notification>")).lastIndexOf(true);
	return texts.slice(reported + 1).filter((text) => text.startsWith(NUDGE));
};

describe("a root blocked past the wake timer", () => {
	test("gets one nudge from the slow re-check, and nothing is repeated", async () => {
		const run = await (blocked[0] as Promise<Run>);
		expect(violations(run)).toEqual({});
		expect(lateNudges(run)).toHaveLength(1);

		// The same run with Plan mode saying it's on twice, which Pi's events can't be altered to do.
		const requests = run.requests.map((request) => {
			const messages = request.body.messages.flatMap((m) => (textOf(m) === modeContractContent("plan") ? [m, m] : [m]));
			return { ...request, body: { ...request.body, messages } };
		});
		expect(violations({ ...run, requests }).wakes).toContainEqual(expect.stringContaining("Plan mode say plan, plan"));
		// And Plan mode speaking up where nobody entered it.
		expect(violations({ ...run, blocked: false }).wakes).toContainEqual(expect.stringContaining("Plan mode say plan"));
	}, 120_000);

	test("wakes fails when the nudge of the slow re-check comes twice", async () => {
		const run = await (blocked[1] as Promise<Run>);
		expect(lateNudges(run)).toHaveLength(2);
		expect(violations(run).wakes).toContainEqual(expect.stringContaining("follows no new prompt or completion"));
	}, 120_000);
});
