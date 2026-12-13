import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, test, vi } from "vitest";
import { freshImport, withConfig } from "./fixtures/harness.ts";
import { makeCtx, makePi } from "./fixtures/index-harness.ts";

const h = vi.hoisted(() => ({
	startCuratorServer: vi.fn(),
	search: vi.fn(),
	generateSummaryDraft: vi.fn(),
	rewriteSearchQuery: vi.fn(),
	spawn: vi.fn(),
	execFileSync: vi.fn(),
	platform: vi.fn(),
	isGeminiWebAvailable: vi.fn(),
	getActiveGoogleEmail: vi.fn(),
	cookieAccess: vi.fn(),
	diagnostic: vi.fn(),
	diagnosticDetails: vi.fn(),
}));

vi.mock("../src/curator-server.ts", () => ({ startCuratorServer: h.startCuratorServer }));
vi.mock("../src/gemini-search.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/gemini-search.ts")>()),
	search: h.search,
}));
vi.mock("../src/summary-review.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/summary-review.ts")>()),
	generateSummaryDraft: h.generateSummaryDraft,
}));
vi.mock("../src/query-rewrite.ts", () => ({ rewriteSearchQuery: h.rewriteSearchQuery }));
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawn: h.spawn,
	execFileSync: h.execFileSync,
}));
vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	return { ...actual, default: actual, platform: h.platform };
});
vi.mock("../src/gemini-web.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/gemini-web.ts")>()),
	isGeminiWebAvailable: h.isGeminiWebAvailable,
	getActiveGoogleEmail: h.getActiveGoogleEmail,
	getGeminiWebAvailabilityDiagnostic: h.diagnostic,
	getGeminiWebAvailabilityDiagnosticDetails: h.diagnosticDetails,
}));
vi.mock("../src/gemini-web-config.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/gemini-web-config.ts")>()),
	isBrowserCookieAccessAllowed: h.cookieAccess,
}));

interface Captured {
	opts: any;
	callbacks: any;
	handle: any;
}
let captured: Captured[] = [];

function newHandle(url = "http://127.0.0.1:9/curator") {
	return {
		url,
		server: {},
		close: vi.fn(),
		pushResult: vi.fn(),
		pushError: vi.fn(),
		searchesDone: vi.fn(),
		getConnectionState: vi.fn(() => ({ browserConnected: true, lastHeartbeatAgeMs: 1500 })),
	};
}

beforeEach(async () => {
	captured = [];
	const { platform } = await vi.importActual<typeof import("node:os")>("node:os");
	h.platform.mockImplementation(() => "darwin");
	h.platform.mockName(platform());
	h.startCuratorServer.mockImplementation(async (opts: any, callbacks: any) => {
		const handle = newHandle();
		captured.push({ opts, callbacks, handle });
		return handle;
	});
	h.search.mockImplementation(async (query: string) => ({
		answer: `answer for ${query}`,
		results: [{ title: "T", url: "https://example.test/a", snippet: "s" }],
		provider: "exa",
	}));
	h.generateSummaryDraft.mockImplementation(async () => ({
		summary: "generated summary",
		meta: { model: "m/x", durationMs: 3, tokenEstimate: 4, fallbackUsed: false },
	}));
	h.rewriteSearchQuery.mockImplementation(async (query: string) => `${query} rewritten`);
	h.execFileSync.mockImplementation(() => {
		throw new Error("npm unavailable");
	});
	h.spawn.mockReset();
	h.isGeminiWebAvailable.mockResolvedValue(null);
	h.cookieAccess.mockReturnValue(true);
	h.diagnostic.mockReturnValue(null);
	h.diagnosticDetails.mockReturnValue(null);
});

async function setup(config: unknown = {}) {
	const dir = withConfig(config);
	const mod = await freshImport<any>("index.ts");
	const fake = makePi();
	mod.default(fake.pi);
	return { dir, mod, fake, webSearch: fake.tools.get("web_search") };
}

const modelRegistry = (models: any[] = []) => ({
	getAvailable: () => models,
	find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
	isUsingOAuth: () => false,
});

const waitForServer = async (count = 1) => {
	await vi.waitFor(() => expect(captured.length).toBeGreaterThanOrEqual(count));
	return captured[count - 1];
};

