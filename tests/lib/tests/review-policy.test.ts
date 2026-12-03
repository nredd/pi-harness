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

it("keeps independent correction and parent admission distinct", () => {
	expect(
		retiredWorkerRules("Apply confirmed fixes without parent authorization. Parent owns merge admission."),
	).toEqual([]);
});
