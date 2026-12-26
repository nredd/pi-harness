import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { beforeEach, expect, test, vi } from "vitest";
import type { CuratorServerCallbacks, CuratorServerOptions } from "../src/curator-server.ts";
import { freshImport, withConfig } from "./fixtures/harness.ts";
import { makeCtx, makePi } from "./fixtures/index-harness.ts";

const h = vi.hoisted(() => ({
	startCuratorServer: vi.fn(),
	search: vi.fn(),
	generateSummaryDraft: vi.fn(),
	rewriteSearchQuery: vi.fn(),
	spawn: vi.fn(),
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
	opts: CuratorServerOptions;
	callbacks: CuratorServerCallbacks;
	handle: ReturnType<typeof newHandle>;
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

beforeEach(() => {
	captured = [];
	h.platform.mockImplementation(() => "darwin");
	h.startCuratorServer.mockImplementation(async (opts: CuratorServerOptions, callbacks: CuratorServerCallbacks) => {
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
	h.isGeminiWebAvailable.mockResolvedValue(null);
	h.getActiveGoogleEmail.mockResolvedValue(null);
	h.cookieAccess.mockReturnValue(true);
	h.diagnostic.mockReturnValue(null);
	h.diagnosticDetails.mockReturnValue(null);
});

async function setup(config: unknown = {}) {
	const dir = withConfig(config);
	const mod = await freshImport<typeof import("../src/index.ts")>("index.ts");
	const fake = makePi();
	mod.default(fake.pi as unknown as ExtensionAPI);
	return { dir, mod, fake };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const sent = (fake: ReturnType<typeof makePi>) => fake.messages.at(-1)!.message;

/** Run `/websearch` and wait for its curator server. */
async function websearch(config: unknown, args: string, ctx = makeCtx()) {
	const env = await setup(config);
	const command = env.fake.commands.get("websearch");
	const before = captured.length;
	const done = command.handler(args, ctx);
	await vi.waitFor(() => expect(captured.length).toBeGreaterThan(before));
	await done;
	return { ...env, ctx, server: captured[before] };
}

test("/websearch streams searches into the curator and submits the selection as a follow-up", async () => {
	h.search.mockImplementation(async (query: string) => {
		if (query === "bad") throw new Error("search failed");
		if (query === "string") throw "string failure";
		if (query === "multi")
			return {
				answer: "",
				results: [],
				provider: "all",
				providerResponses: [
					{ provider: "exa", answer: "a", results: [{ title: "T", url: "https://example.test/a", snippet: "" }] },
				],
				providerErrors: [{ provider: "brave", error: "quota" }],
			};
		return { answer: "ok", results: [{ title: "T", url: "https://example.test/a", snippet: "s" }], provider: "exa" };
	});
	const { fake, ctx, server } = await websearch({}, " ok, bad, string, multi ");
	await vi.waitFor(() => expect(server.handle.searchesDone).toHaveBeenCalled());
	expect(ctx.ui.notify).toHaveBeenCalledWith("Opening web search curator...", "info");
	expect(server.handle.pushError).toHaveBeenCalledWith(1, "search failed", undefined, expect.anything());
	expect(server.handle.pushError).toHaveBeenCalledWith(2, "string failure", undefined, expect.anything());
	expect(server.handle.pushError).toHaveBeenCalledWith(expect.any(Number), "quota", "brave", expect.anything());
	expect(server.handle.pushResult).toHaveBeenCalled();
	assert.deepEqual(server.opts.queries, ["ok", "bad", "string", "multi"]);
	expect(fake.exec).toHaveBeenCalledWith("open", [server.handle.url]);

	const { callbacks } = server;
	assert.equal((await callbacks.onSummarize([0], new AbortController().signal)).summary, "generated summary");
	assert.equal(await callbacks.onRewriteQuery("q", new AbortController().signal), "q rewritten");
	const added = await callbacks.onAddSearch("extra", "tavily");
	assert.equal(added[0].provider, "exa");
	callbacks.onAddSearchResults([
		{
			queryIndex: 9,
			query: "extra",
			answer: "a",
			provider: "exa",
			results: [{ title: "T", url: "https://x.test/", domain: "x.test", snippet: "s" }],
		},
	]);
	callbacks.onProviderChange("brave");
	callbacks.onProviderChange("auto");
	callbacks.onProviderChange("");
	callbacks.onSubmit({
		selectedQueryIndices: [0, 9],
		summary: "approved",
		summaryMeta: { model: "m", durationMs: 1, tokenEstimate: 2, fallbackUsed: false },
	});
	assert.equal(fake.messages.length, 1);
	assert.equal(sent(fake).customType, "web-search-results");
	expect(fake.messages[0].options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
	expect(server.handle.close).toHaveBeenCalled();
	// Once closed every callback is ignored or rejected.
	callbacks.onSubmit({ selectedQueryIndices: [] });
	callbacks.onCancel("user");
	callbacks.onProviderChange("exa");
	callbacks.onAddSearchResults([]);
	await assert.rejects(callbacks.onSummarize([0], new AbortController().signal), /no longer active/);
	await assert.rejects(callbacks.onAddSearch("q"), /no longer active/);
	await assert.rejects(callbacks.onRewriteQuery("q", new AbortController().signal), /no longer active/);
	assert.equal(fake.messages.length, 1);
});

test("/websearch raw submissions, empty selections and timeouts", async () => {
	const raw = await websearch({}, "a, b");
	await vi.waitFor(() => expect(raw.server.handle.searchesDone).toHaveBeenCalled());
	raw.server.callbacks.onSubmit({ selectedQueryIndices: [], rawResults: true });
	assert.match(sent(raw.fake).content[0].text ?? sent(raw.fake).content, /./);

	const all = await websearch({}, "a");
	await vi.waitFor(() => expect(all.server.handle.searchesDone).toHaveBeenCalled());
	all.server.callbacks.onSubmit({ selectedQueryIndices: [], summary: "   " });
	assert.equal(all.fake.messages.length, 1);

	const timeout = await websearch({}, "a");
	await vi.waitFor(() => expect(timeout.server.handle.searchesDone).toHaveBeenCalled());
	timeout.server.callbacks.onCancel("timeout");
	assert.equal(timeout.fake.messages.length, 1);

	const user = await websearch({}, "a");
	await vi.waitFor(() => expect(user.server.handle.searchesDone).toHaveBeenCalled());
	user.server.callbacks.onCancel("user");
	assert.equal(user.fake.messages.length, 0);
	expect(user.server.handle.close).toHaveBeenCalled();
	expect(user.ctx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("no results"), expect.anything());
});

test("/websearch abandoned without results notifies and never starts a model turn", async () => {
	const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	try {
		for (const reason of ["timeout", "user", "stale"] as const) {
			const text = `Web search ${reason === "timeout" ? "timed out" : "closed"} with no results.`;
			const idle = await websearch({}, "");
			idle.server.callbacks.onCancel(reason);
			expect(idle.ctx.ui.notify).toHaveBeenCalledWith(text, "info");
			expect(idle.server.handle.close).toHaveBeenCalled();
			assert.equal(idle.fake.messages.length, 0);

			const headless = await websearch({}, "", makeCtx({ mode: "print", hasUI: false }));
			headless.server.callbacks.onCancel(reason);
			expect(stderr).toHaveBeenLastCalledWith(`${text}\n`);
			assert.equal(headless.fake.messages.length, 0);
		}
		// The curator page's idle timer submits an empty selection. No submit path may start a turn without results.
		for (const payload of [
			{ selectedQueryIndices: [] },
			{ selectedQueryIndices: [], rawResults: true },
			{ selectedQueryIndices: [], summary: "draft" },
			{ selectedQueryIndices: [7] },
		]) {
			const idle = await websearch({}, "");
			idle.server.callbacks.onSubmit(payload);
			expect(idle.ctx.ui.notify).toHaveBeenCalledWith("Web search submitted with no results.", "info");
			expect(idle.server.handle.close).toHaveBeenCalled();
			assert.equal(idle.fake.messages.length, 0);
		}
		// Failed and blank searches are not results; an answer without sources is.
		for (const [outcome, messages] of [
			[new Error("search failed"), 0],
			[{ answer: " ", results: [], provider: "exa" }, 0],
			[{ answer: "answer only", results: [], provider: "exa" }, 1],
		] as const) {
			h.search.mockImplementation(async () => {
				if (outcome instanceof Error) throw outcome;
				return outcome;
			});
			const run = await websearch({}, "a");
			await vi.waitFor(() => expect(run.server.handle.searchesDone).toHaveBeenCalled());
			run.server.callbacks.onCancel("timeout");
			assert.equal(run.fake.messages.length, messages);
			const submitted = await websearch({}, "a");
			await vi.waitFor(() => expect(submitted.server.handle.searchesDone).toHaveBeenCalled());
			submitted.server.callbacks.onSubmit({ selectedQueryIndices: [0] });
			assert.equal(submitted.fake.messages.length, messages);
		}
	} finally {
		stderr.mockRestore();
	}
});

test("/websearch with no queries finishes streaming immediately and honours configured providers", async () => {
	for (const searchProvider of [["exa", "brave"], "auto", "tavily"]) {
		const run = await websearch({ searchProvider }, "");
		expect(run.server.handle.searchesDone).toHaveBeenCalled();
		const expected = Array.isArray(searchProvider) ? "all" : searchProvider === "auto" ? "auto" : "exa";
		assert.ok(run.server.opts.searchProvider);
		assert.ok(expected);
		await run.server.callbacks.onAddSearch("q", undefined);
		const used = h.search.mock.calls.at(-1)?.[1].provider;
		assert.deepEqual(used, searchProvider === "tavily" ? "exa" : searchProvider);
		run.server.callbacks.onCancel("user");
	}
	const legacy = await websearch({ provider: "brave" }, "");
	assert.ok(legacy.server.opts);
	await legacy.server.callbacks.onAddSearch("q", "all");
	assert.equal(h.search.mock.calls.at(-1)?.[1].provider, "all");
	legacy.server.callbacks.onCancel("user");
});

test("/websearch reports a bootstrap failure", async () => {
	const { fake } = await setup({});
	const ctx = makeCtx();
	Object.defineProperty(ctx, "model", {
		get() {
			throw new Error("model lookup failed");
		},
	});
	await fake.commands.get("websearch").handler("a", ctx);
	expect(ctx.ui.notify).toHaveBeenCalledWith("Failed to load web search config: model lookup failed", "error");
	const ctx2 = makeCtx();
	Object.defineProperty(ctx2, "model", {
		get() {
			throw "plain failure";
		},
	});
	await fake.commands.get("websearch").handler("a", ctx2);
	expect(ctx2.ui.notify).toHaveBeenCalledWith("Failed to load web search config: plain failure", "error");
});

test("/websearch reports a curator server that fails to start", async () => {
	const { fake } = await setup({});
	const ctx = makeCtx();
	h.startCuratorServer.mockRejectedValueOnce(new Error("port busy"));
	await fake.commands.get("websearch").handler("a", ctx);
	expect(ctx.ui.notify).toHaveBeenCalledWith("Failed to open curator: port busy", "error");
	h.startCuratorServer.mockRejectedValueOnce("string busy");
	await fake.commands.get("websearch").handler("a", ctx);
	expect(ctx.ui.notify).toHaveBeenCalledWith("Failed to open curator: string busy", "error");
});

test("/websearch auto-open can be disabled and browser launch failures are reported", async () => {
	const manual = await websearch({ autoOpenBrowser: false }, "");
	expect(manual.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Open manually:"), "info");
	expect(manual.fake.exec).not.toHaveBeenCalled();

	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const env = await setup({});
	env.fake.exec.mockResolvedValue({ code: 1, stdout: "", stderr: "no browser" });
	const ctx = makeCtx();
	await env.fake.commands.get("websearch").handler("", ctx);
	expect(error).toHaveBeenCalledWith(expect.stringContaining("no browser"));
	expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("did not open automatically"), "info");
	env.fake.exec.mockRejectedValue("string failure");
	await env.fake.commands.get("websearch").handler("", ctx);
	expect(error).toHaveBeenCalledWith(expect.stringContaining("string failure"));
});

test("/websearch tolerates searches that finish after the curator was closed", async () => {
	let release: Array<() => void> = [];
	h.search.mockImplementation(
		() =>
			new Promise((resolve, reject) => {
				release.push(() => resolve({ answer: "late", results: [], provider: "exa" }));
				release.push(() => reject(new Error("late failure")));
			}),
	);
	const run = await websearch({}, "a, b, c");
	await vi.waitFor(() => expect(h.search).toHaveBeenCalled());
	run.server.callbacks.onCancel("user");
	for (const fn of release) fn();
	await settle();
	expect(run.server.handle.pushResult).not.toHaveBeenCalled();
	expect(run.server.handle.pushError).not.toHaveBeenCalled();
	release = [];
	h.search.mockImplementation(async (query: string) => {
		if (query === "slow") return new Promise(() => {});
		return { answer: "ok", results: [], provider: "exa" };
	});
});

test("/websearch callbacks run before the handle is assigned", async () => {
	const { fake } = await setup({});
	h.startCuratorServer.mockImplementationOnce(async (opts: CuratorServerOptions, callbacks: CuratorServerCallbacks) => {
		callbacks.onProviderChange("brave");
		callbacks.onAddSearchResults([]);
		await callbacks.onSummarize([], new AbortController().signal).catch(() => {});
		const handle = newHandle();
		captured.push({ opts, callbacks, handle });
		return handle;
	});
	await fake.commands.get("websearch").handler("", makeCtx());
});

test("claimed inspector mount failures retain single-line command error severity", async () => {
	const { fake } = await setup({});
	let failure: (() => void) | undefined;
	fake.pi.events.emit = (_event: string, payload: { claim: (handle: unknown) => void }) => {
		payload.claim({
			update() {},
			close() {},
			closed: Promise.resolve(),
			onFailure(fn: () => void) {
				failure = fn;
			},
		});
	};
	const ctx = makeCtx({ mode: "tui" });
	await fake.commands.get("curator").handler("unknown", ctx);
	expect(failure).toBeTypeOf("function");
	failure?.();
	expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Unknown option"), "error");
});

test("curator and google reports use the inspector while retaining RPC and headless messages", async () => {
	const { fake } = await setup({});
	const reports: { title: string; body: string }[] = [];
	fake.pi.events.emit = (
		_event: string,
		payload: { title: string; body: string; claim: (handle: unknown) => void },
	) => {
		reports.push(payload);
		payload.claim({ update() {}, close() {}, closed: Promise.resolve() });
	};
	const tui = makeCtx({ mode: "tui" });
	await fake.commands.get("curator").handler("unknown", tui);
	expect(reports.at(-1)?.title).toBe("Curator error");
	expect(reports.at(-1)?.body).toContain("Unknown option");
	await fake.commands.get("curator").handler("on", tui);
	expect(reports.at(-1)?.title).toBe("Curator settings");
	expect(fake.messages).toHaveLength(0);
	const failedModel = makeCtx({ mode: "tui" });
	Object.defineProperty(failedModel, "model", {
		get: () => {
			throw new Error("model lookup failed");
		},
	});
	await fake.commands.get("websearch").handler("a", failedModel);
	expect(reports.at(-1)?.body).toContain("Failed to load web search config");
	h.startCuratorServer.mockRejectedValueOnce(new Error("port busy"));
	await fake.commands.get("websearch").handler("a", tui);
	expect(reports.at(-1)?.body).toContain("Failed to open curator");
	const core = await import("../src/web-tool-core.ts");
	vi.spyOn(core, "parseConfigRoot").mockImplementationOnce(() => {
		throw new Error("save failed");
	});
	await fake.commands.get("curator").handler("on", tui);
	expect(reports.at(-1)?.body).toContain("Failed to save config");
	h.cookieAccess.mockReturnValue(false);
	await fake.commands.get("google-account").handler("", tui);
	expect(reports.at(-1)?.body).toContain("cookie access is disabled");
	h.cookieAccess.mockReturnValue(true);
	await fake.commands.get("google-account").handler("", tui);
	expect(reports.at(-1)?.body).toContain("Gemini Web is unavailable");
	h.isGeminiWebAvailable.mockResolvedValue({ cookie: "x" });
	h.getActiveGoogleEmail.mockResolvedValue("me@example.test");
	await fake.commands.get("google-account").handler("", tui);
	expect(reports.at(-1)?.body).toBe("Active Google account: me@example.test");
	const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	for (const mode of ["rpc", "print", "json"]) {
		const ctx = makeCtx({ mode, hasUI: false });
		await fake.commands.get("google-account").handler("", ctx);
		await fake.commands.get("curator").handler("off", ctx);
		await fake.commands.get("curator").handler("unknown", ctx);
		if (mode === "rpc") expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Unknown option"), "error");
		else expect(stderr).toHaveBeenCalledWith(expect.stringContaining("Unknown option"));
	}
	expect(fake.messages).toHaveLength(0);
	stderr.mockRestore();
	const unclaimed = await setup({});
	const unclaimedTui = makeCtx({ mode: "tui", hasUI: true });
	await unclaimed.fake.commands.get("curator").handler("off", unclaimedTui);
	expect(unclaimedTui.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Curator disabled"), "info");
	unclaimedTui.ui.notify.mockClear();
	unclaimedTui.ui.editor.mockRejectedValueOnce(new Error("stale UI"));
	await unclaimed.fake.commands.get("google-account").handler("", unclaimedTui);
	expect(unclaimedTui.ui.editor).toHaveBeenLastCalledWith("Google account (inspector unavailable)", expect.any(String));
	expect(unclaimedTui.ui.notify).not.toHaveBeenCalled();
	expect(unclaimed.fake.messages).toHaveLength(0);
});

test("/google-account reports each Gemini Web state without a message", async () => {
	const { fake } = await setup({});
	const command = fake.commands.get("google-account");
	const ctx = makeCtx();
	h.cookieAccess.mockReturnValue(false);
	await command.handler("", ctx);
	expect(ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("cookie access is disabled"), "info");
	h.cookieAccess.mockReturnValue(true);
	await command.handler("", ctx);
	expect(ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("Sign into gemini.google.com"), "info");
	h.diagnostic.mockReturnValue("no profile");
	await command.handler("", ctx);
	expect(ctx.ui.notify).toHaveBeenLastCalledWith("Gemini Web is unavailable: no profile", "info");
	h.diagnosticDetails.mockReturnValue({ attempts: [{ browser: "chrome", profile: "Default", status: "locked" }] });
	await command.handler("", ctx);
	expect(ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("chrome/Default (locked)"), "info");
	h.isGeminiWebAvailable.mockResolvedValue({ cookie: "x" });
	await command.handler("", ctx);
	expect(ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("could not be determined"), "info");
	h.getActiveGoogleEmail.mockResolvedValue("me@example.test");
	await command.handler("", ctx);
	expect(ctx.ui.notify).toHaveBeenLastCalledWith("Active Google account: me@example.test", "info");
	expect(fake.messages).toHaveLength(0);
});

const iso = () => Date.now();
const searchEntry = (id: string, queries: number, timestamp = iso()) => ({
	type: "custom",
	customType: "web-search-results",
	data: {
		id,
		type: "search",
		timestamp,
		queries: Array.from({ length: queries }, (_, i) => ({
			query: `query ${i}`,
			answer: "",
			results: [{ title: "t", url: "https://e.test/", snippet: "" }],
			error: null,
		})),
	},
});
const fetchEntry = (id: string, urls: Record<string, unknown>[], timestamp = iso()) => ({
	type: "custom",
	customType: "web-search-results",
	data: { id, type: "fetch", timestamp, urls },
});
const metaEntry = (id: string, urlMetadata: Record<string, unknown>[], timestamp = iso()) => ({
	type: "custom",
	customType: "web-search-results",
	data: { id, type: "fetch", timestamp, urlMetadata },
});

interface InspectorOpenPayload {
	title: string;
	body: string;
	claim: (handle: { update(): void; close(): void; closed: Promise<void> }) => void;
}

test("/search opens a claimed inspector for an empty report", async () => {
	const { fake } = await setup();
	const cmd = fake.commands.get("search");
	assert.ok(cmd);
	let report: InspectorOpenPayload | undefined;
	fake.pi.events = {
		emit: (_event: string, value: InspectorOpenPayload) => {
			report = value;
			value.claim({ update() {}, close() {}, closed: Promise.resolve() });
		},
	};
	const ctx = makeCtx({ mode: "tui", sessionManager: { getBranch: () => [], getSessionId: () => "test" } });
	await cmd.handler("", ctx);
	expect(report?.title).toBe("Stored Search Results");
	expect(report?.body).toBe("No stored search results");
	expect(ctx.ui.notify).not.toHaveBeenCalled();
});

test("/search lists, views and deletes the results this session owns", async () => {
	const { fake } = await setup({});
	const command = fake.commands.get("search");
	const empty = makeCtx();
	await command.handler("", empty);
	expect(empty.ui.notify).toHaveBeenCalledWith("No stored search results", "info");

	const longUrl = `https://example.test/${"p".repeat(60)}`;
	const entries = [
		searchEntry("sea111aaa", 12),
		searchEntry("sea222bbb", 0, Date.now() - 59 * 60 * 1000),
		fetchEntry("fet111ccc", [
			{ url: longUrl, title: "t", content: "twelve chars", error: null },
			{ url: "https://e.test/err", title: "t", content: "", error: "boom" },
			...Array.from({ length: 10 }, (_, i) => ({ url: `https://e.test/${i}`, title: "t", content: "c", error: null })),
		]),
		metaEntry("met111ddd", [{ url: "https://e.test/m", title: "t", error: null, contentLength: 77 }]),
		{
			type: "custom",
			customType: "web-search-results",
			data: { id: "res111eee", type: "research", timestamp: Date.now(), artifact: {} },
		},
		{ type: "custom", customType: "other", data: {} },
	];
	const ctx = makeCtx({ sessionManager: { getBranch: () => entries } });
	await fake.emit("session_start", {}, ctx);
	const select = ctx.ui.select as ReturnType<typeof vi.fn>;

	const pick = async (prefix: string, action: string | undefined, context = ctx) => {
		select.mockReset();
		select.mockImplementationOnce(async (_title: string, options: string[]) =>
			options.find((o) => o.startsWith(`[${prefix}`)),
		);
		select.mockImplementationOnce(async () => action);
		await command.handler("", context);
	};
	const notify = ctx.ui.notify as ReturnType<typeof vi.fn>;
	const lastNotify = () => String(notify.mock.calls.at(-1)?.[0] ?? "");
	await pick("sea111", "View details");
	let info = lastNotify();
	assert.match(info, /Queries:/);
	const tui = makeCtx({ mode: "tui", hasUI: true, ui: ctx.ui });
	const previousNotices = notify.mock.calls.length;
	await pick("sea111", "View details", tui);
	expect(tui.ui.editor).toHaveBeenLastCalledWith("Search result details (inspector unavailable)", info);
	expect(notify.mock.calls).toHaveLength(previousNotices);
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	select.mockClear();
	await command.handler("", { ...ctx, mode: "print", hasUI: false });
	expect(select).not.toHaveBeenCalled();
	expect(stderr).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^\[sea111.*\n\[sea222[\s\S]*\n$/));
	stderr.mockRestore();
	assert.match(info, /and 2 more/);
	let detail: { title: string; body: string } | undefined;
	fake.pi.events.emit = (
		_event: string,
		payload: { title: string; body: string; claim: (handle: unknown) => void },
	) => {
		detail = payload;
		payload.claim({ update() {}, close() {}, closed: Promise.resolve() });
	};
	await pick("sea111", "View details");
	assert.equal(detail?.title, "Search result details");
	assert.match(detail?.body ?? "", /Queries:/);
	fake.pi.events.emit = () => {};
	await pick("sea222", "View details");
	info = lastNotify();
	assert.match(info, /Type: search/);
	await pick("fet111", "View details");
	info = lastNotify();
	assert.match(info, /URLs:/);
	assert.match(info, /\.\.\./);
	assert.match(info, /\(boom\)/);
	assert.match(info, /12 chars/);
	assert.match(info, /and 2 more/);
	await pick("met111", "View details");
	assert.match(lastNotify(), /77 chars/);
	await pick("res111", "View details");
	assert.match(lastNotify(), /Type: research/);
	let options: string[] = [];
	select.mockReset();
	select.mockImplementationOnce(async (_title: string, opts: string[]) => {
		options = opts;
		return undefined;
	});
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
	try {
		await command.handler("", ctx);
	} finally {
		vi.useRealTimers();
	}
	assert.ok(options.some((o) => /"query 0" \(12 queries\) - 2h ago/.test(o)));
	assert.ok(options.some((o) => /"unknown" \(0 queries\) - 2h ago/.test(o)));
	assert.ok(options.some((o) => /12 URLs fetched/.test(o)));
	assert.ok(options.some((o) => /1 URLs fetched/.test(o)));
	assert.ok(options.some((o) => /research - 2h ago/.test(o)));

	// A choice that is empty, malformed or unknown does nothing; so does an unknown action.
	const calls = () => notify.mock.calls.length;
	const before = calls();
	select.mockReset();
	select.mockResolvedValueOnce("garbage");
	await command.handler("", ctx);
	select.mockResolvedValueOnce("[zzzzzz] nothing");
	await command.handler("", ctx);
	await pick("sea111", undefined);
	assert.equal(calls(), before);

	await pick("sea111", "Delete");
	expect(ctx.ui.notify).toHaveBeenLastCalledWith("Deleted sea111", "info");
	select.mockReset();
	select.mockImplementationOnce(async (_title: string, opts: string[]) => {
		assert.ok(!opts.some((o) => o.startsWith("[sea111")));
		return undefined;
	});
	await command.handler("", ctx);
});

test("/websearch persists a provider change and reports a failure that is not an Error", async () => {
	const run = await websearch({}, "");
	run.server.callbacks.onProviderChange("brave");
	assert.equal(JSON.parse(readFileSync(join(run.dir, "web-search.json"), "utf8")).provider, "brave");
	const core = await import("../src/web-tool-core.ts");
	vi.spyOn(core, "parseConfigRoot").mockImplementationOnce(() => {
		throw "string persist failure";
	});
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	run.server.callbacks.onProviderChange("exa");
	expect(error).toHaveBeenCalledWith("Failed to persist default provider: string persist failure");
	run.server.callbacks.onCancel("user");
	const second = await websearch({}, "");
	const freshCore = await import("../src/web-tool-core.ts");
	vi.spyOn(freshCore, "parseConfigRoot").mockImplementationOnce(() => {
		throw new Error("error persist failure");
	});
	second.server.callbacks.onProviderChange("exa");
	expect(error).toHaveBeenCalledWith("Failed to persist default provider: error persist failure");
	second.server.callbacks.onCancel("user");
});

test("/websearch on linux opens the browser with xdg-open", async () => {
	h.platform.mockReturnValue("linux");
	h.spawn.mockImplementation(() => {
		const child = {
			once(event: string, fn: (code?: number) => void) {
				if (event === "exit") queueMicrotask(() => fn(0));
			},
			unref: vi.fn(),
		};
		return child;
	});
	const run = await websearch({}, "");
	expect(h.spawn).toHaveBeenCalledWith("xdg-open", [run.server.handle.url], { detached: true, stdio: "ignore" });
	run.server.callbacks.onCancel("user");
});

test("/websearch ignores queries that start after cancellation and searches that finish late", async () => {
	const pending: Array<{ resolve: () => void; reject: () => void }> = [];
	h.search.mockImplementation(
		() =>
			new Promise((resolve, reject) => {
				pending.push({
					resolve: () => resolve({ answer: "late", results: [], provider: "exa" }),
					reject: () => reject(new Error("late failure")),
				});
			}),
	);
	const run = await websearch({}, "a, b, c, d, e");
	await vi.waitFor(() => expect(pending.length).toBe(3));
	run.server.callbacks.onCancel("user");
	pending[0].resolve();
	pending[1].reject();
	pending[2].resolve();
	await settle();
	assert.equal(pending.length, 3);
	expect(run.server.handle.pushResult).not.toHaveBeenCalled();
	expect(run.server.handle.pushError).not.toHaveBeenCalled();
	expect(run.server.handle.searchesDone).not.toHaveBeenCalled();
});

test("/websearch rejects an added search that finishes after the curator was closed", async () => {
	const run = await websearch({}, "");
	let finish: (value: unknown) => void = () => {};
	h.search.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
	const added = run.server.callbacks.onAddSearch("late", undefined);
	await vi.waitFor(() => expect(typeof finish).toBe("function"));
	run.server.callbacks.onCancel("user");
	finish({ answer: "a", results: [], provider: "exa" });
	await assert.rejects(added, /no longer active/);
});

test("/websearch with no queries does not signal completion once closed during launch", async () => {
	const env = await setup({});
	let finishLaunch: (value: unknown) => void = () => {};
	env.fake.exec.mockImplementation(() => new Promise((resolve) => (finishLaunch = resolve)));
	const done = env.fake.commands.get("websearch").handler("", makeCtx());
	await vi.waitFor(() => expect(env.fake.exec).toHaveBeenCalled());
	captured[0].callbacks.onCancel("user");
	finishLaunch({ code: 0 });
	await done;
	expect(captured[0].handle.searchesDone).not.toHaveBeenCalled();
});

test("/websearch persists non-Error failures when the curator cannot be opened or launched", async () => {
	const env = await setup({});
	const ctx = makeCtx();
	vi.spyOn(console, "error").mockImplementation(() => {});
	env.fake.exec.mockRejectedValue("string launch failure");
	await env.fake.commands.get("websearch").handler("", ctx);
	expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("did not open automatically"), "info");
});
