import assert from "node:assert/strict";
import { initTheme, type ToolDefinition, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { DRAWS, reachable, recordDraws, STRAYS } from "@nredd/pi-test-lib/retention";
import { test } from "vitest";
import { renderPlanModeCompletion, renderPlanModeCompletionCall } from "../src/completion-tool.ts";
import { renderPlanModeQuestion, renderPlanModeQuestionCall } from "../src/question-tool.ts";

for (const [name, renderCall, renderResult] of [
	["plan_mode_question", renderPlanModeQuestionCall, renderPlanModeQuestion],
	["plan_mode_complete", renderPlanModeCompletionCall, renderPlanModeCompletion],
] as const) {
	test(`a ${name} row lets go of what it drew before`, async () => {
		initTheme("dark", false);
		const call = recordDraws(renderCall as NonNullable<ToolDefinition["renderCall"]>);
		const result = recordDraws(renderResult as NonNullable<ToolDefinition["renderResult"]>);
		const definition = { renderShell: "self", renderCall: call.renderer, renderResult: result.renderer } as never;
		const row = new ToolExecutionComponent(name, "row", {}, {}, definition, { requestRender() {} } as never, "/tmp");
		row.markExecutionStarted();
		row.setArgsComplete();
		row.updateResult({ content: [{ type: "text", text: "done" }], details: undefined, isError: false }, false);
		for (const expanded of [false, true]) {
			row.setExpanded(expanded);
			for (let n = 0; n < DRAWS; n++) row.invalidate();
		}
		for (const { drawn } of [call.record, result.record]) {
			assert.ok(drawn.length >= 2 * DRAWS);
			const held = await reachable(drawn);
			assert.ok(held <= STRAYS, `${held} of ${drawn.length} components are still held`);
		}
		assert.ok(row.render(80).length > 0);
	});
}
