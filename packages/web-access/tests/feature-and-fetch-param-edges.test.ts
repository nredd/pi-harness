import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, withConfig } from "./fixtures/harness.ts";

test("image fetching is on unless the config turns it off, and odd documents are ignored", async () => {
	withConfig(undefined);
	assert.equal((await freshImport("feature-config.ts")).isImageEnabled(), true);
	withConfig({ image: { enabled: false } });
	assert.equal((await freshImport("feature-config.ts")).isImageEnabled(), false);
	for (const document of ["5", "null", '"text"']) {
		withConfig(document);
		assert.equal((await freshImport("feature-config.ts")).isImageEnabled(), true);
	}
	withConfig("{nope");
	const bad = await freshImport("feature-config.ts");
	assert.throws(() => bad.isImageEnabled(), /Failed to parse .*web-search\.json/);
	assert.equal(bad.canAttachImages(), false);
	withConfig({});
	assert.equal((await freshImport("feature-config.ts")).canAttachImages(), true);
});

test("a blank proxy string means no proxy rather than an error", async () => {
	withConfig({});
	const { normalizeFetchContentParams } = await freshImport("fetch-params.ts");
	const blank = normalizeFetchContentParams({ url: "https://example.com", proxy: "   " });
	assert.equal(blank.options.proxy, "");
	const none = normalizeFetchContentParams({ url: "https://example.com", proxy: false });
	assert.equal(none.options.proxy, undefined);
});