test("summary-review runs searches, streams them to the curator and resolves on submit", async () => {
	const { fake, webSearch, dir } = await setup({ summaryModel: " anthropic/claude-haiku-4-5 " });
	const models = [
		{ provider: "anthropic", id: "claude-haiku-4-5" },
		{ provider: "openai", id: "gpt-5-mini" },
	];
	const ctx = makeCtx({ modelRegistry: modelRegistry(models), model: { provider: "zed", id: "other" } });
	h.search.mockImplementation(async (query: string) => {
		if (query === "bad") throw new Error("provider exploded");
		if (query === "multi")
			return {
				answer: "",
				results: [],
				provider: "all",
				providerResponses: [
					{ provider: "exa", answer: "a1", results: [{ title: "E", url: "https://e.test/", snippet: "x" }] },
					{ provider: "brave", answer: "a2", results: [] },
				],
				providerErrors: [{ provider: "tavily", error: "quota" }],
				inlineContent: [{ url: "https://e.test/", title: "E", content: "c", error: null }],
			};
		return { answer: "ok", results: [{ title: "T", url: "not a url", snippet: "s" }], provider: "exa" };
	});
	const onUpdate = vi.fn();
	const promise = webSearch.execute(
		"call1",
		{
			queries: ["plain", "bad", "multi"],
			workflow: "summary-review",
			includeContent: true,
			provider: "exa",
			numResults: 3,
			recencyFilter: "week",
			domainFilter: ["a.test"],
			category: "news",
		},
		undefined,
		onUpdate,
		ctx,
	);
	const { opts, callbacks, handle } = await waitForServer();
	await vi.waitFor(() => expect(handle.searchesDone).toHaveBeenCalled());
	assert.equal(opts.defaultSummaryModel, "anthropic/claude-haiku-4-5");
	assert.deepEqual(
		opts.summaryModels.map((m: any) => m.value),
		["anthropic/claude-haiku-4-5", "openai/gpt-5-mini", "zed/other"],
	);
	expect(handle.pushError).toHaveBeenCalled();
	expect(handle.pushResult).toHaveBeenCalled();
	expect(fake.exec).toHaveBeenCalledWith("open", [handle.url]);
	const phases = onUpdate.mock.calls.map((c) => c[0].details?.phase);
	for (const phase of ["searching", "curating"]) assert.ok(phases.includes(phase), phase);

	// The summary callback streams progress and returns the model draft.
	const draft = await callbacks.onSummarize([0, 1], new AbortController().signal, "m/x", "shorter");
	assert.equal(draft.summary, "generated summary");
	assert.equal(h.generateSummaryDraft.mock.calls[0][3], "m/x");
	// Rewrites and added searches run in the session's proxy scope.
	assert.equal(await callbacks.onRewriteQuery("q", new AbortController().signal), "q rewritten");
	const added = await callbacks.onAddSearch("extra", "brave");
	assert.equal(added[0].provider, "exa");
	callbacks.onAddSearchResults([
		{
			queryIndex: 7,
			query: "extra",
			answer: "a",
			provider: "exa",
			results: [{ title: "T", url: "https://x.test/", domain: "x.test" }],
		},
	]);
	callbacks.onProviderChange("brave");
	callbacks.onProviderChange("auto");
	callbacks.onProviderChange("all");
	assert.equal(JSON.parse(readFileSync(join(dir, "web-search.json"), "utf8")).provider, "all");

	callbacks.onSubmit({
		selectedQueryIndices: [0, 7],
		summary: "  approved  ",
		summaryMeta: { model: "m", durationMs: -1, tokenEstimate: Number.NaN, fallbackUsed: true, edited: true },
		autoApproveRemainingSearches: true,
	});
	const result = await promise;
	assert.match(result.content[0].text, /approved/);
	expect(handle.close).toHaveBeenCalled();
	// A second submission after completion is ignored.
	callbacks.onSubmit({ selectedQueryIndices: [] });
	callbacks.onCancel("user");
	callbacks.onProviderChange("brave");
	callbacks.onAddSearchResults([]);
	await assert.rejects(callbacks.onSummarize([0], new AbortController().signal), /no longer active/);
	await assert.rejects(callbacks.onAddSearch("q"), /no longer active/);
	await assert.rejects(callbacks.onRewriteQuery("q", new AbortController().signal), /no longer active/);
});

test("submitting every result without a summary builds a deterministic one; raw results skip it", async () => {
	const { webSearch } = await setup();
	const ctx = makeCtx();
	const first = webSearch.execute("c1", { query: "alpha", workflow: "summary-review" }, undefined, undefined, ctx);
	const one = await waitForServer(1);
	await vi.waitFor(() => expect(one.handle.searchesDone).toHaveBeenCalled());
	one.callbacks.onSubmit({ selectedQueryIndices: [], summary: "   " });
	const out = await first;
	assert.match(out.content[0].text, /Sources|alpha/);

	const second = webSearch.execute("c2", { query: "beta", workflow: "summary-review" }, undefined, undefined, ctx);
	const two = await waitForServer(2);
	await vi.waitFor(() => expect(two.handle.searchesDone).toHaveBeenCalled());
	two.callbacks.onSubmit({ selectedQueryIndices: [99], rawResults: true });
	const raw = await second;
	assert.ok(raw.content[0].text);
});

test("the curator timeout submits a deterministic summary and cancellations return diagnostics", async () => {
	const { webSearch } = await setup();
	const ctx = makeCtx();
	const timedOut = webSearch.execute("c1", { query: "alpha", workflow: "summary-review" }, undefined, undefined, ctx);
	const one = await waitForServer(1);
	await vi.waitFor(() => expect(one.handle.searchesDone).toHaveBeenCalled());
	one.callbacks.onCancel("timeout");
	assert.ok((await timedOut).content[0].text);

	const cancelled = webSearch.execute(
		"c2",
		{ queries: ["a", "b"], workflow: "summary-review" },
		undefined,
		undefined,
		ctx,
	);
	const two = await waitForServer(2);
	await vi.waitFor(() => expect(two.handle.searchesDone).toHaveBeenCalled());
	two.callbacks.onCancel("user");
	const out = await cancelled;
	assert.equal(out.details.cancelled, true);
	assert.equal(out.details.cancelReason, "user");
	assert.equal(out.details.browserConnected, true);
	assert.equal(out.details.cancelledQueries.length, 2);
	assert.equal(out.isError, true);
});

test("aborting the tool signal cancels an in-flight curated search", async () => {
	const { webSearch } = await setup();
	const controller = new AbortController();
	const releases: Array<() => void> = [];
	h.search.mockImplementation(
		() =>
			new Promise((resolve) => {
				releases.push(() => resolve({ answer: "late", results: [], provider: "exa" }));
			}),
	);
	const promise = webSearch.execute(
		"c1",
		{ queries: ["a", "b", "c", "d"], workflow: "summary-review" },
		controller.signal,
		vi.fn(),
		makeCtx(),
	);
	const one = await waitForServer(1);
	await vi.waitFor(() => expect(h.search).toHaveBeenCalled());
	controller.abort();
	for (const release of releases) release();
	const out = await promise;
	assert.equal(out.details.cancelled, true);
	expect(one.handle.close).toHaveBeenCalled();
});

test("a failing search after cancellation is dropped, and failures stream to the curator as errors", async () => {
	const { webSearch } = await setup();
	const controller = new AbortController();
	let fail: (err: Error) => void = () => {};
	h.search.mockImplementation(
		() =>
			new Promise((_resolve, reject) => {
				fail = reject;
			}),
	);
	const promise = webSearch.execute(
		"c1",
		{ query: "a", workflow: "summary-review" },
		controller.signal,
		undefined,
		makeCtx(),
	);
	await waitForServer(1);
	await vi.waitFor(() => expect(h.search).toHaveBeenCalled());
	controller.abort();
	fail(new Error("late failure"));
	assert.equal((await promise).details.cancelled, true);
});

