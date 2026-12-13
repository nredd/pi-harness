import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { afterEach, expect, test, vi } from "vitest";
import type { CuratorServerCallbacks, CuratorServerHandle, CuratorServerOptions } from "../src/curator-server.ts";
import { startCuratorServer } from "../src/curator-server.ts";
import { withConfig } from "./fixtures/harness.ts";

const TOKEN = "session-token";
const PROVIDERS = [
	"all",
	"openai",
	"brave",
	"parallel",
	"parallel-mcp",
	"tinyfish",
	"search1api",
	"searchinfinity",
	"querit",
	"tavily",
	"firecrawl",
	"jina",
	"serpdive",
	"kagi",
	"bocha",
	"ollama",
	"searxng",
	"degoog",
	"duckduckgo",
	"perplexity",
	"exa",
	"gemini",
	"kimi",
	"anysearch",
	"xcrawl",
	"xai",
	"mistral",
	"brightdata",
	"serpbase",
	"serper",
	"serply",
	"you",
	"baizhi",
	"zai",
	"valyu",
	"keenable",
	"ceramic",
	"linkup",
	"deepseek",
];

const handles: CuratorServerHandle[] = [];

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const handle of handles.splice(0)) handle.close();
});

function callbacks(overrides: Partial<CuratorServerCallbacks> = {}): CuratorServerCallbacks {
	return {
		onSubmit: vi.fn(),
		onCancel: vi.fn(),
		onProviderChange: vi.fn(),
		onAddSearch: vi.fn(async () => [{ answer: "a", results: [], provider: "exa" }]),
		onAddSearchResults: vi.fn(),
		onSummarize: vi.fn(async () => ({
			summary: "sum",
			meta: { model: null, durationMs: 0, tokenEstimate: 0, fallbackUsed: true },
		})),
		onRewriteQuery: vi.fn(async (query: string) => `${query}!`),
		...overrides,
	};
}

async function start(
	cb: CuratorServerCallbacks = callbacks(),
	options: Partial<CuratorServerOptions> = {},
): Promise<CuratorServerHandle> {
	const available = Object.fromEntries(PROVIDERS.map((name) => [name, true])) as never;
	const handle = await startCuratorServer(
		{
			queries: ["first"],
			sessionToken: TOKEN,
			timeout: 20,
			availableProviders: available,
			defaultProvider: "exa",
			searchProvider: "exa",
			summaryModels: [],
			defaultSummaryModel: null,
			...options,
		},
		cb,
	);
	handles.push(handle);
	return handle;
}

const post = (handle: CuratorServerHandle, path: string, body: unknown, raw = false) =>
	fetch(new URL(path, handle.url), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: raw ? (body as string) : JSON.stringify(body),
	});
const authed = (handle: CuratorServerHandle, path: string, body: Record<string, unknown> = {}) =>
	post(handle, path, { token: TOKEN, ...body });
