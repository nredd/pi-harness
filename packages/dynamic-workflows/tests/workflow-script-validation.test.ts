import assert from "node:assert/strict";
import { test } from "vitest";
import { parseWorkflowScript, runWorkflow } from "../src/workflow.js";

const META = "export const meta = { name: 'zoo', description: 'validation zoo' }\n";

const agent = {
	async run(_prompt: string, options?: { schema?: unknown }) {
		return options?.schema ? { score: 1, ok: true, verdict: "pass" } : "answer";
	},
};

function run(body: string, extra: Record<string, unknown> = {}) {
	return runWorkflow(`${META}${body}`, { agent: agent as never, persistLogs: false, ...extra });
}

const REJECTED: Array<[string, string, RegExp]> = [
	["empty thread", `await agent("x", { thread: "  " })`, /thread must be a non-empty string/],
	["non-string thread", `await agent("x", { thread: 5 })`, /thread must be a non-empty string/],
	["parallel without an array", `await parallel("no")`, /parallel\(\) expects an array of functions/],
	["parallel of promises", `await parallel([agent("x")])`, /not promises/],
	["pipeline without an array", `await pipeline("no")`, /pipeline\(\) expects an array/],
	["pipeline with a non-function stage", `await pipeline([1], "stage")`, /pipeline/],
	["loopUntilDry without a round", `await loopUntilDry()`, /loopUntilDry requires/],
	["loopUntilDry with a non-function round", `await loopUntilDry({ round: 1 })`, /loopUntilDry requires/],
	["checkpoint with a malformed object", `await checkpoint({ kind: 1 })`, /checkpoint\(object\) needs exactly/],
	["checkpoint with a non-object", `await checkpoint(7)`, /checkpoint\(object\) needs exactly/],
	["empty agent cwd", `await agent("x", { cwd: "" })`, /non-empty absolute directory/],
	["non-string agent cwd", `await agent("x", { cwd: 5 })`, /non-empty absolute directory/],
	["relative agent cwd", `await agent("x", { cwd: "relative/dir" })`, /absolute directory/],
	["missing agent cwd", `await agent("x", { cwd: "/definitely/not/here" })`, /cwd/],
	["agent cwd that is a file", `await agent("x", { cwd: "${import.meta.filename}" })`, /cwd/],
];

for (const [name, body, message] of REJECTED) {
	test(`a script with ${name} is rejected`, async () => {
		await assert.rejects(run(body), message);
	});
}

test("loopUntilDry tolerates rounds that return nothing, non-arrays and null items", async () => {
	const result = await run(`
let calls = 0
return await loopUntilDry({ round: async (i) => { calls++; return i === 0 ? undefined : i === 1 ? "not an array" : [null, { id: i }, { id: i }] }, maxRounds: 4 })
`);
	assert.ok(result.result !== undefined);
});

test("retry, gate and verify accept missing options and odd lenses", async () => {
	const result = await run(`
const first = await retry(async (attempt) => attempt)
const second = await gate(async () => "value", async () => ({ ok: true }))
const third = await verify("claim", { lens: "source", reviewers: 1 })
const fourth = await verify({ claim: 1 }, { lens: ["source", "logic"], reviewers: 2, threshold: 0.4 })
const fifth = await judgePanel(["a", "b"], { judges: 1 })
const sixth = await judgePanel([], {})
return { first, second, third: !!third, fourth: !!fourth, fifth: !!fifth, sixth: sixth ?? null }
`);
	assert.ok(result.result);
});

test("parseWorkflowScript accepts literal metadata in every supported shape", () => {
	const parsed = parseWorkflowScript(
		"export const meta = { name: `plain`, 'quoted key': 1, 7: -2, nested: { list: [1, 'two', null, true] }, description: 'd' }\nreturn 1",
	);
	assert.equal(parsed.meta.name, "plain");
});

test("parseWorkflowScript rejects metadata that is not a plain literal", () => {
	const bad = [
		"export const notMeta = { name: 'x' }\nreturn 1",
		"export const meta = { name: `a${1}b`, description: 'd' }\nreturn 1",
		"export const meta = { name: +1, description: 'd' }\nreturn 1",
		"export const meta = { name: someIdentifier, description: 'd' }\nreturn 1",
		"export const meta = { [computed]: 1, description: 'd' }\nreturn 1",
		"export const meta = { ...spread, description: 'd' }\nreturn 1",
		"export const meta = { get name() { return 'x' }, description: 'd' }\nreturn 1",
		"export const meta = null\nreturn 1",
		"export const meta = 'text'\nreturn 1",
		"export const meta = [1]\nreturn 1",
	];
	for (const script of bad) assert.throws(() => parseWorkflowScript(script), /./, script);
});