test("a browser that fails to open leaves the curator running with a manual URL", async () => {
	const { fake, webSearch } = await setup();
	fake.exec.mockResolvedValue({ code: 1, stdout: "", stderr: "no browser" });
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const onUpdate = vi.fn();
	const promise = webSearch.execute("c1", { query: "a", workflow: "summary-review" }, undefined, onUpdate, makeCtx());
	const one = await waitForServer(1);
	await vi.waitFor(() => expect(one.handle.searchesDone).toHaveBeenCalled());
	const phases = onUpdate.mock.calls.map((c) => c[0].details?.phase);
	assert.ok(phases.includes("curator-fallback"));
	expect(error).toHaveBeenCalledWith(expect.stringContaining("no browser"));
	one.callbacks.onCancel("stale");
	const out = await promise;
	assert.match(out.content[0].text, /cancelled/);
	assert.equal(out.details.extraLines.length, 2);

	// A bare exit code is reported when stderr is empty.
	fake.exec.mockResolvedValue({ code: 3, stdout: "", stderr: "" });
	const second = webSearch.execute("c2", { query: "a", workflow: "summary-review" }, undefined, onUpdate, makeCtx());
	const two = await waitForServer(2);
	await vi.waitFor(() => expect(two.handle.searchesDone).toHaveBeenCalled());
	expect(error).toHaveBeenCalledWith(expect.stringContaining("exit code 3"));
	two.callbacks.onCancel("stale");
	await second;
});

test("auto-open can be disabled, and remote mode prints the URL instead", async () => {
	const { fake, webSearch } = await setup({ autoOpenBrowser: false });
	const onUpdate = vi.fn();
	const promise = webSearch.execute("c1", { query: "a", workflow: "summary-review" }, undefined, onUpdate, makeCtx());
	const one = await waitForServer(1);
	await vi.waitFor(() =>
		expect(onUpdate.mock.calls.some((c) => c[0].details?.phase === "curator-fallback")).toBe(true),
	);
	expect(fake.exec).not.toHaveBeenCalled();
	one.callbacks.onCancel("user");
	await promise;
});

test("platform specific browser launch: windows start, linux xdg-open outcomes", async () => {
	const { fake, webSearch } = await setup();
	const ctx = makeCtx();
	const run = async (n: number) => {
		const p = webSearch.execute(`c${n}`, { query: "a", workflow: "summary-review" }, undefined, vi.fn(), ctx);
		const s = await waitForServer(n);
		await vi.waitFor(() => expect(s.handle.searchesDone).toHaveBeenCalled());
		s.callbacks.onCancel("user");
		await p;
	};
	h.platform.mockReturnValue("win32");
	await run(1);
	expect(fake.exec).toHaveBeenCalledWith("cmd", ["/c", "start", "", "http://127.0.0.1:9/curator"]);

	vi.spyOn(console, "error").mockImplementation(() => {});
	const child = (events: Record<string, any[]>) => {
		const handlers: Record<string, (...args: any[]) => void> = {};
		const emitter = {
			once: (event: string, fn: (...args: any[]) => void) => {
				handlers[event] = fn;
				queueMicrotask(() => {
					if (events[event]) fn(...events[event]);
				});
			},
			unref: vi.fn(),
		};
		return emitter;
	};
	h.platform.mockReturnValue("linux");
	h.spawn.mockReturnValueOnce(child({ exit: [0] }));
	await run(2);
	h.spawn.mockReturnValueOnce(child({ exit: [2] }));
	await run(3);
	h.spawn.mockReturnValueOnce(child({ exit: [null] }));
	await run(4);
	h.spawn.mockReturnValueOnce(child({ error: [new Error("spawn failed")] }));
	await run(5);
	h.spawn.mockReturnValueOnce(child({}));
	await run(6);
	expect(h.spawn).toHaveBeenCalledWith("xdg-open", ["http://127.0.0.1:9/curator"], { detached: true, stdio: "ignore" });
});

test("a glimpse window opens, resizes and closes the curator when closed", async () => {
	const root = withConfig({});
	const glimpseRoot = join(root, "global");
	mkdirSync(join(glimpseRoot, "glimpseui", "src"), { recursive: true });
	const windows: any[] = [];
	(globalThis as any).__glimpseWindows = windows;
	writeFileSync(
		join(glimpseRoot, "glimpseui", "src", "glimpse.mjs"),
		`export function open(html, opts) {
			const handlers = {};
			const win = { html, opts, writes: [], closed: 0, on(e, fn) { handlers[e] = fn; }, close() { this.closed++; }, _write(o) { this.writes.push(o); }, handlers };
			globalThis.__glimpseWindows.push(win);
			return win;
		}`,
	);
	h.execFileSync.mockReturnValue(`${glimpseRoot}\n`);
	const mod = await freshImport<any>("index.ts");
	const fake = makePi();
	mod.default(fake.pi);
	const webSearch = fake.tools.get("web_search");
	const promise = webSearch.execute("c1", { query: "a", workflow: "summary-review" }, undefined, vi.fn(), makeCtx());
	const one = await waitForServer(1);
	await vi.waitFor(() => expect(windows.length).toBe(1));
	const win = windows[0];
	assert.match(win.html, /window\.location\.replace\("http:\/\/127\.0\.0\.1:9\/curator"\)/);
	win.handlers.ready({ screen: { visibleHeight: 1000 } });
	win.handlers.ready({ screen: {} });
	win.handlers.ready(undefined);
	win.handlers.message(null);
	win.handlers.message({ type: "other" });
	win.handlers.message({ type: "resize", height: "x" });
	win.handlers.message({ type: "resize", height: 100 });
	win.handlers.message({ type: "resize", height: 5000 });
	assert.deepEqual(
		win.writes.map((w: any) => w.height),
		[400, 850],
	);
	await vi.waitFor(() => expect(one.handle.searchesDone).toHaveBeenCalled());
	win.handlers.closed();
	const out = await promise;
	assert.equal(out.details.cancelled, true);
	// A stale close handler is a no-op.
	win.handlers.closed();
});