const get = (handle: CuratorServerHandle, path: string, token: string | null = TOKEN) => {
	const url = new URL(path, handle.url);
	if (token) url.searchParams.set("session", token);
	else url.searchParams.delete("session");
	return fetch(url);
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Send raw bytes and resolve with whatever the server answers before it closes the socket. */
function raw(handle: CuratorServerHandle, payload: string): Promise<string> {
	const { port, hostname } = new URL(handle.url);
	return new Promise((resolve, reject) => {
		const socket = net.connect(Number(port), hostname);
		let data = "";
		socket.on("data", (chunk) => {
			data += chunk;
		});
		socket.on("close", () => resolve(data));
		socket.on("error", reject);
		socket.write(payload);
	});
}

test("static routes enforce the session token and unknown routes 404", async () => {
	const handle = await start();
	assert.equal((await get(handle, "/")).status, 200);
	assert.equal((await get(handle, "/", "wrong")).status, 403);
	assert.equal((await get(handle, "/", null)).status, 403);
	assert.equal((await get(handle, "/state")).status, 200);
	assert.equal((await get(handle, "/state", "wrong")).status, 403);
	assert.equal((await get(handle, "/events", "wrong")).status, 403);
	assert.equal((await get(handle, "/nowhere")).status, 404);
	assert.match(
		await raw(handle, "GET //[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"),
		/500 Internal Server Error/,
	);
	assert.match(await raw(handle, "GET /nowhere HTTP/1.0\r\n\r\n"), /404 Not Found/);
});

test("request bodies are validated before any route logic runs", async () => {
	const handle = await start();
	for (const path of ["/heartbeat", "/provider", "/search", "/summarize", "/rewrite", "/submit", "/cancel"]) {
		assert.equal((await post(handle, path, "{ nope", true)).status, 400, path);
		assert.equal((await post(handle, path, "5", true)).status, 400, path);
		assert.equal((await post(handle, path, { token: "wrong" })).status, 403, path);
	}
	let status: number | string = 0;
	try {
		status = (await post(handle, "/provider", "x".repeat(70 * 1024), true)).status;
	} catch {
		status = "reset";
	}
	assert.ok(status === 413 || status === "reset", String(status));
});

test("a client that aborts mid-body does not wedge the server", async () => {
	const handle = await start();
	const { port, hostname } = new URL(handle.url);
	await new Promise<void>((resolve) => {
		const socket = net.connect(Number(port), hostname, () => {
			socket.write("POST /provider HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n{");
			setTimeout(() => {
				socket.destroy();
				resolve();
			}, 20);
		});
		socket.on("error", () => {});
	});
	assert.equal((await get(handle, "/state")).status, 200);
});

test("provider changes accept every advertised provider and reject the rest", async () => {
	const cb = callbacks();
	const handle = await start(cb);
	for (const provider of PROVIDERS)
		assert.equal((await authed(handle, "/provider", { provider })).status, 200, provider);
	await tick();
	expect(cb.onProviderChange).toHaveBeenCalledTimes(PROVIDERS.length);
	assert.equal((await authed(handle, "/provider", { provider: "nope" })).status, 400);
	assert.equal((await authed(handle, "/provider", { provider: "" })).status, 400);
	assert.equal((await authed(handle, "/provider", {})).status, 400);
	const none = await start(callbacks(), { availableProviders: { all: false } as never });
	assert.equal((await authed(none, "/provider", { provider: "all" })).status, 400);
});

test("added searches validate input and report provider failures as entries", async () => {
	const onAddSearch = vi.fn<CuratorServerCallbacks["onAddSearch"]>();
	const cb = callbacks({ onAddSearch });
	const handle = await start(cb);
	onAddSearch.mockResolvedValueOnce([
		{ answer: "one", results: [], provider: "exa" },
		{ answer: "two", results: [], provider: "brave" },
	]);
	const multi = await (await authed(handle, "/search", { query: " q ", provider: "exa" })).json();
	assert.equal(multi.entries.length, 2);
	assert.deepEqual(
		multi.entries.map((entry: { queryIndex: number }) => entry.queryIndex),
		[1, 2],
	);
	onAddSearch.mockResolvedValueOnce([]);
	const empty = await (await authed(handle, "/search", { query: "q", provider: "brave" })).json();
	assert.equal(empty.error, "Search returned no provider results");
	assert.equal(empty.provider, "brave");
	onAddSearch.mockRejectedValueOnce("string failure");
	const plain = await (await authed(handle, "/search", { query: "q" })).json();
	assert.equal(plain.error, "Search failed");
	assert.equal(plain.provider, "exa");
	onAddSearch.mockRejectedValueOnce(new Error("boom"));
	assert.equal(
		(await (await authed(handle, "/search", { query: "q", provider: "" })).json()).error,
		"Invalid provider",
	);
	assert.equal((await authed(handle, "/search", { query: "q", provider: 5 })).status, 400);
	assert.equal((await authed(handle, "/search", { query: "q", provider: "nope" })).status, 400);
	assert.equal((await authed(handle, "/search", { query: "   " })).status, 400);
	assert.equal((await authed(handle, "/search", {})).status, 400);
	const failed = await (await authed(handle, "/search", { query: "q" })).json();
	assert.equal(failed.error, "boom");
});

test("summaries validate selection, model and feedback and handle supersession", async () => {
	const onSummarize = vi.fn<CuratorServerCallbacks["onSummarize"]>(async () => ({
		summary: "sum",
		meta: { model: null, durationMs: 0, tokenEstimate: 0, fallbackUsed: true },
	}));
	const handle = await start(callbacks({ onSummarize }));
	for (const selected of [undefined, [], ["x"], [-1], [1.5], [9]])
		assert.equal((await authed(handle, "/summarize", { selected })).status, 400, JSON.stringify(selected));
	assert.equal((await authed(handle, "/summarize", { selected: [0], model: 5 })).status, 400);
	assert.equal((await authed(handle, "/summarize", { selected: [0, 0], model: "  ", feedback: "  " })).status, 200);
	expect(onSummarize).toHaveBeenLastCalledWith([0], expect.anything(), undefined, undefined);
	assert.equal((await authed(handle, "/summarize", { selected: [0], model: " m ", feedback: " f " })).status, 200);
	expect(onSummarize).toHaveBeenLastCalledWith([0], expect.anything(), "m", "f");
	assert.equal((await authed(handle, "/summarize", { selected: [0], feedback: 3 })).status, 200);

	// A second request supersedes the first, which resolves late.
	let release: (() => void) | undefined;
	onSummarize.mockImplementationOnce(
		(_indices, _signal) =>
			new Promise((resolve) => {
				release = () =>
					resolve({ summary: "late", meta: { model: null, durationMs: 0, tokenEstimate: 0, fallbackUsed: true } });
			}),
	);
	const first = authed(handle, "/summarize", { selected: [0] });
	await vi.waitFor(() => assert.ok(release));
	assert.equal((await authed(handle, "/summarize", { selected: [0] })).status, 200);
	release?.();
	assert.equal((await first).status, 409);

	// Failures: Error and non-Error rejections, and an abort by a newer request.
	onSummarize.mockRejectedValueOnce(new Error("model down"));
	const failed = await authed(handle, "/summarize", { selected: [0] });
	assert.deepEqual([failed.status, (await failed.json()).error], [500, "model down"]);
	onSummarize.mockRejectedValueOnce("bad");
	const plain = await authed(handle, "/summarize", { selected: [0] });
	assert.deepEqual([plain.status, (await plain.json()).error], [500, "Summary generation failed"]);
	let abortSignal: AbortSignal | undefined;
	let fail: ((reason: unknown) => void) | undefined;
	onSummarize.mockImplementationOnce(
		(_indices, signal) =>
			new Promise((_resolve, reject) => {
				abortSignal = signal;
				fail = reject;
			}),
	);
	const aborted = authed(handle, "/summarize", { selected: [0] });
	await vi.waitFor(() => assert.ok(fail));
	assert.equal((await authed(handle, "/summarize", { selected: [0] })).status, 200);
	assert.equal(abortSignal?.aborted, true);
	fail?.(new Error("cancelled"));
	assert.equal((await aborted).status, 409);
});

test("a summary finishing after the session closed is reported as superseded", async () => {
	let release: (() => void) | undefined;
	const onSummarize = vi.fn<CuratorServerCallbacks["onSummarize"]>(
		() =>
			new Promise((resolve) => {
				release = () =>
					resolve({ summary: "late", meta: { model: null, durationMs: 0, tokenEstimate: 0, fallbackUsed: true } });
			}),
	);
	const handle = await start(callbacks({ onSummarize }));
	const pending = authed(handle, "/summarize", { selected: [0] });
	await vi.waitFor(() => assert.ok(release));
	assert.equal((await authed(handle, "/cancel")).status, 200);
	release?.();
	assert.equal((await pending).status, 409);
	for (const path of ["/summarize", "/search", "/rewrite"])
		assert.equal((await authed(handle, path, { selected: [0], query: "q" })).status, 409, path);
	assert.equal((await authed(handle, "/submit", { selected: [] })).status, 409);
	assert.equal((await get(handle, "/events")).status, 409);
});

test("query rewrites validate input and map failures to statuses", async () => {
	const onRewriteQuery = vi.fn<CuratorServerCallbacks["onRewriteQuery"]>(async (query) => `${query}!`);
	const handle = await start(callbacks({ onRewriteQuery }));
	assert.equal((await authed(handle, "/rewrite", { query: "   " })).status, 400);
	assert.equal((await authed(handle, "/rewrite", {})).status, 400);
	const ok = await authed(handle, "/rewrite", { query: " q " });
	assert.deepEqual(await ok.json(), { ok: true, query: "q!" });
	onRewriteQuery.mockRejectedValueOnce(new Error("llm down"));
	const failed = await authed(handle, "/rewrite", { query: "q" });
	assert.deepEqual([failed.status, (await failed.json()).error], [500, "llm down"]);
	onRewriteQuery.mockRejectedValueOnce("bad");
	assert.equal((await (await authed(handle, "/rewrite", { query: "q" })).json()).error, "Rewrite failed");
	// By the time the handler registers its `close` listener the request body is consumed and the
	// event has already fired, so simulate the disconnect the listener is meant to observe.
	const original = http.IncomingMessage.prototype.on;
	vi.spyOn(http.IncomingMessage.prototype, "on").mockImplementation(function (this: unknown, event, listener) {
		if (event === "close" && String(listener).includes("abort")) setImmediate(() => (listener as () => void)());
		return original.call(this as http.IncomingMessage, event, listener as never);
	});
	onRewriteQuery.mockImplementationOnce(
		(_query, signal) =>
			new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(new Error("aborted")));
			}),
	);
	const aborted = await authed(handle, "/rewrite", { query: "slow" });
	assert.deepEqual([aborted.status, (await aborted.json()).error], [409, "aborted"]);
});

