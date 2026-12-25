/** Pi draws these rows itself when compact-tools leaves them alone, a live `Agent` row once a second. */
import { initTheme, type ToolDefinition, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { DRAWS, reachable, recordDraws, STRAYS } from "@nredd/pi-test-lib/retention";
import { expect, it } from "vitest";
import subagentsExtension from "../src/index.ts";
import { bootPi } from "./fixtures/boot-extension.ts";

const details = { displayName: "Agent", description: "job", subagentType: "critic", toolUses: 1, tokens: "" };

it.each([
	["Agent", { subagent_type: "critic", description: "job", prompt: "go" }, { ...details, status: "completed" }],
	["get_subagent_result", { agent_id: "reviewer" }, {}],
	["steer_subagent", { agent_id: "reviewer", message: "go" }, {}],
	["stop_subagent", { agent_id: "reviewer" }, {}],
])("a %s row lets go of what it drew before", async (name, args, resultDetails) => {
	initTheme("dark", false);
	const { pi, tools } = bootPi();
	subagentsExtension(pi);
	const tool = tools.get(name) as ToolDefinition;
	const call = recordDraws(tool.renderCall!);
	const result = recordDraws(tool.renderResult!);
	const definition = { ...tool, renderCall: call.renderer, renderResult: result.renderer };
	const row = new ToolExecutionComponent(name, "row", args, {}, definition, { requestRender() {} } as never, "/tmp");
	row.markExecutionStarted();
	row.setArgsComplete();
	row.updateResult({ content: [{ type: "text", text: "done" }], details: resultDetails, isError: false }, false);
	for (let n = 0; n < DRAWS; n++) {
		row.invalidate();
		row.render(80);
	}
	for (const { drawn } of [call.record, result.record]) {
		expect(drawn.length).toBeGreaterThanOrEqual(DRAWS);
		expect(await reachable(drawn)).toBeLessThanOrEqual(STRAYS);
	}
	expect(row.render(80).length).toBeGreaterThan(0);
});
