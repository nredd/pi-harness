import assert from "node:assert/strict";
import { test } from "vitest";
import { stubFetch, withConfig } from "./fixtures/harness.ts";

const key = "synthetic-transport-key";

const providers = [
	["autom", async () => (await import("../src/autom.ts")).searchWithAutom],
	["cloro", async () => (await import("../src/cloro.ts")).searchWithCloro],
	["outcrawl", async () => (await import("../src/outcrawl.ts")).searchWithOutcrawl],
	["searchapi", async () => (await import("../src/searchapi.ts")).searchWithSearchApi],
	["sofya", async () => (await import("../src/sofya.ts")).searchWithSofya],
	["specstream", async () => (await import("../src/specstream.ts")).searchWithSpecStream],
] as const;

for (const [provider, load] of providers) {
	test(`${provider} handles thrown strings and strips credentials from transport failures`, async () => {
		withConfig({ [`${provider}ApiKey`]: key }, { [`${provider.toUpperCase()}_API_KEY`]: key });
		const search = await load();
		for (const failure of [
			"connection closed",
			`connection closed with ${key}`,
			new TypeError(`connection closed with ${key}`),
		]) {
			stubFetch(() => {
				throw failure;
			});
			await assert.rejects(search("test", { signal: new AbortController().signal }), (error: unknown) => {
				const message = error instanceof Error ? error.message : String(error);
				assert.match(message, /connection closed/);
				assert.ok(!message.includes(key));
				return true;
			});
		}
	});
}
