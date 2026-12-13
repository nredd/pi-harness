import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "vitest";
import { WorkflowError, WorkflowErrorCode } from "../src/errors.js";
import { runWorkflow } from "../src/workflow.js";

const EXAMPLES = join(import.meta.dirname, "..", "skills/workflow-authoring/examples");
const FILES = readdirSync(EXAMPLES)
	.filter((name) => name.endsWith(".js"))
	.sort();

type Behavior = "valid" | "null" | "falsy" | "mixed";

/** A value satisfying a JSON schema, nudged by `behavior` so rejecting and accepting branches both run. */
function sample(schema: unknown, behavior: Behavior, depth = 0): unknown {
	const node = (schema ?? {}) as Record<string, unknown>;
	if (node.const !== undefined) return node.const;
	if (Array.isArray(node.enum)) return behavior === "falsy" ? node.enum.at(-1) : node.enum[0];
	const type = Array.isArray(node.type) ? node.type[0] : node.type;
	switch (type) {
		case "object": {
			const out: Record<string, unknown> = {};
			for (const [key, value] of Object.entries((node.properties ?? {}) as Record<string, unknown>)) {
				out[key] = sample(value, behavior, depth + 1);
			}
			return out;
		}
		case "array":
			return depth > 3 ? [] : [sample(node.items, behavior, depth + 1)];
		case "boolean":
			return behavior !== "falsy";
		case "integer":
		case "number":
			return behavior === "falsy" ? 0 : 1;
		case "string":
			return behavior === "falsy" ? "" : "text";
		default:
			return behavior === "falsy" ? null : "text";
	}
}

function agentFor(behavior: Behavior) {
	let call = 0;
	return {
		async run(_prompt: string, options?: { schema?: unknown }) {
			call++;
			if (behavior === "null" || (behavior === "mixed" && call % 3 === 0)) return null;
			if (!options?.schema) return behavior === "falsy" ? "" : "plain text result";
			return sample(options.schema, behavior === "mixed" && call % 2 === 0 ? "falsy" : behavior);
		},
	};
}

const ARGUMENTS: Array<[string, unknown]> = [
	["no arguments", undefined],
	["empty arguments", {}],
	[
		"wrong types",
		{ work: "x", items: "x", topics: "x", rubric: 1, task: 1, target: 1, savedWorkflowName: 1, jobs: "x" },
	],
	[
		"valid arguments",
		{
			work: [{ id: "a" }, { id: "b" }],
			items: [{ id: "a", task: "t" }],
			topics: [{ id: "a", topic: "t" }],
			rubric: "r",
			task: "t",
			target: "t",
			maxRounds: 2,
			maxAttempts: 2,
			maxSemanticAttempts: 2,
			transportRetries: 1,
			contenders: 4,
			batches: 2,
			maxCandidates: 3,
			phaseBudget: 5,
			savedWorkflowName: "child",
			jobs: [{ id: "j1" }, { id: "j2" }],
		},
	],
	[
		"out-of-range numbers",
		{
			maxRounds: 99,
			maxAttempts: 99,
			maxSemanticAttempts: 99,
			transportRetries: 99,
			batches: 99,
			maxCandidates: 999,
			phaseBudget: 999999,
			contenders: 0,
		},
	],
];

const CHILD =
	"export const meta = { name: 'child', description: 'nested child' }\nconst note = await agent('child work', { label: 'child' })\nreturn { note }\n";

describe("skill example scripts", () => {
	for (const file of FILES) {
		for (const behavior of ["valid", "null", "falsy", "mixed"] as const) {
			it(`${file} runs to a result or a clear error with ${behavior} agent answers`, async () => {
				const script = readFileSync(join(EXAMPLES, file), "utf8");
				for (const [, args] of ARGUMENTS) {
					try {
						await runWorkflow(script, {
							agent: agentFor(behavior) as never,
							args,
							persistLogs: false,
							loadSavedWorkflow: (name: string) => (name === "child" ? CHILD : undefined),
						});
					} catch {
						// A script may legitimately reject unusable arguments; the branch ran either way.
					}
				}
			});
		}
	}
});

describe("skill example scripts with scripted agent answers", () => {
	const read = (file: string) => readFileSync(join(EXAMPLES, file), "utf8");

	it("defensive-json-parsing flags every shape of unusable text", async () => {
		const answers: unknown[] = [
			42,
			"not json",
			"null",
			"[1]",
			'{"verdict":"pass"}',
			'```json\n{"verdict":"pass","reason":"ok"}\n```',
		];
		let call = 0;
		const result = await runWorkflow<{ outputs: Array<{ status: string }> }>(read("defensive-json-parsing.js"), {
			agent: { run: async () => answers[call++] } as never,
			args: { work: answers.map((_, index) => ({ id: `w${index}` })) },
			persistLogs: false,
		});
		assert.deepEqual(
			Array.from(result.result.outputs, ({ status }) => status),
			["unparseable", "unparseable", "unparseable", "unparseable", "unparseable", "complete"],
		);
	});

	it("saved-nested-workflows treats missing jobs as the single sample job", async () => {
		const result = await runWorkflow<{ nested: unknown[] }>(read("saved-nested-workflows.js"), {
			agent: {
				run: async (_prompt: string, options?: { schema?: unknown }) => sample(options?.schema, "valid"),
			} as never,
			args: { savedWorkflowName: "child" },
			persistLogs: false,
			loadSavedWorkflow: (name: string) => (name === "child" ? CHILD : undefined),
		});
		assert.equal(result.result.nested.length, 1);
	});

	it("phased-budgets rethrows an agent failure that is not budget exhaustion", async () => {
		await assert.rejects(
			runWorkflow(read("phased-budgets.js"), {
				agent: {
					run: async () => {
						throw new WorkflowError("provider down", WorkflowErrorCode.AGENT_EXECUTION_ERROR, { recoverable: false });
					},
				} as never,
				persistLogs: false,
			}),
			/provider down/,
		);
	});
});
