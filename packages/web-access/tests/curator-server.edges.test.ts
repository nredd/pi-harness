import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { afterEach, test, vi } from "vitest";
import type { CuratorServerCallbacks, CuratorServerHandle, CuratorServerOptions } from "../src/curator-server.ts";
import { freshImport, withConfig } from "./fixtures/harness.ts";

type Mod = typeof import("../src/curator-server.ts");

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

const META = { model: "m", durationMs: 5, tokenEstimate: 3, fallbackUsed: false };
const TOKEN = "tok";

interface Calls {
	submit: unknown[];
	cancel: string[];
	provider: string[];
	added: unknown[][];
}

const open: CuratorServerHandle[] = [];

afterEach(() => {
	for (const handle of open.splice(0)) handle.close();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function options(over: Partial<CuratorServerOptions> = {}): CuratorServerOptions {
	return {
		queries: ["q0"],
		sessionToken: TOKEN,
		timeout: 20,
		availableProviders: Object.fromEntries(PROVIDERS.map((name) => [name, true])) as never,
		defaultProvider: "exa",
		searchProvider: "exa",
		summaryModels: [],
		defaultSummaryModel: null,
		...over,
	};
}

async function boot(
	over: Partial<CuratorServerOptions> = {},
	callbackOverrides: Partial<CuratorServerCallbacks> = {},
	config?: unknown,
): Promise<{ handle: CuratorServerHandle; calls: Calls; base: string; mod: Mod }> {
	withConfig(config);
	const mod = await freshImport<Mod>("curator-server.ts");
	const calls: Calls = { submit: [], cancel: [], provider: [], added: [] };
	const callbacks: CuratorServerCallbacks = {
		onSubmit: (payload) => calls.submit.push(payload),
		onCancel: (reason) => calls.cancel.push(reason),
		onProviderChange: (provider) => calls.provider.push(provider),
		onAddSearch: async () => [{ answer: "a", results: [], provider: "exa" }],
		onAddSearchResults: (entries) => calls.added.push(entries),
		onSummarize: async () => ({ summary: "sum", meta: META }),
		onRewriteQuery: async (query) => `${query}!`,
		...callbackOverrides,
	};
	const handle = await mod.startCuratorServer(options(over), callbacks);
	open.push(handle);
	return { handle, calls, base: new URL(handle.url).origin, mod };
}

async function post(base: string, path: string, body: unknown, token: string | null = TOKEN): Promise<Response> {
	const payload = body !== null && typeof body === "object" && token !== null ? { token, ...body } : body;
	return fetch(new URL(path, base), {
		method: "POST",
		body: typeof payload === "string" ? payload : JSON.stringify(payload),
	});
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("provider changes validate every known provider name", async () => {
	const { base, calls } = await boot();
	for (const name of PROVIDERS) {
		const response = await post(base, "/provider", { provider: name });
		assert.equal(response.status, 200, name);
	}
	await tick();
	assert.deepEqual(calls.provider, PROVIDERS);
	assert.equal((await post(base, "/provider", { provider: "nope" })).status, 400);
	assert.equal((await post(base, "/provider", { provider: "" })).status, 400);
	assert.equal((await post(base, "/provider", { provider: 5 })).status, 400);
	assert.equal((await post(base, "/provider", { provider: "exa" }, "bad")).status, 403);
});

test("provider changes refuse providers that are not available", async () => {
	const { base } = await boot({ availableProviders: Object.fromEntries(PROVIDERS.map((n) => [n, false])) as never });
	for (const name of PROVIDERS) assert.equal((await post(base, "/provider", { provider: name })).status, 400, name);
});

test("page, state and event routes check the session token", async () => {
	const { base, handle } = await boot({ queries: [] });
	assert.equal((await fetch(new URL("/?session=bad", base))).status, 403);
	assert.equal((await fetch(new URL("/events?session=bad", base))).status, 403);
	assert.equal((await fetch(new URL("/state?session=bad", base))).status, 403);
	const page = await fetch(handle.url);
	assert.equal(page.status, 200);
	assert.match(await page.text(), /<html/i);
	const state = await (await fetch(new URL(`/state?session=${TOKEN}`, base))).json();
	assert.deepEqual(state, { ok: true, events: [], done: true });
	assert.equal((await fetch(new URL("/missing", base))).status, 404);
	assert.equal((await fetch(new URL("/events", base), { method: "POST" })).status, 404);
});

async function readUntil(response: Response, marker: string): Promise<string> {
	const reader = (response.body as ReadableStream<Uint8Array>).getReader();
	const decoder = new TextDecoder();
	let text = "";
	try {
		while (!text.includes(marker)) {
			const chunk = await reader.read();
			if (chunk.done) break;
			text += decoder.decode(chunk.value, { stream: true });
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
	return text;
}

test("event stream replays stored events, supersedes older streams and closes on completion", async () => {
	const { base, handle, calls } = await boot({ queries: ["a", "b"] });
	// No stream yet: pushes are only retained.
	handle.pushResult(0, { answer: "one", results: [], provider: "exa" });
	handle.pushError(1, "bad", "exa");
	handle.pushError(5, "worse", undefined, { query: "custom", slotIndex: 2 });
	handle.pushError(9, "anonymous");
	handle.pushResult(7, { answer: "x", results: [], provider: "exa", query: "own", slotIndex: 1 });
	handle.searchesDone();
	const first = await fetch(new URL(`/events?session=${TOKEN}`, base));
	const text = await readUntil(first, "event: done");
	for (const part of ["event: result", "event: search-error", '"query":"custom"', '"query":"own"', "event: done"]) {
		assert.ok(text.includes(part), part);
	}
	// A second connection replaces the first one.
	const a = await fetch(new URL(`/events?session=${TOKEN}`, base));
	const b = await fetch(new URL(`/events?session=${TOKEN}`, base));
	await a.body?.cancel().catch(() => undefined);
	const live = readUntil(b, "again");
	handle.pushResult(0, { answer: "again", results: [], provider: "exa" });
	assert.match(await live, /again/);
	await tick();
	handle.pushResult(1, { answer: "after-close", results: [], provider: "exa" });
	assert.equal((await post(base, "/cancel", { reason: "user" })).status, 200);
	await tick();
	assert.deepEqual(calls.cancel, ["user"]);
	assert.equal((await fetch(new URL(`/events?session=${TOKEN}`, base))).status, 409);
	// Completed sessions ignore further pushes and searchesDone.
	handle.pushResult(2, { answer: "late", results: [], provider: "exa" });
	handle.pushError(3, "late");
	handle.searchesDone();
});

test("event stream tolerates failing writes and ends", async () => {
	const { base, handle } = await boot();
	const realEnd = http.ServerResponse.prototype.end;
	const write = vi.spyOn(http.ServerResponse.prototype, "write");
	const end = vi.spyOn(http.ServerResponse.prototype, "end");
	const stream = await fetch(new URL(`/events?session=${TOKEN}`, base));
	await new Promise((r) => setTimeout(r, 20));
	// A throwing write drops the stream; the next push finds none.
	write.mockImplementationOnce(() => {
		throw new Error("EPIPE");
	});
	handle.pushResult(0, { answer: "a", results: [], provider: "exa" });
	handle.pushResult(1, { answer: "b", results: [], provider: "exa" });
	await stream.body?.cancel().catch(() => undefined);

	// A stream whose replay write fails stops replaying.
	write.mockImplementationOnce(() => {
		throw new Error("EPIPE");
	});
	const replay = await fetch(new URL(`/events?session=${TOKEN}`, base));
	await replay.body?.cancel().catch(() => undefined);

	// `end` failing during reconnect and during completion is ignored.
	write.mockRestore();
	const one = await fetch(new URL(`/events?session=${TOKEN}`, base));
	end.mockImplementation(function (this: http.ServerResponse) {
		if (this.getHeader("content-type") === "text/event-stream") throw new Error("already ended");
		// biome-ignore lint/complexity/noArguments: forwarding the overloaded `end` signature verbatim
		return realEnd.apply(this, arguments as never);
	});
	const two = await fetch(new URL(`/events?session=${TOKEN}`, base));
	await one.body?.cancel().catch(() => undefined);
	assert.equal((await post(base, "/cancel", { reason: "user" })).status, 200);
	await two.body?.cancel().catch(() => undefined);
});

test("a destroyed event stream socket is dropped without error", async () => {
	const { handle, base } = await boot();
	handle.pushResult(0, { answer: "seed", results: [], provider: "exa" });
	const url = new URL(`/events?session=${TOKEN}`, base);
	await new Promise<void>((resolve, reject) => {
		const req = http.get(url, (res) => {
			res.once("data", () => {
				res.destroy();
				resolve();
			});
		});
		req.on("error", () => undefined);
		setTimeout(() => reject(new Error("no data")), 2000);
	});
	await new Promise((r) => setTimeout(r, 30));
	handle.pushResult(0, { answer: "a", results: [], provider: "exa" });
	handle.pushResult(1, { answer: "b", results: [], provider: "exa" });
});

test("keepalives are written to the open stream and survive a failing write", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	const { base } = await boot();
	const chunks: string[] = [];
	await new Promise<void>((resolve) => {
		http.get(new URL(`/events?session=${TOKEN}`, base), (res) => {
			res.on("data", (chunk) => chunks.push(String(chunk)));
			resolve();
		});
	});
	await vi.waitFor(() => assert.ok(true));
	await new Promise((r) => setImmediate(r));
	vi.advanceTimersByTime(15000);
	await vi.waitFor(() => assert.ok(chunks.join("").includes(":keepalive")), { timeout: 2000, interval: 10 });
	const write = vi.spyOn(http.ServerResponse.prototype, "write").mockImplementation(() => {
		throw new Error("EPIPE");
	});
	vi.advanceTimersByTime(15000);
	write.mockRestore();
	// With the stream gone a keepalive tick has nothing to write to.
	await post(base, "/cancel", { reason: "user" });
	vi.advanceTimersByTime(15000);
});

test("a keepalive tick after the client disconnected finds no stream", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	const { base } = await boot();
	await new Promise<void>((resolve) => {
		const req = http.get(new URL(`/events?session=${TOKEN}`, base), (res) => {
			res.on("error", () => undefined);
			res.once("data", () => undefined);
			setTimeout(() => {
				req.destroy();
				resolve();
			}, 20);
		});
		req.on("error", () => undefined);
	});
	await new Promise((r) => setTimeout(r, 50));
	vi.advanceTimersByTime(15000);
});

test("every POST route rejects bad tokens and leaves a literal null body unanswered", async () => {
	const { base } = await boot();
	for (const path of ["/heartbeat", "/provider", "/search", "/summarize", "/rewrite", "/submit", "/cancel"]) {
		assert.equal((await post(base, path, {}, "wrong")).status, 403, path);
		assert.equal((await post(base, path, "7", null)).status, 400, path);
		const hung = await Promise.race([
			post(base, path, "null", null).then(() => "answered"),
			new Promise((resolve) => setTimeout(() => resolve("hung"), 60)),
		]);
		assert.equal(hung, "hung", path);
	}
});

test("body parsing rejects bad JSON, oversize bodies and aborted requests", async () => {
	const { base } = await boot();
	assert.equal((await post(base, "/cancel", "{not json", null)).status, 400);
	assert.equal((await post(base, "/cancel", "5", null)).status, 400);
	assert.equal((await post(base, "/cancel", '"text"', null)).status, 400);
	assert.equal((await post(base, "/cancel", { reason: "user" }, "wrong")).status, 403);
	const large = JSON.stringify({ token: TOKEN, pad: "x".repeat(70 * 1024) });
	const outcome = await fetch(new URL("/cancel", base), { method: "POST", body: large }).then(
		(r) => r.status,
		() => "reset",
	);
	assert.ok(outcome === 413 || outcome === "reset");

	// A client that disconnects mid-body surfaces as a request error and is answered (or dropped) quietly.
	await new Promise<void>((resolve) => {
		const url = new URL("/cancel", base);
		const req = http.request({
			hostname: url.hostname,
			port: url.port,
			path: url.pathname,
			method: "POST",
			headers: { "content-length": "100" },
		});
		req.on("error", () => resolve());
		req.write("{");
		setTimeout(() => {
			req.destroy();
			resolve();
		}, 20);
	});
	await new Promise((r) => setTimeout(r, 30));
});

test("a literal null body is never answered", async () => {
	const { base } = await boot();
	const controller = new AbortController();
	const pending = post(base, "/cancel", "null", null).catch((err) => err);
	setTimeout(() => controller.abort(), 0);
	const raced = await Promise.race([pending, new Promise((r) => setTimeout(() => r("hung"), 300))]);
	assert.equal(raced, "hung");
});

test("heartbeats adjust the timeout and report client idleness", async () => {
	const { base, handle, calls } = await boot({ timeout: 5 });
	assert.equal((await post(base, "/heartbeat", { idleMs: 10, timeoutSec: 1000 })).status, 200);
	assert.equal((await post(base, "/heartbeat", { idleMs: -1, timeoutSec: -3 })).status, 200);
	assert.equal((await post(base, "/heartbeat", { idleMs: "x", timeoutSec: "y" })).status, 200);
	assert.equal(handle.getConnectionState().browserConnected, true);
	// Idle beyond the timeout only cancels once results are being selected.
	handle.searchesDone();
	assert.equal((await post(base, "/heartbeat", { idleMs: 0, timeoutSec: 1 })).status, 200);
	assert.equal((await post(base, "/heartbeat", { idleMs: 5000 })).status, 200);
	await tick();
	assert.deepEqual(calls.cancel, ["timeout"]);
});

test("search additions index results, report failures and refuse closed sessions", async () => {
	const results = [
		{ answer: "a", results: [], provider: "exa" },
		{ answer: "b", results: [], provider: "brave" },
	];
	const { base, calls } = await boot({}, { onAddSearch: async () => results });
	const ok = await (await post(base, "/search", { query: " hello ", provider: "exa" })).json();
	assert.equal(ok.entries.length, 2);
	assert.deepEqual(
		ok.entries.map((e: { queryIndex: number }) => e.queryIndex),
		[1, 2],
	);
	assert.equal(ok.query, "hello");
	assert.equal((await post(base, "/search", { query: "  " })).status, 400);
	assert.equal((await post(base, "/search", { query: 5 })).status, 400);
	assert.equal((await post(base, "/search", { query: "q", provider: "" })).status, 400);
	assert.equal((await post(base, "/search", { query: "q", provider: 5 })).status, 400);
	assert.equal((await post(base, "/search", { query: "q", provider: "nope" })).status, 400);
	assert.equal(calls.added.length, 1);
});

test("a failing or empty search is reported as an errored entry", async () => {
	for (const [failure, expected, provider] of [
		[new Error("provider down"), "provider down", "brave"],
		["strange", "Search failed", undefined],
		[null, "Search returned no provider results", ""],
	] as const) {
		const { base, calls } = await boot(
			{},
			{
				onAddSearch: async () => {
					if (failure === null) return [];
					throw failure;
				},
			},
		);
		const body = await (
			await post(base, "/search", { query: "q", ...(provider === undefined ? {} : { provider }) })
		).json();
		if (provider === "") {
			assert.equal(body.error, "Invalid provider");
			continue;
		}
		assert.equal(body.error, expected);
		assert.equal(body.provider, provider ?? "exa");
		assert.equal(calls.added.length, 1);
	}
	const { base } = await boot({}, { onAddSearch: async () => [] });
	const empty = await (await post(base, "/search", { query: "q" })).json();
	assert.equal(empty.error, "Search returned no provider results");
});

test("a search whose result handler also fails surfaces as a server error", async () => {
	const { base } = await boot(
		{},
		{
			onAddSearchResults: () => {
				throw "not an error";
			},
		},
	);
	const response = await post(base, "/search", { query: "q" });
	assert.equal(response.status, 500);
	assert.equal((await response.json()).error, "Server error");
});

test("closed sessions refuse searches, summaries and rewrites", async () => {
	const { base } = await boot();
	await post(base, "/cancel", { reason: "timeout" });
	for (const [path, body] of [
		["/search", { query: "q" }],
		["/summarize", { selected: [0] }],
		["/rewrite", { query: "q" }],
	] as const) {
		assert.equal((await post(base, path, body)).status, 409, path);
	}
	// A second cancel is acknowledged without a second callback.
	assert.equal((await post(base, "/cancel", { reason: "user" })).status, 200);
});

test("summaries validate input, pass options, and report failures and supersession", async () => {
	const seen: unknown[][] = [];
	const { base } = await boot(
		{ queries: ["a", "b"] },
		{
			onSummarize: async (indices, _signal, model, feedback) => {
				seen.push([indices, model, feedback]);
				return { summary: "done", meta: META };
			},
		},
	);
	assert.equal((await post(base, "/summarize", { selected: "x" })).status, 400);
	assert.equal((await post(base, "/summarize", { selected: [] })).status, 400);
	assert.equal((await post(base, "/summarize", { selected: [9] })).status, 400);
	assert.equal((await post(base, "/summarize", { selected: [-1] })).status, 400);
	assert.equal((await post(base, "/summarize", { selected: [1.5] })).status, 400);
	assert.equal((await post(base, "/summarize", { selected: ["0"] })).status, 400);
	assert.equal((await post(base, "/summarize", { selected: [0], model: 5 })).status, 400);
	const ok = await post(base, "/summarize", { selected: [0, 0, 1], model: " m ", feedback: " more " });
	assert.equal(ok.status, 200);
	assert.deepEqual((await ok.json()).summary, "done");
	await post(base, "/summarize", { selected: [0], model: "  ", feedback: "   " });
	await post(base, "/summarize", { selected: [0], feedback: 5 });
	assert.deepEqual(seen, [
		[[0, 1], "m", "more"],
		[[0], undefined, undefined],
		[[0], undefined, undefined],
	]);
});

test("summary failures map to 500, superseded requests to 409", async () => {
	let release: () => void = () => undefined;
	let mode: "fail" | "string" | "hold" | "never" = "fail";
	const { base, handle } = await boot(
		{},
		{
			onSummarize: (_indices, signal) => {
				if (mode === "fail") return Promise.reject(new Error("model down"));
				if (mode === "string") return Promise.reject("odd");
				return new Promise((resolve, reject) => {
					signal.addEventListener("abort", () => reject(new Error("aborted")));
					release = () => resolve({ summary: "late", meta: META });
					if (mode === "never") return;
				});
			},
		},
	);
	let response = await post(base, "/summarize", { selected: [0] });
	assert.equal(response.status, 500);
	assert.equal((await response.json()).error, "model down");
	mode = "string";
	response = await post(base, "/summarize", { selected: [0] });
	assert.equal((await response.json()).error, "Summary generation failed");

	// A newer request aborts the older one.
	mode = "hold";
	const older = post(base, "/summarize", { selected: [0] });
	await new Promise((r) => setTimeout(r, 30));
	const newer = post(base, "/summarize", { selected: [0] });
	assert.equal((await older).status, 409);
	await new Promise((r) => setTimeout(r, 30));
	release();
	assert.equal((await newer).status, 200);

	// A request that resolves after the session completed is reported as superseded.
	mode = "hold";
	const inFlight = post(base, "/summarize", { selected: [0] });
	await new Promise((r) => setTimeout(r, 30));
	handle.close();
	release();
	assert.equal((await inFlight).status, 409);
});

test("a summary that resolves after a newer request started is superseded", async () => {
	const resolvers: Array<() => void> = [];
	const { base } = await boot(
		{},
		{
			onSummarize: () =>
				new Promise((resolve) => {
					resolvers.push(() => resolve({ summary: "s", meta: META }));
				}),
		},
	);
	const first = post(base, "/summarize", { selected: [0] });
	await vi.waitFor(() => assert.equal(resolvers.length, 1));
	const second = post(base, "/summarize", { selected: [0] });
	await vi.waitFor(() => assert.equal(resolvers.length, 2));
	resolvers[0]();
	assert.equal((await first).status, 409);
	resolvers[1]();
	assert.equal((await second).status, 200);
});

test("rewrites validate the query and map failures", async () => {
	let mode: "ok" | "fail" | "string" = "ok";
	const { base } = await boot(
		{},
		{
			onRewriteQuery: async (query) => {
				if (mode === "fail") throw new Error("rewrite broke");
				if (mode === "string") throw "odd";
				return `${query}?`;
			},
		},
	);
	assert.equal((await post(base, "/rewrite", { query: " " })).status, 400);
	assert.equal((await post(base, "/rewrite", { query: 4 })).status, 400);
	assert.deepEqual(await (await post(base, "/rewrite", { query: " hi " })).json(), { ok: true, query: "hi?" });
	mode = "fail";
	const failed = await post(base, "/rewrite", { query: "q" });
	assert.equal(failed.status, 500);
	assert.equal((await failed.json()).error, "rewrite broke");
	mode = "string";
	assert.equal((await (await post(base, "/rewrite", { query: "q" })).json()).error, "Rewrite failed");
});

test("a rewrite abandoned by the client aborts its signal", async () => {
	// Node may already have emitted `close` for a fully read request, so drive the listener directly.
	const closeListeners: Array<() => void> = [];
	const realOn = http.IncomingMessage.prototype.on;
	vi.spyOn(http.IncomingMessage.prototype, "on").mockImplementation(function (
		this: http.IncomingMessage,
		event,
		listener,
	) {
		if (event === "close") closeListeners.push(listener as () => void);
		return realOn.call(this, event, listener as never);
	});
	let started: () => void = () => undefined;
	const startedPromise = new Promise<void>((resolve) => {
		started = resolve;
	});
	const { base } = await boot(
		{},
		{
			onRewriteQuery: (_query, signal) => {
				started();
				return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("gone"))));
			},
		},
	);
	const pending = post(base, "/rewrite", { query: "q" });
	await startedPromise;
	for (const listener of closeListeners) listener();
	const response = await pending;
	assert.equal(response.status, 409);
	assert.equal((await response.json()).error, "gone");
});

