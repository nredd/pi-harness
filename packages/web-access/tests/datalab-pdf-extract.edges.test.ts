import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { freshImport, json, withConfig } from "./fixtures/harness.ts";

type Mod = typeof import("../src/datalab-pdf-extract.ts");
const KEY = "synthetic-datalab-key";
const input = Uint8Array.from([1, 2, 3]).buffer;

async function load(env: Record<string, string | undefined> = {}, config?: unknown): Promise<Mod> {
	withConfig(config, { DATALAB_API_KEY: KEY, ...env });
	return await freshImport<Mod>("datalab-pdf-extract.ts");
}

type Override = (url: string, init: RequestInit) => Response | Promise<Response> | undefined;

/** Scripted Datalab service; `override` may answer any request first. */
function serve(override: Override = () => undefined) {
	const calls: { url: string; method: string }[] = [];
	vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit = {}) => {
		const target = String(url);
		const method = init.method ?? "GET";
		calls.push({ url: target, method });
		const custom = await override(target, init);
		if (custom) return custom;
		if (method === "DELETE") return new Response("", { status: 200 });
		if (method === "PUT") return new Response("", { status: 200 });
		if (target.endsWith("/files/upload"))
			return json({ file_id: 7, upload_url: "https://storage.example/put/7", reference: "datalab://file-7" });
		if (target.endsWith("/confirm")) return json({ file_id: 7, reference: "datalab://file-7" });
		if (target.endsWith("/convert")) return json({ status: "complete", markdown: "# T", page_count: 2 });
		throw new Error(`unexpected ${method} ${target}`);
	});
	return calls;
}

const run = (mod: Mod, options: Partial<Parameters<Mod["extractPDFViaDatalab"]>[1]> = {}) =>
	mod.extractPDFViaDatalab(input, { maxPages: 3, title: "Doc", ...options });

test("an unparsable config file is reported by path", async () => {
	const dir = withConfig(undefined, { DATALAB_API_KEY: undefined });
	writeFileSync(join(dir, "web-search.json"), "{ nope");
	const mod = await freshImport<Mod>("datalab-pdf-extract.ts");
	expect(() => mod.isDatalabApiAvailable()).toThrow(/Failed to parse .*web-search\.json/);
});

test("mode names are normalized and unknown modes rejected", async () => {
	const mod = await load();
	assert.equal(mod.normalizeDatalabMode(" ACCURATE "), "accurate");
	assert.equal(mod.normalizeDatalabMode(undefined), "balanced");
	expect(() => mod.normalizeDatalabMode("turbo")).toThrow(/expected "fast", "balanced", or "accurate", got "turbo"/);
});

test("a missing credential, upload_url or file reference stops the conversion", async () => {
	const keyless = await load({ DATALAB_API_KEY: undefined });
	serve();
	await expect(run(keyless)).rejects.toThrow(/requires a configured Datalab API key/);

	const mod = await load();
	serve((url) => (url.endsWith("/files/upload") ? json({ file_id: 7 }) : undefined));
	await expect(run(mod)).rejects.toThrow(/missing upload_url/);

	serve((url, init) => {
		if (url.endsWith("/files/upload") && init.method === "POST")
			return json({ file_id: 7, upload_url: "https://storage.example/put/7" });
		if (url.endsWith("/confirm")) return json({ file_id: "  ", reference: " " });
		return undefined;
	});
	await expect(run(mod)).rejects.toThrow(/missing file reference/);
});

test("a failed storage upload is reported with its status", async () => {
	const mod = await load();
	serve((_url, init) =>
		init.method === "PUT" ? new Response("", { status: 403, statusText: "Forbidden" }) : undefined,
	);
	await expect(run(mod)).rejects.toThrow(/upload failed: HTTP 403 Forbidden/);
});

test("confirmation may replace the file id and reference", async () => {
	const mod = await load();
	const calls = serve((url) =>
		url.endsWith("/confirm") ? json({ file_id: "9", reference: "datalab://file-9" }) : undefined,
	);
	const result = await run(mod);
	assert.equal(result.pages, 2);
	await vi.waitFor(() => assert.ok(calls.some((call) => call.method === "DELETE" && call.url.endsWith("/files/9"))));
});

test("page counts fall back to markers and quality scores are optional", async () => {
	const mod = await load();
	serve((url) =>
		url.endsWith("/convert")
			? json({
					status: "complete",
					markdown: "<!-- Page 1 -->\na\n<!-- Page 2 -->\nb",
					page_count: 0,
					parse_quality_score: 3,
				})
			: undefined,
	);
	assert.deepEqual(await run(mod), {
		markdown: "<!-- Page 1 -->\na\n<!-- Page 2 -->\nb",
		pages: 2,
		parseQualityScore: 3,
	});
	serve((url) =>
		url.endsWith("/convert") ? json({ status: "complete", markdown: "x", page_count: "many" }) : undefined,
	);
	assert.equal((await run(mod)).pages, 0);
});

