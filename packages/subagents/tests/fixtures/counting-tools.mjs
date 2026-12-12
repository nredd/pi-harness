/** Harmless counting tools for child authorization tests. */
import { Type } from "@sinclair/typebox";

export default function (pi) {
	pi.registerProvider("counting-faux", {
		api: globalThis.__childFixtureApi,
		apiKey: "fixture-not-a-secret",
		baseUrl: "http://localhost:1",
		models: [
			{
				id: "model",
				name: "Model",
				reasoning: false,
				input: ["text"],
				contextWindow: 100000,
				maxTokens: 100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
	});
	for (const name of ["count_allowed", "count_plan_denied", "count_scope_denied"]) {
		pi.registerTool({
			name,
			label: name,
			description: "Increment an in-memory test counter.",
			parameters: Type.Object({}),
			async execute() {
				globalThis.__childToolCounts[name]++;
				return { content: [{ type: "text", text: name }], details: {} };
			},
		});
	}
	for (const exposure of ["deferred", "hidden"]) {
		const name = `count_${exposure}`;
		pi.registerTool({
			name,
			label: name,
			description: "Increment an in-memory exposure counter.",
			exposure,
			parameters: Type.Object({}),
			async execute() {
				globalThis.__childToolCounts[name]++;
				return { content: [{ type: "text", text: name }], details: {} };
			},
		});
	}
	pi.on("before_agent_start", () => {
		if (globalThis.__childReactivate) pi.setActiveTools(["count_allowed", "count_nested"]);
		pi.registerTool({
			name: "count_late",
			label: "count_late",
			description: "Increment a late registration counter.",
			parameters: Type.Object({}),
			async execute() {
				globalThis.__childToolCounts.count_late++;
				return { content: [{ type: "text", text: "late" }], details: {} };
			},
		});
	});
	pi.registerTool({
		name: "count_nested",
		label: "count_nested",
		description: "Invoke fixture tools through the nested pipeline.",
		parameters: Type.Object({}),
		async execute(_id, _params, _signal, _update, ctx) {
			for (const name of [
				"count_allowed",
				"count_plan_denied",
				"count_scope_denied",
				"count_deferred",
				"count_hidden",
				"count_late",
			]) {
				await ctx.executeTool(name, {});
			}
			return { content: [{ type: "text", text: "done" }], details: {} };
		},
	});
}
