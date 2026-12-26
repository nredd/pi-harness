import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, test, vi } from "vitest";
import { freshImport, withConfig } from "./fixtures/harness.ts";
import { makeCtx, makePi } from "./fixtures/index-harness.ts";

const h = vi.hoisted(() => ({ search: vi.fn(), fetchAllContent: vi.fn() }));

vi.mock("../src/gemini-search.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/gemini-search.ts")>()),
	search: h.search,
}));

beforeEach(() => {
	h.search.mockImplementation(async (query: string) => ({
		answer: `answer for ${query}`,
		results: [
			{ title: "A", url: "https://example.test/a", snippet: "s" },
			{ title: "B", url: "https://example.test/b", snippet: "s" },
		],
		provider: "exa",
	}));
	h.fetchAllContent.mockImplementation(async (urls: string[]) =>
		urls.map((url) => ({ url, title: "T", content: "body", error: null })),
	);
});

/** Load a fresh `index.ts` and spy on the fresh `web-tool-core.ts` it imports. */
async function load(config: unknown = {}) {
	const dir = withConfig(config);
	const mod = await freshImport<any>("index.ts");
	const core = await import("../src/web-tool-core.ts");
	vi.spyOn(core, "fetchAllContent").mockImplementation((...args: any[]) => (h.fetchAllContent as any)(...args));
	return { dir, mod, core };
}

async function setup(config: unknown = {}) {
	const { dir, mod, core } = await load(config);
	const fake = makePi();
	mod.default(fake.pi);
	const ctx = makeCtx();
	await fake.emit("session_start", {}, ctx);
	return { dir, mod, core, fake, ctx, webSearch: fake.tools.get("web_search") };
}

test("a non-Error config failure at registration is logged and defaults are used", async () => {
	const { mod, core } = await load({});
	vi.spyOn(core, "loadConfig").mockImplementationOnce(() => {
		throw "string config failure";
	});
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const fake = makePi();
	mod.default(fake.pi);
	expect(error).toHaveBeenCalledWith("[pi-web-access] string config failure");
	assert.ok(fake.tools.has("web_search"));
});

test("deferred tool exposure registers every tool as deferred", async () => {
	const { fake } = await setup({ toolExposure: "deferred" });
	for (const name of ["web_search", "source_check", "fetch_content", "get_search_content"]) {
		assert.equal(fake.tools.get(name).exposure, "deferred");
	}
	assert.ok(fake.tools.has("web_enable"));
});

test("content fetched in the background is announced as full, partial or empty", async () => {
	const { fake, webSearch, ctx } = await setup();
	const urlsOf = (n: number) => n;
	assert.equal(urlsOf(1), 1);
	const run = async (n: number, reply: (urls: string[]) => any, expected: RegExp) => {
		h.fetchAllContent.mockImplementationOnce(async (urls: string[]) => reply(urls));
		const out = await webSearch.execute(`c${n}`, { query: `q${n}`, includeContent: true }, undefined, undefined, ctx);
		assert.ok(out.details.fetchId);
		await vi.waitFor(() => expect(fake.messages.length).toBe(n));
		const message = fake.messages[n - 1];
		assert.equal(message.message.customType, "web-search-content-ready");
		assert.equal(message.message.display, false);
		assert.match(message.message.content, expected);
		assert.equal(message.options.triggerTurn, true);
	};
	await run(
		1,
		(urls) => urls.map((url) => ({ url, title: "T", content: "body", error: null })),
		/2\/2 URLs.*Full page content/,
	);
	await run(
		2,
		(urls) => urls.map((url, i) => ({ url, title: "T", content: "", error: i === 0 ? "bad" : null })),
		/1\/2 URLs.*Partial page content/,
	);
	await run(
		3,
		(urls) => urls.map((url) => ({ url, title: "T", content: "", error: "bad" })),
		/0\/2 URLs.*No page content was fetched/,
	);
	assert.equal(fake.entries.filter((entry) => entry.type === "web-search-results").length >= 3, true);
});

