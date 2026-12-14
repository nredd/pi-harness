import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, stubFetch, withConfig } from "./fixtures/harness.ts";
import { testProviderConfiguration } from "./fixtures/provider-configuration.ts";

testProviderConfiguration({
	file: "cloro",
	available: "isCloroAvailable",
	search: "searchWithCloro",
	env: "CLORO_API_KEY",
});

test("AI mode accepts an answer without sources and ignores empty and duplicate filters", async () => {
	withConfig({ cloroApiKey: "synthetic-key", cloroMode: "aimode" });
	const { searchWithCloro } = await freshImport<typeof import("../src/cloro.ts")>("cloro.ts");
	stubFetch(Response.json({ result: { text: "reply" } }));
	assert.deepEqual(await searchWithCloro("q", { domainFilter: ["-", "example.test", "EXAMPLE.TEST"] }), {
		answer: "reply",
		results: [],
	});
});
