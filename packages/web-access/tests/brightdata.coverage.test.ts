import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, vi } from "vitest";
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

test("a malformed config file reports the parse position but never the quoted text", async () => {
	const dir = withConfig(undefined, { BRIGHTDATA_API_KEY: KEY, BRIGHTDATA_SERP_ZONE: undefined });
	writeFileSync(join(dir, "web-search.json"), "{ not json");
	const { searchWithBrightData } = await freshImport<typeof import("../src/brightdata.ts")>("brightdata.ts");
	// The position wording is engine-specific, so pin both shapes.
	const parse = vi.spyOn(JSON, "parse");
	parse.mockImplementationOnce(() => {
		throw new SyntaxError(`Unexpected token 'b', "${KEY}" at position 7 (line 1 column 8)`);
	});
	const positioned = String(await searchWithBrightData("q").catch((err: Error) => err.message));
	assert.match(positioned, /not valid JSON, at position 7 \(line 1 column 8\)/);
	assert.ok(!positioned.includes(KEY));
	parse.mockImplementationOnce(() => {
		throw new SyntaxError(`quoted ${KEY}`);
	});
	const plain = String(await searchWithBrightData("q").catch((err: Error) => err.message));
	assert.match(plain, /not valid JSON$/);
});
