import assert from "node:assert/strict";
import { test } from "vitest";
import type { SearchOptions, SearchResponse } from "../../src/perplexity.ts";
import { freshImport, stubFetch, withConfig } from "./harness.ts";

type ProviderFixture = {
	file: string;
	available: string;
	search: string;
	env: string;
	response?: { field: string; url: string };
};

/** Exercise each provider's own config parser and the distinction between absent and invalid config. */
export function testProviderConfiguration({ file, available, search, env, response }: ProviderFixture): void {
	async function load(config: unknown, key?: string) {
		withConfig(config, { [env]: key });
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

	if (!response) return;
	test("filters malformed entries and accepts multiple normalized include domains", async () => {
		const provider = await load(undefined, "synthetic-key");
		const good = "https://docs.first.example/entry";
		const other = "https://second.example/entry";
		stubFetch(
			Response.json({
				[response.field]: [
					null,
					12,
					{},
					{ [response.url]: "https://[invalid" },
					{ [response.url]: "ftp://first.example/file" },
					{ [response.url]: good, title: " First " },
					{ [response.url]: other },
					{ [response.url]: "https://third.example/" },
				],
			}),
		);
		const { results } = await provider.search("query", {
			domainFilter: ["-", "bad", "FIRST.EXAMPLE", "https://first.example/path", "second.example"],
		});
		assert.deepEqual(
			results.map(({ title, url }) => [title, url]),
			[
				["First", good],
				["Source 2", other],
			],
		);
	});

	test("transport rejects malformed envelopes and preserves network errors", async () => {
		const provider = await load(undefined, "synthetic-key");
		for (const body of [null, [], { [response.field]: "wrong shape" }]) {
			stubFetch(Response.json(body));
			await assert.rejects(provider.search("query"), /invalid response/);
		}
		const failure = new TypeError("connection closed");
		stubFetch(() => {
			const reply = new Response();
			reply.json = async () => {
				throw failure;
			};
			return reply;
		});
		await assert.rejects(provider.search("query"), (error) => error === failure);
	});
}
