import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";

const KEY = "synthetic-brightdata-credential";

async function load() {
	withConfig(undefined, { BRIGHTDATA_API_KEY: KEY, BRIGHTDATA_SERP_ZONE: "serp_zone" });
	return await freshImport<typeof import("../src/brightdata.ts")>("brightdata.ts");
}

test("an exclude-only domain filter keeps every other host", async () => {
	const { searchWithBrightData } = await load();
	stubFetch(
		json({
			organic: [
				{ link: "https://good.example/a", title: "A", description: "a" },
				{ link: "https://bad.example/b", title: "B", description: "b" },
			],
		}),
	);
	const result = await searchWithBrightData("q", { domainFilter: ["-bad.example"] });
	assert.deepEqual(
		result.results.map((entry) => entry.url),
		["https://good.example/a"],
	);
});

test("non-Error transport failures are reported and redacted", async () => {
	const { searchWithBrightData } = await load();
	stubFetch((() => {
		throw `socket closed for ${KEY}`;
	}) as never);
	await assert.rejects(
		searchWithBrightData("q"),
		(err: Error) => err instanceof Error && !err.message.includes(KEY) && /socket closed/.test(err.message),
	);
	stubFetch((() => {
		throw "plain failure";
	}) as never);
	await assert.rejects(searchWithBrightData("q"), (err) => err === "plain failure");
});
