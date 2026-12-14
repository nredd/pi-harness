import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, stubFetch, withConfig } from "./fixtures/harness.ts";
import { testProviderConfiguration } from "./fixtures/provider-configuration.ts";

testProviderConfiguration({
	file: "sofya",
	available: "isSofyaAvailable",
	search: "searchWithSofya",
	env: "SOFYA_API_KEY",
	response: { field: "results", url: "url" },
});

test("uses a description when a result has no content", async () => {
	withConfig({ sofyaApiKey: "synthetic-key" });
	const { searchWithSofya } = await freshImport<typeof import("../src/sofya.ts")>("sofya.ts");
	stubFetch(Response.json({ results: [{ url: "https://example.test/", description: "description" }] }));
	assert.equal((await searchWithSofya("q")).results[0].snippet, "description");
});
