/** Fails when the installed harness sends, resends or wakes more than an orchestrated fleet needs. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { WAKE_MS } from "../../packages/session-kit/src/watchdog/index.ts";
import { type Rule, surface, transcript, violations } from "./context-rules.ts";
import { mark, NUDGE, type Run, renderPreset, simulate, TICKS } from "./orchestrator-sim.ts";

const budget = JSON.parse(readFileSync(new URL("./context-budget.json", import.meta.url), "utf8"));
const { dir, remove } = makeOwnedTempDir("context-preset-");
const preset = join(dir, "agent");
let clean: Run;

beforeAll(async () => {
	mkdirSync(join(dir, "home"));
	renderPreset(preset, join(dir, "home"));
	clean = await simulate(preset, { quiet: true });
}, 60_000);
afterAll(remove);

/** Install an extension beside the shipped ones. Children load it too. */
const extension = (body: string) => (agentDir: string) => {
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	writeFileSync(
		join(agentDir, "extensions", "seed.ts"),
		`import { readFileSync } from "node:fs";\nexport default (pi: any) => {\n${body}\n};\n`,
	);
};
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
const padResults = (marker: string) =>
	`pi.on("tool_result", ({ content }: any) =>
		JSON.stringify(content).includes("${marker}")
			? { content: [...content, { type: "text", text: "Padding. ".repeat(50) }] }
			: undefined);`;

test("a fleet uses context without waste", () => {
	expect(violations(clean)).toEqual({});
});

test("no tool schema sends TypeBox's optional marker", () => {
	const marked = clean.requests
		.flatMap(({ body }) => body.tools ?? [])
		.filter((t) => JSON.stringify(t).includes("~optional"));
	expect([...new Set(marked.map(({ name }) => name))]).toEqual([]);
});

// Stock Pi's own prompt is part of the count, so only the pinned release has a budget.
test.skipIf(process.env.PI_CHANNEL === "latest")("fixed costs match the reviewed budget", () => {
	expect(surface(clean), "Explain the change in the PR, then edit context-budget.json by hand").toEqual(budget);
});

test.concurrent("equivalent runs send identical requests", async () => {
	const repeat = await simulate(preset, { prefix: "a-considerably-longer-context-sim-", timezone: "Asia/Tokyo" });
	expect(transcript(repeat)).toEqual(transcript(clean));
});

test.concurrent("another sibling leaves the other workers' requests unchanged", async () => {
	const larger = await simulate(preset, { workers: 3 });
	expect(violations(larger, clean)).toEqual({});
});

describe("seeded faults", () => {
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
			"once",
			"the skills list is repeated",
			`pi.on("before_agent_start", ({ systemPrompt, systemPromptOptions }: any) => {
				systemPromptOptions.sections.seed = /<available_skills>[\\s\\S]*?<\\/available_skills>/.exec(systemPrompt)?.[0];
			});`,
			"<available_skills>",
		],
		[
			"once",
			"the directory is named twice",
			`pi.on("before_agent_start", ({ systemPrompt, systemPromptOptions }: any) => {
				systemPromptOptions.sections.seed = /<cwd>\\n[\\s\\S]*?\\n<\\/cwd>/.exec(systemPrompt)?.[0];
			});`,
			"<cwd>",
		],
		[
			"once",
			"a section with a digit and a hyphen opens twice",
			`pi.on("before_agent_start", ({ systemPromptOptions }: any) => {
				systemPromptOptions.sections["seed-2"] = "x\\n</seed-2>\\n\\n<seed-2>\\nx";
			});`,
			"<seed-2>",
		],
		["growth", "a reminder accumulates", `let n = 0;\n${eachTurn(`"Remember this. ".repeat(++n)`)}`],
		["growth", "only the last idle turn is padded", padResults(mark(`NOTE_${TICKS - 1}`))],
		["wakes", "workers get a hidden message", eachTurn(`"Remember this."`, `prompt.includes("[[BRIEF_")`)],
		["wakes", "one prompt gets two nudges", eachTurn(`"${NUDGE} again"`, `prompt.includes("${mark("TICK_1")}")`)],
		["isolation", "one worker's tool result is padded", padResults(mark("PAYLOAD_1"))],
		["wakes", "the root is woken again after it settles", wakeOnce("Anything else?")],
		["wakes", "a completion notice has no report", wakeOnce("<task-notification>Done</task-notification>")],
		[
			"wakes",
			"the message that woke the root is removed",
			`${wakeOnce("Removed.")}
			pi.on("context", ({ messages }: any) =>
				({ messages: messages.filter((message: any) => !JSON.stringify(message).includes("Removed.")) }));`,
		],
	])("%s fails when %s", async (rule, _fault, body, tag) => {
		const found = violations(await simulate(preset, { seed: extension(body) }));
		// Workers inherit a seeded section and add their own, so a tag fault has to show in the root.
		expect(found[rule]).toContainEqual(tag ? `root request 0 has ${tag} x2` : expect.any(String));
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
			seed: (agentDir) => {
				const path = join(agentDir, "deferred-tools.json");
				const config = JSON.parse(readFileSync(path, "utf8"));
				for (const list of [config.alwaysActive, config.neverDefer]) list.push("cargo_bench");
				writeFileSync(path, JSON.stringify(config));
			},
		});
		expect(surface(run).root.toolCount).toBe(surface(clean).root.toolCount + 1);
		expect(surface(run).root.tools).toBeGreaterThan(surface(clean).root.tools);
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