test("a glimpse window that throws falls back to the browser, and an unloadable module is cached as absent", async () => {
	const root = withConfig({});
	const glimpseRoot = join(root, "global");
	mkdirSync(join(glimpseRoot, "glimpseui", "src"), { recursive: true });
	writeFileSync(
		join(glimpseRoot, "glimpseui", "src", "glimpse.mjs"),
		"export function open() { throw new Error('window blew up'); }",
	);
	h.execFileSync.mockReturnValue(glimpseRoot);
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const mod = await freshImport<any>("index.ts");
	const fake = makePi();
	mod.default(fake.pi);
	const webSearch = fake.tools.get("web_search");
	const promise = webSearch.execute("c1", { query: "a", workflow: "summary-review" }, undefined, vi.fn(), makeCtx());
	const one = await waitForServer(1);
	await vi.waitFor(() => expect(fake.exec).toHaveBeenCalledWith("open", [one.handle.url]));
	expect(error).toHaveBeenCalledWith(expect.stringContaining("window blew up"));
	one.callbacks.onCancel("user");
	await promise;

	// A module that fails to import is remembered as absent.
	writeFileSync(join(glimpseRoot, "glimpseui", "src", "glimpse.mjs"), "throw new Error('bad module');");
	const mod2 = await freshImport<any>("index.ts");
	const fake2 = makePi();
	mod2.default(fake2.pi);
	const p2 = fake2.tools
		.get("web_search")
		.execute("c2", { query: "a", workflow: "summary-review" }, undefined, vi.fn(), makeCtx());
	const two = await waitForServer(2);
	await vi.waitFor(() => expect(fake2.exec).toHaveBeenCalled());
	two.callbacks.onCancel("user");
	await p2;
	const p3 = fake2.tools
		.get("web_search")
		.execute("c3", { query: "a", workflow: "summary-review" }, undefined, vi.fn(), makeCtx());
	const three = await waitForServer(3);
	await vi.waitFor(() => expect(fake2.exec).toHaveBeenCalledTimes(2));
	three.callbacks.onCancel("user");
	await p3;
});

test("the curate shortcut is inert: a pending curate is already curating", async () => {
	const { fake, webSearch } = await setup({ autoOpenBrowser: false });
	const ctx = makeCtx();
	const promise = webSearch.execute("c1", { query: "a", workflow: "summary-review" }, undefined, vi.fn(), ctx);
	const one = await waitForServer(1);
	await vi.waitFor(() => expect(one.handle.searchesDone).toHaveBeenCalled());
	await fake.shortcuts.get("ctrl+shift+s").handler(ctx);
	expect(ctx.ui.notify).not.toHaveBeenCalled();
	one.callbacks.onCancel("user");
	await promise;
});

test("curated searches report missing context and empty queries", async () => {
	const { webSearch } = await setup();
	const none = await webSearch.execute("c1", {}, undefined, undefined, makeCtx());
	assert.equal(none.details.error, "No query provided");
	const noCtx = await webSearch.execute(
		"c2",
		{ query: "a", workflow: "summary-review" },
		undefined,
		undefined,
		undefined,
	);
	assert.equal(noCtx.details.error, "Missing extension context");
	const summarize = await webSearch.execute(
		"c3",
		{ query: "a", workflow: "auto-summary" },
		undefined,
		undefined,
		undefined,
	);
	assert.equal(summarize.details.error, "Missing extension context");
});

test("auto-summary generates a summary from the search results", async () => {
	const { webSearch } = await setup({ summaryInstructions: "terse" });
	const onUpdate = vi.fn();
	const out = await webSearch.execute(
		"c1",
		{ query: "alpha", workflow: "auto-summary" },
		undefined,
		onUpdate,
		makeCtx(),
	);
	assert.match(out.content[0].text, /generated summary/);
	assert.equal(h.generateSummaryDraft.mock.calls[0][7], "terse");
	assert.ok(onUpdate.mock.calls.some((c) => c[0].details?.phase === "generating-summary"));
});

test("a nested search never opens the curator unless asked", async () => {
	const { fake, webSearch } = await setup({ workflow: "summary-review" });
	const [toolCall] = fake.handlers.get("tool_call") ?? [];
	toolCall({ parentToolCallId: "p", toolName: "web_search", toolCallId: "nested1" });
	const out = await webSearch.execute("nested1", { query: "alpha" }, undefined, undefined, makeCtx());
	assert.match(out.content[0].text, /answer for alpha/);
	assert.equal(captured.length, 0);
	toolCall({ parentToolCallId: "p", toolName: "web_search", toolCallId: "nested2" });
	const promise = webSearch.execute(
		"nested2",
		{ query: "alpha", workflow: "summary-review" },
		undefined,
		undefined,
		makeCtx(),
	);
	const one = await waitForServer(1);
	await vi.waitFor(() => expect(one.handle.searchesDone).toHaveBeenCalled());
	one.callbacks.onCancel("user");
	await promise;
});

test("a non-curated search with content starts a background fetch and reports readiness", async () => {
	const { fake, webSearch } = await setup();
	const ctx = makeCtx();
	await fake.emit("session_start", {}, ctx);
	const stub = vi.fn(
		async (_input: any) =>
			new Response("<html><body><p>hello world paragraph</p></body></html>", {
				status: 200,
				headers: { "content-type": "text/html" },
			}),
	);
	vi.stubGlobal("fetch", stub);
	const out = await webSearch.execute("c1", { query: "alpha", includeContent: true }, undefined, undefined, ctx);
	assert.ok(out.details.fetchId || out.content[0].text);
	await vi.waitFor(() => expect(fake.messages.length).toBeGreaterThan(0), { timeout: 10000 });
	await fake.emit("session_shutdown", {}, ctx);
});

