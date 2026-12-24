/** Fails when the installed harness sends, resends or wakes more than an orchestrated fleet needs. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { normalized, type Rule, surface, transcript, violations } from "./context-rules.ts";
import { type Run, renderPreset, simulate } from "./orchestrator-sim.ts";

const budget = JSON.parse(readFileSync(new URL("./context-budget.json", import.meta.url), "utf8"));
const { dir, remove } = makeOwnedTempDir("context-preset-");
const preset = join(dir, "agent");
let clean: Run;

beforeAll(async () => {
	mkdirSync(join(dir, "home"));
	renderPreset(preset, join(dir, "home"));
	clean = await simulate(preset);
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
const eachTurn = (content: string) =>
	`pi.on("before_agent_start", () => ({ message: { customType: "seed", content: ${content}, display: false } }));`;

test("a fleet uses context without waste", () => {
	expect(violations(clean)).toEqual({});
});

// Stock Pi's own prompt is part of the count, so only the pinned release has a budget. Bun serializes
// some optional tool parameters with an extra key.
test.skipIf(process.env.PI_CHANNEL === "latest" || process.versions.bun)(
	"fixed costs match the reviewed budget",
	() => {
		expect(surface(clean), "Explain the change in the PR, then edit context-budget.json by hand").toEqual(budget);
	},
);

test.concurrent("equivalent runs send identical requests", async () => {
	const repeat = await simulate(preset, { prefix: "a-considerably-longer-context-sim-", timezone: "Asia/Tokyo" });
	expect(transcript(repeat)).toEqual(transcript(clean));
	expect(surface(repeat)).toEqual(surface(clean));
});

test.concurrent("another sibling leaves the other workers' requests unchanged", async () => {
	const larger = await simulate(preset, { workers: 3 });
	expect(violations(larger)).toEqual({});
	for (const worker of ["worker-0", "worker-1"]) expect(normalized(larger, worker)).toEqual(normalized(clean, worker));
});

describe("seeded faults", () => {
	test.concurrent.each<[Rule, string, string]>([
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
			"once",
			"saved memory is injected again every turn",
			eachTurn(`readFileSync(process.env.PI_MEMORY_DIR + "/MEMORY.md", "utf8")`),
		],
		["growth", "a reminder accumulates", `let n = 0;\n${eachTurn(`"Remember this. ".repeat(++n)`)}`],
		[
			"wakes",
			"the root is woken again after it settles",
			`let woke = false;
			pi.on("agent_settled", () => {
				if (woke) return;
				woke = true;
				pi.sendMessage({ customType: "seed", content: "Anything else?", display: false }, { triggerTurn: true });
			});`,
		],
	])("%s fails when %s", async (rule, _fault, body) => {
		expect(violations(await simulate(preset, { seed: extension(body) }))).toHaveProperty(rule);
	});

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
		expect(normalized(three, "worker-0")).not.toEqual(normalized(two, "worker-0"));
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

	test.concurrent("a session entry the model never sees changes nothing", async () => {
		const run = await simulate(preset, {
			seed: extension(`pi.on("turn_end", () => pi.appendEntry("seed", { note: "session only" }));`),
		});
		expect(transcript(run)).toEqual(transcript(clean));
	});
});
