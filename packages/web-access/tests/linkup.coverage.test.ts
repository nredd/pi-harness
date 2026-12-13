import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";

async function linkup(config?: unknown) {
	withConfig(config, { LINKUP_API_KEY: undefined });
	return freshImport<typeof import("../src/linkup.ts")>("linkup.ts");
}

test("Linkup works without a config file and reports the missing key", async () => {
	const { isLinkupAvailable, searchWithLinkup } = await linkup();
	assert.equal(isLinkupAvailable(), false);
	await assert.rejects(searchWithLinkup("q"), /Linkup API key not found/);
});

test("Linkup rejects malformed or non-object config", async () => {
	await assert.rejects((await linkup("{nope")).searchWithLinkup("q"), /expected valid JSON/);
	await assert.rejects((await linkup("[]")).searchWithLinkup("q"), /expected a JSON object/);
	await assert.rejects((await linkup({ linkupApiKey: "k", linkupDepth: 3 })).searchWithLinkup("q"), /linkupDepth/);
});

test("Linkup skips blank domains, normalizes whitespace and keeps non-text fields out", async () => {
	const { searchWithLinkup } = await linkup({ linkupApiKey: "k" });
	stubFetch(
		json({
			results: [
				{ type: "text", name: 7, url: "https://a.example/x", content: 42 },
				{ type: "text", name: "  Spaced \n name ", url: "https://a.example/y", content: " body\ttext " },
				{ type: "image", url: "https://a.example/z" },
				{ type: "text", url: "not a url" },
				{ type: "text", url: "ftp://a.example/f" },
				{ type: "text", url: "https://blocked.example/b", name: "b" },
				null,
			],
		}),
	);
	const out = await searchWithLinkup("q", {
		domainFilter: ["", "  ", "-blocked.example", "a.example"],
		includeContent: true,
	});
	assert.deepEqual(
		out.results.map((r) => [r.title, r.snippet]),
		[
			["Source 1", ""],
			["Spaced name", "body text"],
		],
	);
	assert.equal(out.inlineContent?.length, 1);
});

test("Linkup wraps non-Error failures and redacts the key", async () => {
	const { searchWithLinkup } = await linkup({ linkupApiKey: "sekrit" });
	stubFetch(() => {
		throw "boom sekrit";
	});
	await assert.rejects(searchWithLinkup("q"), (error: Error) => {
		assert.equal(error.message.includes("sekrit"), false);
		assert.match(error.message, /boom/);
		return true;
	});
});