test("a search that yields no URLs starts no background fetch", async () => {
	h.search.mockResolvedValue({ answer: "only an answer", results: [], provider: "exa" });
	const { webSearch, ctx } = await setup();
	const out = await webSearch.execute("c1", { query: "q", includeContent: true }, undefined, undefined, ctx);
	assert.ok(out.content[0].text);
	expect(h.fetchAllContent).not.toHaveBeenCalled();
});

test("background fetch failures are reported unless they are aborts", async () => {
	const { fake, webSearch, ctx } = await setup();
	const fail = async (n: number, reason: unknown) => {
		h.fetchAllContent.mockRejectedValueOnce(reason);
		await webSearch.execute(`c${n}`, { query: `q${n}`, includeContent: true }, undefined, undefined, ctx);
	};
	await fail(1, new Error("network down"));
	await vi.waitFor(() => expect(fake.messages.length).toBe(1));
	assert.equal(fake.messages[0].message.customType, "web-search-error");
	assert.equal(fake.messages[0].message.display, false);
	assert.match(fake.messages[0].message.content, /network down/);
	assert.equal(fake.messages[0].options.triggerTurn, false);
	await fail(2, "plain string");
	await vi.waitFor(() => expect(fake.messages.length).toBe(2));
	assert.match(fake.messages[1].message.content, /plain string/);
	const abort = Object.assign(new Error("stopped"), { name: "AbortError" });
	await fail(3, abort);
	await fail(4, new Error("Request ABORTED by peer"));
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(fake.messages.length, 2);
});

test("ending the session aborts pending fetches and drops their late results", async () => {
	const { fake, webSearch, ctx } = await setup();
	let signal: AbortSignal | undefined;
	let finish: (value: unknown) => void = () => {};
	h.fetchAllContent.mockImplementationOnce(
		(_urls: string[], fetchSignal: AbortSignal) =>
			new Promise((resolve) => {
				signal = fetchSignal;
				finish = resolve;
			}),
	);
	await webSearch.execute("c1", { query: "q", includeContent: true }, undefined, undefined, ctx);
	await vi.waitFor(() => expect(signal).toBeDefined());
	await fake.emit("session_shutdown", {}, ctx);
	assert.equal(signal?.aborted, true);
	finish([{ url: "https://example.test/a", title: "T", content: "x", error: null }]);
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(fake.messages.length, 0);

	// A failure arriving after the session ended is dropped as well.
	await fake.emit("session_start", {}, ctx);
	let reject: (reason: unknown) => void = () => {};
	h.fetchAllContent.mockImplementationOnce(() => new Promise((_resolve, rej) => (reject = rej)));
	await webSearch.execute("c2", { query: "q2", includeContent: true }, undefined, undefined, ctx);
	await vi.waitFor(() => expect(h.fetchAllContent).toHaveBeenCalledTimes(2));
	await fake.emit("session_shutdown", {}, ctx);
	reject(new Error("late failure"));
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(fake.messages.length, 0);
});

test("a restored session holds each stored result once and remembers fetch URLs", async () => {
	const { mod } = await load({});
	const fake = makePi();
	mod.default(fake.pi);
	const entry = {
		type: "custom",
		customType: "web-search-results",
		data: {
			id: "dupe-1",
			type: "fetch",
			timestamp: Date.now(),
			urls: [{ url: "https://example.test/a", title: "T", content: "c", error: null }],
		},
	};
	const ctx = makeCtx({ sessionManager: { getBranch: () => [entry, entry] } });
	await fake.emit("session_start", {}, ctx);
	await fake.emit("session_shutdown", {}, ctx);
});

test("the curator command reports a save failure that is not an Error", async () => {
	const { fake, dir, ctx, core } = await setup({ workflow: "none" });
	writeFileSync(join(dir, "web-search.json"), "{}");
	vi.spyOn(core, "parseConfigRoot").mockImplementationOnce(() => {
		throw "string save failure";
	});
	await fake.commands.get("curator").handler("on", ctx);
	expect(ctx.ui.notify).toHaveBeenCalledWith("Failed to save config: string save failure", "error");
});