test("resolveCuratorDefaultProvider and bootstrap tolerate a throwing gemini web probe", async () => {
	const { webSearch } = await setup({ curatorTimeoutSeconds: 12.7, workflow: "summary-review" });
	h.isGeminiWebAvailable.mockRejectedValue(new Error("probe failed"));
	const promise = webSearch.execute("c1", { query: "a", provider: ["exa", "brave"] }, undefined, undefined, makeCtx());
	const one = await waitForServer(1);
	assert.equal(one.opts.timeout, 12);
	assert.equal(one.opts.availableProviders.all, true);
	assert.equal(one.opts.defaultProvider, "all");
	await vi.waitFor(() => expect(one.handle.searchesDone).toHaveBeenCalled());
	one.callbacks.onCancel("user");
	await promise;
});

/** Start a curated search and wait until its curator server and searches are ready. */
async function curated(config: unknown, ctx: Record<string, any>, params: Record<string, any> = {}) {
	const env = await setup(config);
	const promise = env.webSearch.execute(
		"cc",
		{ query: "a", workflow: "summary-review", ...params },
		undefined,
		vi.fn(),
		ctx,
	);
	const failure = promise.then(
		() => undefined,
		(err) => err,
	);
	const server = await Promise.race([
		waitForServer(captured.length + 1),
		failure.then((err) => {
			throw err ?? new Error("finished early");
		}),
	]);
	await vi.waitFor(() => expect(server.handle.searchesDone).toHaveBeenCalled());
	return { ...env, promise, server };
}

test("summary model choices honour scope, duplicates, thinking suffixes and unavailable selectors", async () => {
	const models = [
		{ provider: "anthropic", id: "claude-haiku-4-5" },
		{ provider: "anthropic", id: "claude-haiku-4-5" },
		{ provider: "openai", id: "gpt-5-mini" },
		{ provider: "google", id: "gemini-3.6-flash" },
	];
	const registry = {
		getAvailable: () => models,
		find: (provider: string, id: string) =>
			models.find((m) => m.provider === provider && m.id === id) ?? (id === "ghost" ? { provider, id } : undefined),
	};
	const scoped = [{ model: models[0] }, { model: models[2] }];
	const run = async (config: unknown, ctx: Record<string, any>) => {
		const { promise, server } = await curated(config, ctx);
		const { summaryModels, defaultSummaryModel } = server.opts;
		server.callbacks.onCancel("user");
		await promise;
		return { values: summaryModels.map((m: any) => m.value), defaultSummaryModel };
	};
	const scope = await run({}, makeCtx({ modelRegistry: registry, scopedModels: scoped }));
	assert.deepEqual(scope.values, ["anthropic/claude-haiku-4-5", "openai/gpt-5-mini"]);
	const thinking = await run({ summaryModel: "openai/gpt-5-mini:high" }, makeCtx({ modelRegistry: registry }));
	assert.equal(thinking.defaultSummaryModel, "openai/gpt-5-mini:high");
	assert.ok(thinking.values.includes("openai/gpt-5-mini:high"));
	const exact = await run({ summaryModel: "openai/gpt-5-mini" }, makeCtx({ modelRegistry: registry }));
	assert.equal(exact.defaultSummaryModel, "openai/gpt-5-mini");
	for (const summaryModel of ["nodash", "trailing/", "/leading", "nope/missing", "google/ghost"]) {
		const fallback = await run({ summaryModel }, makeCtx({ modelRegistry: registry }));
		assert.equal(fallback.defaultSummaryModel, "anthropic/claude-haiku-4-5");
	}
	const none = await run(
		{ summaryModel: "x/y" },
		makeCtx({ modelRegistry: { getAvailable: () => [], find: () => undefined } }),
	);
	assert.equal(none.defaultSummaryModel, null);
	// A current model outside the available list is offered when in scope.
	const current = await run({}, makeCtx({ modelRegistry: registry, model: { provider: "z", id: "current" } }));
	assert.ok(current.values.includes("z/current"));
	const outside = await run(
		{},
		makeCtx({ modelRegistry: registry, model: { provider: "z", id: "current" }, scopedModels: scoped }),
	);
	assert.ok(!outside.values.includes("z/current"));
	const noModel = await run({}, makeCtx({ modelRegistry: registry, model: undefined }));
	assert.ok(!noModel.values.includes("undefined/undefined"));
});

test("onSummarize handles empty selections, empty model responses and model failures", async () => {
	const { promise, server } = await curated({}, makeCtx());
	const signal = new AbortController().signal;
	await assert.rejects(server.callbacks.onSummarize([42], signal), /No selected results/);
	h.generateSummaryDraft.mockRejectedValueOnce(new Error("Summary model returned empty response"));
	const fallback = await server.callbacks.onSummarize([0, 42], signal);
	assert.equal(fallback.meta.fallbackReason, "summary-model-empty-response");
	h.generateSummaryDraft.mockRejectedValueOnce(new Error("boom"));
	await assert.rejects(server.callbacks.onSummarize([0], signal), /boom/);
	h.generateSummaryDraft.mockRejectedValueOnce("plain string");
	await assert.rejects(server.callbacks.onSummarize([0], signal), (err) => err === "plain string");
	server.callbacks.onCancel("user");
	await promise;
});