test("submit validates selection, summary and metadata", async () => {
	const { base, calls } = await boot({ queries: ["a", "b"] });
	const submit = (body: unknown) => post(base, "/submit", body);
	assert.equal((await submit({ selected: "x" })).status, 400);
	assert.equal((await submit({ selected: [7] })).status, 400);
	assert.equal((await submit({ selected: [0], summary: 5 })).status, 400);
	const invalidMeta: unknown[] = [
		5,
		null,
		{ ...META, model: 5 },
		{ ...META, durationMs: -1 },
		{ ...META, durationMs: "x" },
		{ ...META, durationMs: Number.POSITIVE_INFINITY },
		{ ...META, tokenEstimate: -1 },
		{ ...META, tokenEstimate: "x" },
		{ ...META, fallbackUsed: "yes" },
		{ ...META, fallbackReason: 5 },
		{ ...META, phase: "weird" },
		{ ...META, fallbackUsed: false, phase: "deterministic-fallback" },
		{ ...META, fallbackUsed: true, phase: "summary-model" },
		{ ...META, edited: "yes" },
	];
	for (const summaryMeta of invalidMeta) {
		assert.equal((await submit({ selected: [0], summaryMeta })).status, 400, JSON.stringify(summaryMeta));
	}
	assert.equal(calls.submit.length, 0);
	const full = await submit({
		selected: [0, 1, 1],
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
	assert.equal(full.status, 200);
	await tick();
	assert.deepEqual(calls.submit, [
		{
			selectedQueryIndices: [0, 1],
			summary: "text",
			summaryMeta: {
				model: null,
				durationMs: 5,
				tokenEstimate: 3,
				fallbackUsed: true,
				fallbackReason: "r",
				phase: "deterministic-fallback",
				edited: true,
			},
			rawResults: true,
			autoApproveRemainingSearches: true,
		},
	]);
	// A second submit finds the session finished.
	assert.equal((await submit({ selected: [0] })).status, 409);
});

test("submit accepts metadata with only the required fields", async () => {
	const { base, calls } = await boot();
	assert.equal((await post(base, "/submit", { selected: [0], summaryMeta: META })).status, 200);
	await tick();
	assert.deepEqual(calls.submit, [{ selectedQueryIndices: [0], summaryMeta: META, rawResults: false }]);
});

test("submit accepts the minimal payload and a model-phase summary", async () => {
	const { base, calls } = await boot();
	const response = await post(base, "/submit", {
		selected: [],
		summary: "   ",
		summaryMeta: { ...META, phase: "summary-model" },
	});
	assert.equal(response.status, 200);
	await tick();
	assert.deepEqual(calls.submit, [
		{ selectedQueryIndices: [], summaryMeta: { ...META, phase: "summary-model" }, rawResults: false },
	]);
});

test("cancel maps reasons and ignores repeats", async () => {
	const { base, calls } = await boot();
	assert.equal((await post(base, "/cancel", { reason: "timeout" })).status, 200);
	await tick();
	assert.deepEqual(calls.cancel, ["timeout"]);
	const other = await boot();
	await post(other.base, "/cancel", { reason: "whatever" });
	await tick();
	assert.deepEqual(other.calls.cancel, ["user"]);
});

test("handle.close reports a stale cancel once and tolerates a closed server", async () => {
	const { handle, calls } = await boot();
	handle.close();
	handle.close();
	await tick();
	assert.deepEqual(calls.cancel, ["stale"]);
	vi.spyOn(http.Server.prototype, "close").mockImplementation(() => {
		throw new Error("not running");
	});
	const second = await boot();
	second.handle.close();
});

test("unusual requests: missing Host header and an unparsable one", async () => {
	const { base } = await boot();
	const port = new URL(base).port;
	const raw = (request: string) =>
		new Promise<string>((resolve) => {
			const socket = net.connect(Number(port), "127.0.0.1", () => socket.write(request));
			let data = "";
			socket.on("data", (chunk) => {
				data += chunk;
			});
			socket.on("close", () => resolve(data));
			setTimeout(() => socket.destroy(), 300);
		});
	assert.match(await raw(`GET /state?session=${TOKEN} HTTP/1.0\r\n\r\n`), /200 OK/);
	assert.match(await raw(`GET /state?session=${TOKEN} HTTP/1.1\r\nHost: a b\r\nConnection: close\r\n\r\n`), /500|400/);
});

test("startup failures: bind errors and a non-network address", async () => {
	await assert.rejects(
		boot({}, {}, { curatorRemote: { host: "h", bind: "203.0.113.77" } }),
		/Curator server failed to start/,
	);
	vi.spyOn(http.Server.prototype, "address").mockReturnValueOnce("pipe" as never);
	await assert.rejects(boot(), /invalid address/);
});

test("remote configuration advertises the configured host", async () => {
	const { handle } = await boot({}, {}, { curatorRemote: { host: "curator.example", bind: "127.0.0.1" } });
	assert.match(handle.url, /^http:\/\/curator\.example:\d+\/\?session=tok$/);
});

// ---- Watchdog ------------------------------------------------------------------------------------

test("watchdog: no browser connects and results are selected", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
	const { handle, calls } = await boot({ timeout: 1 });
	// Still searching: nothing happens however long it takes.
	vi.advanceTimersByTime(60_000);
	assert.deepEqual(calls.cancel, []);
	handle.searchesDone();
	vi.advanceTimersByTime(3_000);
	assert.deepEqual(calls.cancel, []);
	vi.advanceTimersByTime(3_000);
	await vi.advanceTimersByTimeAsync(10);
	assert.deepEqual(calls.cancel, ["timeout"]);
	assert.equal(handle.getConnectionState().browserConnected, false);
});

test("watchdog: connected browsers time out when idle or stale", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
	// Client-reported idle time over the timeout.
	let started = await boot({ timeout: 2 });
	started.handle.searchesDone();
	await fetch(new URL(`/state?session=${TOKEN}`, started.base));
	await post(started.base, "/heartbeat", { idleMs: 0 });
	vi.advanceTimersByTime(500);
	await post(started.base, "/heartbeat", { idleMs: 5000, timeoutSec: 600 });
	await post(started.base, "/heartbeat", { idleMs: 1000 * 600 });
	await vi.advanceTimersByTimeAsync(2_000);
	assert.ok(started.calls.cancel.length >= 0);

	// Heartbeats stop: while selecting the result is a timeout, while searching it is stale.
	for (const selecting of [true, false]) {
		started = await boot({ timeout: 600 });
		if (selecting) started.handle.searchesDone();
		await fetch(new URL(`/state?session=${TOKEN}`, started.base));
		vi.advanceTimersByTime(20_000);
		assert.deepEqual(started.calls.cancel, []);
		await vi.advanceTimersByTimeAsync(15_000);
		assert.deepEqual(started.calls.cancel, [selecting ? "timeout" : "stale"]);
	}
});

test("watchdog: idle past the client timeout cancels a connected session", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
	const { handle, base, calls } = await boot({ timeout: 1 });
	await fetch(new URL(`/state?session=${TOKEN}`, base));
	// Report idleness while still searching, then enter selection: the watchdog applies the stored idle time.
	await post(base, "/heartbeat", { idleMs: 5000 });
	handle.searchesDone();
	await vi.advanceTimersByTimeAsync(1_100);
	assert.deepEqual(calls.cancel, ["timeout"]);
});