const META = { model: "m", durationMs: 1, tokenEstimate: 2, fallbackUsed: false };

test("submit validates selection, summary and summary metadata", async () => {
	const cb = callbacks();
	const handle = await start(cb);
	assert.equal((await authed(handle, "/submit", { selected: "x" })).status, 400);
	assert.equal((await authed(handle, "/submit", { selected: [5] })).status, 400);
	assert.equal((await authed(handle, "/submit", { selected: [], summary: 3 })).status, 400);
	const badMeta: unknown[] = [
		null,
		"x",
		{ ...META, model: 5 },
		{ ...META, durationMs: -1 },
		{ ...META, durationMs: "1" },
		{ ...META, tokenEstimate: -1 },
		{ ...META, tokenEstimate: Number.NaN },
		{ ...META, fallbackUsed: "no" },
		{ ...META, fallbackReason: 3 },
		{ ...META, phase: "other" },
		{ ...META, phase: "summary-model", fallbackUsed: true },
		{ ...META, phase: "deterministic-fallback", fallbackUsed: false },
		{ ...META, edited: "yes" },
	];
	for (const summaryMeta of badMeta)
		assert.equal(
			(await authed(handle, "/submit", { selected: [], summaryMeta })).status,
			400,
			JSON.stringify(summaryMeta),
		);
	const response = await authed(handle, "/submit", {
		selected: [0, 0],
		summary: "  text  ",
		summaryMeta: {
			...META,
			model: null,
			fallbackUsed: true,
			fallbackReason: "r",
			phase: "deterministic-fallback",
			edited: true,
		},
		rawResults: true,
		autoApproveRemainingSearches: true,
	});
	assert.equal(response.status, 200);
	await tick();
	expect(cb.onSubmit).toHaveBeenCalledWith({
		selectedQueryIndices: [0],
		summary: "text",
		summaryMeta: {
			model: null,
			durationMs: 1,
			tokenEstimate: 2,
			fallbackUsed: true,
			fallbackReason: "r",
			phase: "deterministic-fallback",
			edited: true,
		},
		rawResults: true,
		autoApproveRemainingSearches: true,
	});
});