test("submissions normalise summary metadata and dedupe URLs across selected queries", async () => {
	const { promise, server } = await curated({}, makeCtx(), { queries: ["one", "two"] });
	server.callbacks.onSubmit({
		selectedQueryIndices: [0, 1, 5],
		summary: "approved text",
		summaryMeta: { model: "m", durationMs: 12, tokenEstimate: 34, fallbackUsed: false },
	});
	const out = await promise;
	assert.equal(out.details.summary.durationMs, 12);
	assert.equal(out.details.summary.tokenEstimate, 34);

	const second = await curated({}, makeCtx(), { queries: ["one", "two"] });
	second.server.callbacks.onSubmit({
		selectedQueryIndices: [],
		summary: "x",
		summaryMeta: { model: null, durationMs: Number.NaN, tokenEstimate: -2, fallbackUsed: false },
	});
	const bad = await second.promise;
	assert.equal(bad.details.summary.durationMs, 0);
	assert.equal(bad.details.summary.tokenEstimate, 1);

	const third = await curated({}, makeCtx());
	third.server.callbacks.onSubmit({ selectedQueryIndices: [0] });
	assert.ok((await third.promise).details.summary.text);
	const fourth = await curated({}, makeCtx());
	fourth.server.callbacks.onSubmit({ selectedQueryIndices: [9] });
	assert.ok((await fourth.promise).details.summary.text);
});

test("inline content for selected sources is kept on submit and on timeout", async () => {
	h.search.mockImplementation(async () => ({
		answer: "a",
		results: [{ title: "E", url: "https://e.test/", snippet: "" }],
		provider: "exa",
		inlineContent: [{ url: "https://e.test/", title: "E", content: "body", error: null }],
	}));
	const first = await curated({}, makeCtx(), { includeContent: true });
	const added = await first.server.callbacks.onAddSearch("more", undefined);
	assert.equal(added.length, 1);
	first.server.callbacks.onSubmit({ selectedQueryIndices: [0], summary: "s" });
	assert.ok((await first.promise).content[0].text);
	const second = await curated({}, makeCtx(), { includeContent: true });
	second.server.callbacks.onCancel("timeout");
	assert.ok((await second.promise).content[0].text);
});

test("added searches resolve their provider against the session selection", async () => {
	const first = await curated({}, makeCtx(), { query: "a", provider: ["exa", "brave"] });
	await first.server.callbacks.onAddSearch("q1", "all");
	await first.server.callbacks.onAddSearch("q2", "auto");
	await first.server.callbacks.onAddSearch("q3", undefined);
	await first.server.callbacks.onAddSearch("q4", "tavily");
	const providers = h.search.mock.calls.slice(-4).map((call) => call[1].provider);
	assert.deepEqual(providers, [["exa", "brave"], ["exa", "brave"], ["exa", "brave"], "tavily"]);
	first.server.callbacks.onCancel("user");
	await first.promise;
	const second = await curated({}, makeCtx(), { query: "a", provider: "brave" });
	await second.server.callbacks.onAddSearch("q", "all");
	assert.equal(h.search.mock.calls.at(-1)?.[1].provider, "all");
	second.server.callbacks.onCancel("user");
	await second.promise;
});

test("a provider change persists even without an existing config file or directory", async () => {
	const first = await curated(undefined, makeCtx());
	first.server.callbacks.onProviderChange("brave");
	assert.equal(JSON.parse(readFileSync(join(first.dir, "web-search.json"), "utf8")).provider, "brave");
	first.server.callbacks.onCancel("user");
	await first.promise;
	const second = await curated({}, makeCtx());
	rmSync(second.dir, { recursive: true });
	second.server.callbacks.onProviderChange("exa");
	assert.equal(JSON.parse(readFileSync(join(second.dir, "web-search.json"), "utf8")).provider, "exa");
	second.server.callbacks.onCancel("user");
	await second.promise;
	// An unreadable config reports the failure without throwing.
	const third = await curated({}, makeCtx());
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	rmSync(join(third.dir, "web-search.json"));
	mkdirSync(join(third.dir, "web-search.json"));
	third.server.callbacks.onProviderChange("exa");
	expect(error).toHaveBeenCalledWith(expect.stringContaining("Failed to persist default provider"));
	third.server.callbacks.onCancel("user");
	await third.promise;
});

test("curator timeout and remote mode follow config", async () => {
	for (const [config, timeout] of [
		[{ curatorTimeoutSeconds: 0.5 }, 20],
		[{ curatorTimeoutSeconds: 9999 }, 600],
		[{ curatorTimeoutSeconds: "x" }, 20],
		[{ curatorRemote: true }, 60],
		[{ curatorRemote: { host: "h.test" }, curatorTimeoutSeconds: 5 }, 5],
	] as const) {
		const run = await curated(config, makeCtx());
		assert.equal(run.server.opts.timeout, timeout);
		run.server.callbacks.onCancel("user");
		await run.promise;
	}
	const remote = await setup({ curatorRemote: true });
	const onUpdate = vi.fn();
	const promise = remote.webSearch.execute(
		"c",
		{ query: "a", workflow: "summary-review" },
		undefined,
		onUpdate,
		makeCtx(),
	);
	const server = await waitForServer(captured.length + 1);
	await vi.waitFor(() =>
		expect(onUpdate.mock.calls.some((c) => c[0].details?.phase === "curator-fallback")).toBe(true),
	);
	expect(remote.fake.exec).not.toHaveBeenCalled();
	server.callbacks.onCancel("user");
	await promise;
	const forced = await setup({ curatorRemote: true, autoOpenBrowser: true });
	const p2 = forced.webSearch.execute("c", { query: "a", workflow: "summary-review" }, undefined, vi.fn(), makeCtx());
	await vi.waitFor(() => expect(forced.fake.exec).toHaveBeenCalled());
	(await waitForServer(captured.length)).callbacks.onCancel("user");
	await p2;
});

