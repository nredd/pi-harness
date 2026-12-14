import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { freshImport, withConfig } from "./fixtures/harness.ts";

const state = vi.hoisted(() => ({ claims: undefined as unknown }));

vi.mock("../src/gemini-search.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/gemini-search.ts")>()),
	search: async () => ({
		answer: "a",
		results: [{ title: "T", url: "https://e.example/1", snippet: "s" }],
		provider: "brave",
	}),
}));
vi.mock("../src/source-check.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/source-check.ts")>()),
	withClaimAssessment: (artifact: object) => ({ ...artifact, claims: state.claims }),
}));

async function check() {
	withConfig();
	const core = await freshImport<typeof import("../src/web-tool-core.ts")>("web-tool-core.ts");
	const instance = core.createWebToolCore({
		settings: {
			toolNames: { ...core.DEFAULT_TOOL_NAMES },
			enabledTools: { webSearch: true, sourceCheck: true, fetchContent: true, getSearchContent: true },
			maxInlineContentChars: 1000,
			fetchModes: { defaultMode: "readable", allowedModes: ["readable"] },
		},
		storeFetchedContent: () => {},
	});
	const first = (await instance.sourceCheck({ claim: "c" })).content[0];
	return first && "text" in first ? first.text : "";
}

test("source_check lists supporting and contradicting passages from an assessment", async () => {
	state.claims = [
		{
			claim: "c",
			status: "supported",
			supporting_passages: ["p-1-0", "p-2-0"],
			contradicting_passages: ["p-3-0"],
			rationale: "because",
			confidence: 0.9,
		},
	];
	const body = await check();
	assert.match(body, /\*\*Supporting passages:\*\* p-1-0, p-2-0/);
	assert.match(body, /\*\*Contradicting passages:\*\* p-3-0/);
});

test("source_check omits the assessment section when no claims were assessed", async () => {
	state.claims = undefined;
	assert.doesNotMatch(await check(), /Status:/);
});