test("summary metadata without optional fields is accepted as is", async () => {
	const cb = callbacks();
	const handle = await start(cb);
	assert.equal((await authed(handle, "/submit", { selected: [], summaryMeta: META })).status, 200);
	await tick();
	expect(cb.onSubmit).toHaveBeenCalledWith({ selectedQueryIndices: [], summaryMeta: META, rawResults: false });
});

test("submit without a summary reports plain selections", async () => {
	const cb = callbacks();
	const handle = await start(cb);
	const response = await authed(handle, "/submit", {
		selected: [],
		summary: "   ",
		summaryMeta: { ...META, phase: "summary-model" },
	});
	assert.equal(response.status, 200);
	await tick();
	expect(cb.onSubmit).toHaveBeenCalledWith({
		selectedQueryIndices: [],
		summaryMeta: { ...META, phase: "summary-model" },
		rawResults: false,
	});
});

test("cancel reports its reason once", async () => {
	const cb = callbacks();
	const handle = await start(cb);
	assert.equal((await authed(handle, "/cancel", { reason: "timeout" })).status, 200);
	assert.equal((await authed(handle, "/cancel", { reason: "other" })).status, 200);
	await tick();
	expect(cb.onCancel).toHaveBeenCalledTimes(1);
	expect(cb.onCancel).toHaveBeenCalledWith("timeout");
	const user = callbacks();
	const second = await start(user);
	await authed(second, "/cancel");
	await tick();
	expect(user.onCancel).toHaveBeenCalledWith("user");
});