test("callbacks that finish after the session ended are rejected or ignored", async () => {
	const { promise, server } = await curated({}, makeCtx());
	let finishDraft: (value: unknown) => void = () => {};
	h.generateSummaryDraft.mockImplementationOnce(() => new Promise((resolve) => (finishDraft = resolve)));
	const draft = server.callbacks.onSummarize([0], new AbortController().signal);
	let finishSearch: (value: unknown) => void = () => {};
	h.search.mockImplementationOnce(() => new Promise((resolve) => (finishSearch = resolve)));
	const search = server.callbacks.onAddSearch("late");
	await vi.waitFor(() => expect(typeof finishSearch).toBe("function"));
	server.callbacks.onCancel("user");
	await promise;
	finishDraft({ summary: "s", meta: { model: null, durationMs: 0, tokenEstimate: 0, fallbackUsed: false } });
	finishSearch({
		answer: "a",
		results: [],
		provider: "exa",
		inlineContent: [{ url: "u", title: "t", content: "c", error: null }],
	});
	await assert.rejects(draft, /no longer active/);
	await assert.rejects(search, /no longer active/);
});

test("an added search with inline content is remembered for the final result", async () => {
	const { promise, server } = await curated({}, makeCtx(), { includeContent: true });
	h.search.mockResolvedValueOnce({
		answer: "a",
		results: [{ title: "N", url: "https://n.test/", snippet: "" }],
		provider: "exa",
		inlineContent: [{ url: "https://n.test/", title: "N", content: "inline body", error: null }],
	});
	const entries = await server.callbacks.onAddSearch("n", "exa");
	server.callbacks.onAddSearchResults(
		entries.map((entry: any, i: number) => ({ ...entry, queryIndex: 10 + i, query: "n" })),
	);
	server.callbacks.onSubmit({ selectedQueryIndices: [10], summary: "s" });
	assert.ok((await promise).content[0].text);
});

test("a curator server that starts after the call ended is closed, and early results are replayed", async () => {
	const { webSearch } = await setup();
	let startServer: (handle: any) => void = () => {};
	h.startCuratorServer.mockImplementationOnce(
		(opts: any, callbacks: any) =>
			new Promise((resolve) => {
				startServer = (handle) => {
					captured.push({ opts, callbacks, handle });
					resolve(handle);
				};
			}),
	);
	const controller = new AbortController();
	const promise = webSearch.execute(
		"c1",
		{ query: "a", workflow: "summary-review" },
		controller.signal,
		vi.fn(),
		makeCtx(),
	);
	await vi.waitFor(() => expect(h.startCuratorServer).toHaveBeenCalled());
	controller.abort();
	const late = newHandle();
	startServer(late);
	await vi.waitFor(() => expect(late.close).toHaveBeenCalled());
	const out = await promise;
	assert.equal(out.details.cancelled, true);
	assert.equal(out.details.extraLines, undefined);
});

test("results gathered before the curator server is ready are replayed to it", async () => {
	const { webSearch } = await setup();
	// Results gathered before the server is ready are replayed to it, errors included.
	h.search.mockClear();
	h.search.mockImplementation(async (query: string) => {
		if (query === "bad") throw new Error("nope");
		return { answer: "a", results: [], provider: undefined };
	});
	let release: (handle: any) => void = () => {};
	h.startCuratorServer.mockImplementationOnce(
		(opts: any, callbacks: any) =>
			new Promise((resolve) => {
				release = (handle) => {
					captured.push({ opts, callbacks, handle });
					resolve(handle);
				};
			}),
	);
	const replay = webSearch.execute(
		"c2",
		{ queries: ["ok", "bad"], workflow: "summary-review" },
		undefined,
		vi.fn(),
		makeCtx(),
	);
	await vi.waitFor(() => expect(h.search).toHaveBeenCalledTimes(2));
	await new Promise((resolve) => setTimeout(resolve, 20));
	const handle = newHandle();
	release(handle);
	await vi.waitFor(() => expect(handle.searchesDone).toHaveBeenCalled());
	expect(handle.pushResult).toHaveBeenCalledWith(0, expect.objectContaining({ provider: expect.any(String) }));
	expect(handle.pushError).toHaveBeenCalled();
	(captured.at(-1) as Captured).callbacks.onCancel("user");
	await replay;
});

test("browser open failures with non-Error values, and closing paths around a failing launch", async () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const first = await setup();
	first.fake.exec.mockRejectedValue("string failure");
	const p1 = first.webSearch.execute("c1", { query: "a", workflow: "summary-review" }, undefined, vi.fn(), makeCtx());
	const one = await waitForServer(captured.length + 1);
	await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining("string failure")));
	one.callbacks.onCancel("user");
	await p1;

	// The server itself failing to start closes the pending curate (the handle is unset).
	const second = await setup();
	h.startCuratorServer.mockRejectedValueOnce(new Error("port busy"));
	const p2 = second.webSearch.execute("c2", { query: "a", workflow: "summary-review" }, undefined, vi.fn(), makeCtx());
	await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining("port busy")));
	const out = await p2;
	assert.equal(out.details.cancelled, true);
	h.startCuratorServer.mockRejectedValueOnce("string port failure");
	const p3 = second.webSearch.execute("c3", { query: "a", workflow: "summary-review" }, undefined, vi.fn(), makeCtx());
	await p3;
	expect(error).toHaveBeenCalledWith(expect.stringContaining("string port failure"));

	// A pre-aborted signal ends the call while the launch is still pending; the late launch failure closes the server.
	const third = await setup();
	let failLaunch: (reason: unknown) => void = () => {};
	third.fake.exec.mockImplementation(() => new Promise((_resolve, reject) => (failLaunch = reject)));
	const aborted = new AbortController();
	aborted.abort();
	const p4 = third.webSearch.execute(
		"c4",
		{ query: "a", workflow: "summary-review" },
		aborted.signal,
		vi.fn(),
		makeCtx(),
	);
	const four = await waitForServer(captured.length + 1);
	await vi.waitFor(() => expect(third.fake.exec).toHaveBeenCalled());
	const result = await p4;
	assert.equal(result.details.cancelled, true);
	failLaunch(new Error("late launch failure"));
	await vi.waitFor(() => expect(four.handle.close).toHaveBeenCalled());
});

