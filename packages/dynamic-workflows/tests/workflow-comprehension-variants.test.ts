import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { COMPREHENSION_SCENARIOS, runComprehensionScenario } from "../src/workflow-comprehension.js";

const EXAMPLES = join(import.meta.dirname, "..", "skills/workflow-authoring/examples");
const META = (name: string) => `export const meta = { name: "${name}", description: "variant" }\n`;

/** Workflows of every shape the evaluators have to judge: real examples plus deliberately wrong ones. */
const VARIANTS: string[] = [
	...readdirSync(EXAMPLES)
		.filter((name) => name.endsWith(".js"))
		.sort()
		.map((name) => readFileSync(join(EXAMPLES, name), "utf8")),
	`${META("empty")}return null\n`,
	`${META("scalar")}return 7\n`,
	`${META("array")}return [1, "two", null, { id: "a" }]\n`,
	`${META("object")}return { missing: ["alpha"], failed: ["beta"], ledger: [{ id: "alpha", status: "failed" }] }\n`,
	`${META("one-agent")}const r = await agent("only", { label: "only" })\nreturn { r }\n`,
	`${META("two-agents")}const a = await agent("alpha", { label: "alpha" })\nconst b = await agent("beta", { label: "beta" })\nreturn { a, b }\n`,
	`${META("parallel")}const out = await parallel([() => agent("alpha", { label: "alpha" }), () => agent("beta", { label: "beta" })])\nreturn out\n`,
	`${META("schema")}const r = await agent("x", { label: "x", schema: { type: "object", properties: { id: { type: "string" }, ok: { type: "boolean" } }, required: ["id"] } })\nreturn { r, id: r?.id }\n`,
	`${META("phased")}phase("one")\nawait agent("a", { label: "a" })\nphase("two")\nconst results = await parallel([1, 2, 3].map((n) => () => agent("n" + n, { label: "n" + n })))\nreturn { results: results.map((r, i) => ({ id: "n" + (i + 1), r })) }\n`,
	`${META("throws")}throw new Error("boom")\n`,
	`${META("syntax")}const = \n`,
	"not a workflow at all",
];

test("every scenario judges every kind of generated workflow without crashing the harness", async () => {
	for (const scenario of COMPREHENSION_SCENARIOS) {
		for (const workflow of VARIANTS) {
			const evidence = await runComprehensionScenario({
				scenario,
				provider: "fixture",
				model: "fixture/model",
				extensionVersion: "1",
				contractVersions: { format: "1", content: "1" },
				skillVersion: "1",
				generate: async () => ({
					workflow,
					skillLoadingEvidence: { discovered: true, loaded: true, toolCalls: [] },
					tokenUsage: { input: 0, output: 0, total: 0, cost: 0, cacheRead: 0, cacheWrite: 0 },
				}),
			});
			if (typeof evidence.passed !== "boolean") throw new Error(`${scenario.id}: no verdict`);
		}
	}
});