test("heartbeats can time a session out from client-reported idleness", async () => {
	const cb = callbacks();
	const handle = await start(cb, { timeout: 1 });
	assert.equal((await authed(handle, "/heartbeat", { timeoutSec: 0, idleMs: -1 })).status, 200);
	assert.equal((await authed(handle, "/heartbeat", { timeoutSec: "x", idleMs: "x", extra: true })).status, 200);
	handle.searchesDone();
	assert.equal((await authed(handle, "/heartbeat", { timeoutSec: 5000, idleMs: 10 })).status, 200);
	assert.equal((await authed(handle, "/heartbeat", { timeoutSec: 2.7, idleMs: 2999.9 })).status, 200);
	await tick();
	expect(cb.onCancel).toHaveBeenCalledWith("timeout");
	assert.equal((await authed(handle, "/heartbeat", { idleMs: 99999 })).status, 200);
	await tick();
	expect(cb.onCancel).toHaveBeenCalledTimes(1);
});

test("the event stream replays, replaces earlier streams and survives write failures", async () => {
	const handle = await start();
	handle.pushResult(0, { answer: "a", results: [], provider: "exa" });
	handle.pushError(5, "bad", "brave", { slotIndex: 1 });
	handle.pushError(6, "worse");
	handle.pushResult(7, { answer: "b", results: [], provider: "exa", query: "own" });
	const first = await get(handle, "/events");
	assert.equal(first.status, 200);
	const second = await get(handle, "/events");
	assert.equal(second.status, 200);
	const reader = (second.body as ReadableStream<Uint8Array>).getReader();
	const { value } = await reader.read();
	assert.match(new TextDecoder().decode(value), /event: result/);
	await first.body?.cancel().catch(() => {});
	handle.searchesDone();
	await reader.cancel();
	await vi.waitFor(async () => {
		handle.pushResult(1, { answer: "c", results: [], provider: "exa" });
		assert.equal((await (await get(handle, "/state")).json()).done, true);
	});

	const spy = vi.spyOn(http.ServerResponse.prototype, "write").mockImplementation(() => {
		throw new Error("write failed");
	});
	const third = await get(handle, "/events");
	assert.equal(third.status, 200);
	handle.pushResult(2, { answer: "d", results: [], provider: "exa" });
	spy.mockRestore();
	await third.body?.cancel().catch(() => {});
});

