import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { freshImport, stubFetch, withConfig } from "./fixtures/harness.ts";
import { testProviderConfiguration } from "./fixtures/provider-configuration.ts";

testProviderConfiguration({
	file: "specstream",
	available: "isSpecStreamAvailable",
	search: "searchWithSpecStream",
	env: "SPECSTREAM_API_KEY",
	response: { field: "sources", url: "url" },
});

async function load() {
	withConfig({ specstreamApiKey: "synthetic-key" });
	return freshImport<typeof import("../src/specstream.ts")>("specstream.ts");
}

const page = "https://docs.example/page";

test("search distinguishes caller cancellation from provider timeout", async () => {
	const { searchWithSpecStream: search } = await load();
	const caller = new AbortController();
	stubFetch(() => {
		caller.abort();
		throw caller.signal.reason;
	});
	await assert.rejects(search("query", { signal: caller.signal }), { message: "Aborted" });
	stubFetch(() => {
		throw new DOMException("deadline", "TimeoutError");
	});
	await assert.rejects(search("query"), /SpecStream request timed out/);
});

test("extract distinguishes an invalid response, a failed fetch and empty text", async () => {
	const { extractWithSpecStream: extract } = await load();
	const cases: [unknown, RegExp][] = [
		[{ data: null, error: {} }, /request failed/],
		[{}, /expected results array/],
		[{ results: [] }, /expected one result/],
		[{ results: [{ status: "blocked" }] }, /could not read the page: blocked/],
	];
	for (const [body, expected] of cases) {
		stubFetch(Response.json(body));
		await assert.rejects(extract(page), expected);
	}
	for (const entry of [{ status: "empty" }, { status: "ok", text: null }, { status: "ok", text: "  " }]) {
		stubFetch(Response.json({ results: [entry] }));
		assert.equal(await extract(page), null);
	}
	stubFetch(Response.json({ results: [{ status: "ok", text: " actual text " }] }));
	assert.deepEqual(await extract(page), { url: page, title: "", content: "actual text", error: null });
});

test("extract preserves caller cancellation and labels its own timeout", async () => {
	const { extractWithSpecStream: extract } = await load();
	const caller = new AbortController();
	stubFetch(() => {
		caller.abort();
		throw caller.signal.reason;
	});
	await assert.rejects(extract(page, caller.signal), { name: "AbortError" });
	const deadline = new AbortController();
	vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
	stubFetch(() => {
		deadline.abort();
		throw deadline.signal.reason;
	});
	await assert.rejects(extract(page, undefined, { timeoutMs: 2000 }), /Extract request timed out after 2s/);
});