test("cancelling while the browser launch is pending still returns diagnostics", async () => {
	const { fake, webSearch } = await setup();
	let finishLaunch: (value: unknown) => void = () => {};
	fake.exec.mockImplementation(() => new Promise((resolve) => (finishLaunch = resolve)));
	const promise = webSearch.execute("c1", { query: "a", workflow: "summary-review" }, undefined, vi.fn(), makeCtx());
	const one = await waitForServer(captured.length + 1);
	await vi.waitFor(() => expect(fake.exec).toHaveBeenCalled());
	await vi.waitFor(() => expect(h.search).toHaveBeenCalled());
	await new Promise((resolve) => setTimeout(resolve, 20));
	one.callbacks.onCancel("user");
	finishLaunch({ code: 0 });
	assert.equal((await promise).details.cancelled, true);
});

test("search failures that are not errors reach the curator as messages", async () => {
	h.search.mockRejectedValue("string search failure");
	const { promise, server } = await curated({}, makeCtx(), { query: "a", proxy: "" });
	expect(server.handle.pushError).toHaveBeenCalledWith(0, "string search failure", undefined, expect.anything());
	server.callbacks.onCancel("user");
	await promise;
});

test("session shutdown closes windows, pending curates and curator servers", async () => {
	const root = withConfig({});
	const glimpseRoot = join(root, "global");
	mkdirSync(join(glimpseRoot, "glimpseui", "src"), { recursive: true });
	writeFileSync(
		join(glimpseRoot, "glimpseui", "src", "glimpse.mjs"),
		`export function open() { return { on() {}, close() { throw new Error("close failed"); }, _write() {} }; }`,
	);
	h.execFileSync.mockReturnValue(glimpseRoot);
	const mod = await freshImport<any>("index.ts");
	const fake = makePi();
	mod.default(fake.pi);
	const promise = fake.tools
		.get("web_search")
		.execute("c1", { query: "a", workflow: "summary-review" }, undefined, vi.fn(), makeCtx());
	const one = await waitForServer(captured.length + 1);
	one.handle.close.mockImplementation(() => {
		throw new Error("server close failed");
	});
	await vi.waitFor(() => expect(one.handle.searchesDone).toHaveBeenCalled());
	await fake.emit("session_shutdown", {}, makeCtx());
	assert.equal((await promise).details.cancelled, true);
	expect(one.handle.close).toHaveBeenCalled();
});

test("an npm root without glimpse leaves the browser as the fallback", async () => {
	const root = withConfig({});
	h.execFileSync.mockReturnValue(join(root, "empty"));
	const mod = await freshImport<any>("index.ts");
	const fake = makePi();
	mod.default(fake.pi);
	const promise = fake.tools
		.get("web_search")
		.execute("c1", { query: "a", workflow: "summary-review" }, undefined, vi.fn(), makeCtx());
	const one = await waitForServer(captured.length + 1);
	await vi.waitFor(() => expect(fake.exec).toHaveBeenCalled());
	one.callbacks.onCancel("user");
	await promise;
});

test("a glimpse window that throws a non-Error value falls back to the browser", async () => {
	const root = withConfig({});
	const glimpseRoot = join(root, "global");
	mkdirSync(join(glimpseRoot, "glimpseui", "src"), { recursive: true });
	writeFileSync(
		join(glimpseRoot, "glimpseui", "src", "glimpse.mjs"),
		"export function open() { throw 'string window failure'; }",
	);
	h.execFileSync.mockReturnValue(glimpseRoot);
	vi.spyOn(console, "error").mockImplementation(() => {});
	const mod = await freshImport<any>("index.ts");
	const fake = makePi();
	mod.default(fake.pi);
	const promise = fake.tools
		.get("web_search")
		.execute("c1", { query: "a", workflow: "summary-review" }, undefined, vi.fn(), makeCtx());
	const one = await waitForServer(captured.length + 1);
	await vi.waitFor(() => expect(fake.exec).toHaveBeenCalled());
	one.callbacks.onCancel("user");
	await promise;
});

test("a launch that fails after the curate already ended leaves nothing to close", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const { fake, webSearch } = await setup();
	let failLaunch: (reason: unknown) => void = () => {};
	fake.exec.mockImplementation(() => new Promise((_resolve, reject) => (failLaunch = reject)));
	const promise = webSearch.execute("c1", { query: "a", workflow: "summary-review" }, undefined, vi.fn(), makeCtx());
	const one = await waitForServer(captured.length + 1);
	await vi.waitFor(() => expect(fake.exec).toHaveBeenCalled());
	await new Promise((resolve) => setTimeout(resolve, 20));
	one.callbacks.onCancel("user");
	failLaunch(new Error("too late"));
	assert.equal((await promise).details.cancelled, true);
});

test("a configured summary model that resolves through a different identity is not duplicated", async () => {
	const available = { provider: "anthropic", id: "claude-haiku-4-5" };
	const registry = {
		getAvailable: () => [available],
		find: (provider: string, id: string) => (provider === "z" && id === "current" ? available : undefined),
	};
	const { promise, server } = await curated(
		{ summaryModel: "z/current" },
		makeCtx({ modelRegistry: registry, model: { provider: "z", id: "current" } }),
	);
	assert.equal(server.opts.defaultSummaryModel, "z/current");
	assert.equal(server.opts.summaryModels.filter((m: any) => m.value === "z/current").length, 1);
	server.callbacks.onCancel("user");
	await promise;
});

test("a provider change that cannot be persisted logs a non-Error failure", async () => {
	const { promise, server, dir } = await curated({}, makeCtx());
	assert.ok(dir);
	const core = await import("../src/web-tool-core.ts");
	vi.spyOn(core, "parseConfigRoot").mockImplementationOnce(() => {
		throw "string persist failure";
	});
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	server.callbacks.onProviderChange("brave");
	expect(error).toHaveBeenCalledWith("Failed to persist default provider: string persist failure");
	server.callbacks.onCancel("user");
	await promise;
});