test("keepalives are written while a stream is open and tolerate failures", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
	const handle = await start();
	const stream = await get(handle, "/events");
	const reader = (stream.body as ReadableStream<Uint8Array>).getReader();
	await vi.advanceTimersByTimeAsync(15_000);
	assert.match(new TextDecoder().decode((await reader.read()).value), /:keepalive/);
	const spy = vi.spyOn(http.ServerResponse.prototype, "write").mockImplementation(() => {
		throw new Error("write failed");
	});
	await vi.advanceTimersByTimeAsync(15_000);
	spy.mockRestore();
	await reader.cancel();
	await vi.advanceTimersByTimeAsync(15_000);
	handle.pushResult(0, { answer: "x", results: [], provider: "exa" });
	const again = await get(handle, "/events");
	await again.body?.cancel();
	handle.close();
});

test("start-up failures are reported", async () => {
	const load = async () => {
		vi.resetModules();
		return (await import("../src/curator-server.ts")).startCuratorServer;
	};
	const options = {
		queries: [],
		sessionToken: TOKEN,
		timeout: 20,
		availableProviders: {} as never,
		defaultProvider: "exa",
		searchProvider: "exa",
		summaryModels: [],
		defaultSummaryModel: null,
	};
	withConfig({ curatorRemote: { bind: "no-such-host.invalid", host: "example.invalid" } });
	await expect((await load())(options, callbacks())).rejects.toThrow(/Curator server failed to start/);
	withConfig();
	vi.spyOn(http.Server.prototype, "address").mockReturnValueOnce(null);
	await expect((await load())(options, callbacks())).rejects.toThrow(/invalid address/);
});

test("the watchdog cancels sessions that never connect, go idle or stop heartbeating", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
	// No browser, still searching: nothing happens.
	const searching = callbacks();
	const quiet = await start(searching, { timeout: 1 });
	await vi.advanceTimersByTimeAsync(10_000);
	quiet.close();
	await tick();
	expect(searching.onCancel).toHaveBeenCalledWith("stale");

	// No browser and results shown: wait out the no-browser window, then time out.
	const noBrowser = callbacks();
	const waiting = await start(noBrowser, { timeout: 1 });
	waiting.searchesDone();
	await vi.advanceTimersByTimeAsync(3_000);
	await tick();
	expect(noBrowser.onCancel).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(4_000);
	await tick();
	expect(noBrowser.onCancel).toHaveBeenCalledWith("timeout");

	// Connected browser reporting idleness past the timeout.
	const idle = callbacks();
	const idleHandle = await start(idle, { timeout: 1 });
	await get(idleHandle, "/");
	idleHandle.searchesDone();
	await authed(idleHandle, "/heartbeat", { idleMs: 500 });
	await vi.advanceTimersByTimeAsync(2_000);
	assert.equal(idleHandle.getConnectionState().browserConnected, true);
	await authed(idleHandle, "/heartbeat", { idleMs: 5_000 });
	await tick();
	expect(idle.onCancel).toHaveBeenCalledWith("timeout");

	// Connected browser that stops heartbeating: stale while searching, timeout once results show.
	for (const [done, reason] of [
		[false, "stale"],
		[true, "timeout"],
	] as const) {
		const stale = callbacks();
		const handle = await start(stale, { timeout: 600 });
		await get(handle, "/");
		if (done) handle.searchesDone();
		await vi.advanceTimersByTimeAsync(20_000);
		expect(stale.onCancel).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(12_000);
		await tick();
		expect(stale.onCancel).toHaveBeenCalledWith(reason);
		assert.ok(handle.getConnectionState().lastHeartbeatAgeMs >= 30_000);
	}

	// Client-idle timeout detected by the watchdog rather than the heartbeat handler.
	const watched = callbacks();
	const watchedHandle = await start(watched, { timeout: 1 });
	await get(watchedHandle, "/");
	await authed(watchedHandle, "/heartbeat", { idleMs: 5_000 });
	watchedHandle.searchesDone();
	await vi.advanceTimersByTimeAsync(1_000);
	await tick();
	expect(watched.onCancel).toHaveBeenCalledWith("timeout");
});

test("results pushed after completion are ignored", async () => {
	const handle = await start();
	handle.close();
	handle.pushResult(0, { answer: "x", results: [], provider: "exa" });
	handle.pushError(1, "x");
	handle.searchesDone();
	assert.equal(handle.getConnectionState().browserConnected, false);
});
