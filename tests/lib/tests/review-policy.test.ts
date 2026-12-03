import { expect, it } from "vitest";
import { RETIRED_WORKER_RULE, retiredWorkerRules } from "../src/review-policy.ts";

it("flags the retired shipping rule across Markdown emphasis and line wraps", () => {
	expect(retiredWorkerRules(`> ${RETIRED_WORKER_RULE}\nWorker: **PROPOSED** dispositions.`)).toEqual([
		"PROPOSED dispositions",
		"written descriptions only",
		"proposed fixes as written descriptions",
		"until the parent adjudicates and authorizes",
	]);
	expect(retiredWorkerRules("Wait until step 7’s parent\n  adjudication authorizes them.")).toEqual([
		"until step 7's parent adjudication authorizes",
	]);
});

it.each([
	["Workers record _proposed_ dispositions only.", "proposed dispositions"],
	["Do not patch before the parent approves.", "before the parent approves"],
	["Do not patch without the parent adjudicating and approving.", "without the parent adjudicating and approving"],
	["Block worker patches pending parent approval.", "pending parent approval"],
	["Wait for the parent before patching.", "Wait for the parent"],
	["Wait for parent authorization before patching.", "Wait for parent"],
])("checks retired wording in %s", (wording, match) => {
	expect(retiredWorkerRules(wording)).toEqual([match]);
});

it("keeps independent correction and parent admission distinct", () => {
	expect(
		retiredWorkerRules("Apply confirmed fixes without parent authorization. Parent owns merge admission."),
	).toEqual([]);
});
