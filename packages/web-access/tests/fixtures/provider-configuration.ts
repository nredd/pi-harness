import assert from "node:assert/strict";
import { test } from "vitest";
import type { SearchOptions, SearchResponse } from "../../src/perplexity.ts";
import { freshImport, stubFetch, withConfig } from "./harness.ts";

type ProviderFixture = {
	file: string;
	available: string;
	search: string;
	env: string;
};

/** Exercise each provider's own config parser and the distinction between absent and invalid config. */
export function testProviderConfiguration({ file, available, search, env }: ProviderFixture): void {
	async function load(config: unknown) {
		withConfig(config, { [env]: undefined });
		const module = await freshImport<Record<string, unknown>>(`${file}.ts`);
		return {
			available: module[available] as () => boolean,
			search: module[search] as (query: string, options?: SearchOptions) => Promise<SearchResponse>,
		};
	}

	test("missing config leaves the provider unavailable and rejects a search before fetch", async () => {
		const provider = await load(undefined);
		const calls = stubFetch(Response.json({}));
		assert.equal(provider.available(), false);
		await assert.rejects(provider.search("query"), /API key not found/);
		assert.deepEqual(calls, []);
	});

	test("config distinguishes invalid JSON from invalid JSON shapes", async () => {
		const malformed = await load("{");
		assert.throws(malformed.available, /Failed to parse .*web-search\.json/);
		for (const config of [null, 42, []]) {
			const provider = await load(config);
			assert.throws(provider.available, /Invalid config in .*web-search\.json: expected a JSON object/);
		}
	});
}