test("failed submissions surface the upstream error or a default", async () => {
	const mod = await load();
	serve((url) => (url.endsWith("/convert") ? json({ status: "failed", error: "bad pdf" }) : undefined));
	await expect(run(mod)).rejects.toThrow(/failed: bad pdf/);
	serve((url) => (url.endsWith("/convert") ? json({ status: "failed" }) : undefined));
	await expect(run(mod)).rejects.toThrow(/failed: unknown error/);
});

test("polling surfaces failures and completes", async () => {
	const mod = await load();
	for (const [final, pattern] of [
		[{ status: "failed", error: "poll boom" }, /failed: poll boom/],
		[{ status: "failed" }, /failed: unknown error/],
	] as const) {
		serve((url) => {
			if (url.endsWith("/convert")) return json({ success: true, request_check_url: "/api/v1/check/1" });
			if (url.endsWith("/check/1")) return json(final);
			return undefined;
		});
		await expect(run(mod)).rejects.toThrow(pattern);
	}
	serve((url) => {
		if (url.endsWith("/convert")) return json({ success: true, request_check_url: "/api/v1/check/1" });
		if (url.endsWith("/check/1")) return json({ status: "complete", markdown: "done", page_count: 1 });
		return undefined;
	});
	assert.equal((await run(mod)).markdown, "done");
});

test("check URLs and the API base must be valid", async () => {
	const mod = await load();
	serve((url) => (url.endsWith("/convert") ? json({ success: true, request_check_url: "http://[" }) : undefined));
	await expect(run(mod)).rejects.toThrow(/invalid request_check_url/);
	const broken = await load({ DATALAB_API_BASE: "not a url" });
	serve((url) => {
		if (url.endsWith("/convert")) return json({ success: true, request_check_url: "/x" });
		return undefined;
	});
	await expect(run(broken)).rejects.toThrow(/Failed to parse DATALAB_API_BASE/);
});

test("transport errors are redacted and keep their name; non-Error values pass through", async () => {
	const mod = await load();
	serve((url) => {
		if (url.endsWith("/files/upload")) {
			const error = new TypeError(`connect failed for ${KEY}`);
			throw error;
		}
		return undefined;
	});
	await expect(run(mod)).rejects.toMatchObject({ name: "TypeError", message: expect.not.stringContaining(KEY) });
	serve((url) => {
		if (url.endsWith("/files/upload")) throw `plain ${KEY}`;
		return undefined;
	});
	await expect(run(mod)).rejects.toThrow(/plain/);
	serve((url) => {
		if (url.endsWith("/files/upload")) throw "plain failure";
		return undefined;
	});
	await expect(run(mod)).rejects.toBe("plain failure");
});

test("HTTP errors without a body, bad JSON, oversize and empty bodies are rejected", async () => {
	const mod = await load();
	const upload = (response: Response) => serve((url) => (url.endsWith("/files/upload") ? response : undefined));
	upload(new Response("", { status: 500, statusText: "Boom" }));
	await expect(run(mod)).rejects.toThrow(/HTTP 500 Boom$/);
	upload(new Response("not json", { status: 200 }));
	await expect(run(mod)).rejects.toThrow(/invalid JSON$/);
	upload(new Response("{}", { status: 200, headers: { "content-length": String(10 * 1024 * 1024) } }));
	await expect(run(mod)).rejects.toThrow(/response too large/);
	upload(new Response(null, { status: 200 }));
	await expect(run(mod)).rejects.toThrow(/invalid JSON$/);
});

test("file names fall back to a default for titles without usable characters", async () => {
	const mod = await load();
	let filename = "";
	serve((url, init) => {
		if (url.endsWith("/files/upload")) filename = JSON.parse(String(init.body)).filename;
		return undefined;
	});
	await run(mod, { title: "!!!" });
	assert.equal(filename, "document.pdf");
});

test("a valid config file supplies the credential and polling continues while processing", async () => {
	const mod = await load({ DATALAB_API_KEY: undefined }, { datalabApiKey: KEY });
	assert.equal(mod.isDatalabApiAvailable(), true);
	vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
	try {
		let polls = 0;
		serve((url) => {
			if (url.endsWith("/convert")) return json({ success: true, request_check_url: "/api/v1/check/1" });
			if (url.endsWith("/check/1")) {
				polls++;
				return json(polls === 1 ? { status: "processing" } : { status: "complete", markdown: "done", page_count: 1 });
			}
			return undefined;
		});
		const pending = run(mod);
		await vi.advanceTimersByTimeAsync(1_500);
		await vi.advanceTimersByTimeAsync(1_500);
		assert.equal((await pending).markdown, "done");
		assert.equal(polls, 2);
	} finally {
		vi.useRealTimers();
	}
});
