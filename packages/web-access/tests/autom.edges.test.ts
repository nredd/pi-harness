import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, stubFetch, withConfig } from "./fixtures/harness.ts";
import { testProviderConfiguration } from "./fixtures/provider-configuration.ts";

testProviderConfiguration({
	file: "autom",
	available: "isAutomAvailable",
	search: "searchWithAutom",
	env: "AUTOM_API_KEY",
	response: { field: "organic_results", url: "link" },
});

test("preserves caller cancellation", async () => {
	withConfig({ automApiKey: "synthetic-key" });
	const { searchWithAutom } = await freshImport<typeof import("../src/autom.ts")>("autom.ts");
	const caller = new AbortController();
	stubFetch(() => {
		caller.abort();
		throw caller.signal.reason;
	});
	await assert.rejects(searchWithAutom("test", { signal: caller.signal }), { name: "AbortError" });
});
