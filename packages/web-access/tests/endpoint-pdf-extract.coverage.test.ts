import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";

type Mod = typeof import("../src/endpoint-pdf-extract.ts");
const input = Uint8Array.from([0x25, 0x50, 0x44, 0x46]).buffer;
const lookup = async () => [{ address: "93.184.216.34", family: 4 as const }];
const ENDPOINT = "https://parser.example/parse";

afterEach(() => {
	vi.doUnmock("node:timers/promises");
});

async function load(pdf?: Record<string, unknown>, env: Record<string, string | undefined> = {}): Promise<Mod> {
	// Polls happen immediately: the wait between them is not what these tests exercise.
	vi.doMock("node:timers/promises", () => ({ setTimeout: async () => undefined }));
	withConfig(pdf ? { pdf } : undefined, { PDF_ENDPOINT_URL: ENDPOINT, ...env });
	return await freshImport<Mod>("endpoint-pdf-extract.ts");
}

const run = (mod: Mod, options: Partial<Parameters<Mod["extractPDFViaEndpoint"]>[1]> = {}) =>
	mod.extractPDFViaEndpoint(input, { maxPages: 2, lookup, ...options });

test("config file problems: unparsable JSON, missing or odd pdf sections, blank values", async () => {
	const dir = withConfig(undefined, { PDF_ENDPOINT_URL: undefined });
	writeFileSync(join(dir, "web-search.json"), "{ nope");
	const broken = await freshImport<Mod>("endpoint-pdf-extract.ts");
	expect(() => broken.getEndpointUrl()).toThrow(/Failed to parse .*web-search\.json/);

	for (const content of ["null", "{}", '{"pdf": 5}', '{"pdf": {"endpointUrl": "   "}}']) {
		const d = withConfig(undefined, { PDF_ENDPOINT_URL: undefined });
		writeFileSync(join(d, "web-search.json"), content);
		const mod = await freshImport<Mod>("endpoint-pdf-extract.ts");
		assert.equal(mod.getEndpointUrl(), null, content);
	}
});

test("availability stays true for a malformed URL, and extraction requires a URL", async () => {
	const mod = await load(undefined, { PDF_ENDPOINT_URL: "ftp://nope" });
	assert.equal(mod.isEndpointApiAvailable(), true);
	const none = await load(undefined, { PDF_ENDPOINT_URL: undefined });
	await expect(run(none)).rejects.toThrow(/requires a configured pdf.endpointUrl/);
});

test("the configured engine is forwarded and the configured timeout is capped", async () => {
	const mod = await load({ endpointEngine: " marker ", endpointTimeoutMs: 10_000_000 });
	let engine: unknown;
	stubFetch((_url, init) => {
		engine = (init as { body: FormData }).body.get("engine");
		return json({ markdown: "ok\u0000", pages: 3 });
	});
	assert.deepEqual(await run(mod), { markdown: "ok", pages: 3 });
	assert.equal(engine, "marker");
	const small = await load({ endpointTimeoutMs: 5000 });
	stubFetch(json({ markdown: "ok" }));
	assert.deepEqual(await run(small), { markdown: "ok", pages: undefined });
});

test("bodiless, non-object and empty answers are rejected with the right message", async () => {
	const mod = await load();
	stubFetch(new Response(null, { status: 200 }));
	await expect(run(mod)).rejects.toThrow(/non-JSON response/);
	stubFetch(new Response("null", { status: 200 }));
	await expect(run(mod)).rejects.toThrow(/non-JSON response/);
	stubFetch(json({ error: "bad pdf" }));
	await expect(run(mod)).rejects.toThrow(/endpoint failed: bad pdf/);
	stubFetch(json({ markdown: 5 }));
	await expect(run(mod)).rejects.toThrow(/returned no markdown/);
});

test("HTTP errors carry a bounded body preview, or nothing when it is empty or unreadable", async () => {
	const mod = await load();
	stubFetch(new Response("", { status: 500 }));
	await expect(run(mod)).rejects.toThrow(/HTTP 500$/);
	stubFetch(new Response("busy", { status: 503 }));
	await expect(run(mod)).rejects.toThrow(/HTTP 503: busy$/);
	const body = new ReadableStream({
		pull(controller) {
			controller.error(new Error("stream broke"));
		},
	});
	stubFetch(new Response(body, { status: 502 }));
	await expect(run(mod)).rejects.toThrow(/HTTP 502$/);
});

function jobs(...polls: Array<Response | (() => Response)>) {
	let index = 0;
	stubFetch((url) => {
		if (url === ENDPOINT) return json({ job_id: "j 1" });
		const next = polls[Math.min(index++, polls.length - 1)];
		return typeof next === "function" ? next() : next.clone();
	});
}

test("job polling reports status failures, job errors and missing results", async () => {
	const mod = await load();
	jobs(new Response("gone", { status: 404 }));
	await expect(run(mod)).rejects.toThrow(/job status returned HTTP 404: gone/);
	jobs(json({ status: "ERROR", error: "oom" }));
	await expect(run(mod)).rejects.toThrow(/job failed: oom/);
	jobs(json({ status: "failed" }));
	await expect(run(mod)).rejects.toThrow(/job failed: unknown parser error/);
	jobs(json({ status: "done" }));
	await expect(run(mod)).rejects.toThrow(/completed without a result/);
	jobs(json({ status: "done", result: "5" }));
	await expect(run(mod)).rejects.toThrow(/completed without a result/);
	jobs(json({ status: "done", result: "# raw\u0000 markdown" }));
	assert.deepEqual(await run(mod), { markdown: "# raw markdown" });
	jobs(json({ status: "done", result: '{"markdown":"parsed"}' }));
	assert.equal((await run(mod)).markdown, "parsed");
});

test("a job that never finishes times out", async () => {
	const mod = await load();
	jobs(json({ status: "running" }));
	await expect(run(mod, { timeoutMs: 30 })).rejects.toThrow(/job timed out/);
});

test("a loopback parser needs no injected resolver", async () => {
	const mod = await load(undefined, { PDF_ENDPOINT_URL: "http://127.0.0.1:9/parse" });
	stubFetch(json({ markdown: "local" }));
	assert.equal((await mod.extractPDFViaEndpoint(input, { maxPages: 1 })).markdown, "local");
});
