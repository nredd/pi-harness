import assert from "node:assert/strict";
import { test } from "vitest";
import {
	extractProposedPlan,
	latestAssistantStopReason,
	latestAssistantText,
	parseProposedPlan,
} from "../src/message-transform.ts";

test("a lone closing plan tag is malformed, not absent", () => {
	assert.deepEqual(parseProposedPlan("text\n</proposed_plan>"), { kind: "malformed" });
	assert.equal(extractProposedPlan("text\n</proposed_plan>"), undefined);
	assert.equal(extractProposedPlan("<proposed_plan>\n# Plan\n</proposed_plan>"), "# Plan");
});

test("assistant readers tolerate non-array transcripts and content-less messages", () => {
	assert.equal(latestAssistantText(undefined), "");
	assert.equal(latestAssistantText([{ role: "assistant" }]), "");
	assert.equal(latestAssistantStopReason({ role: "assistant", stopReason: "stop" }), undefined);
	assert.equal(latestAssistantStopReason([{ message: { role: "assistant", stopReason: "aborted" } }]), "aborted");
});
