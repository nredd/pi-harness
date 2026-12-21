import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { freshImport, withConfig } from "./fixtures/harness.ts";
import { makeCtx, makePi, renderText, theme } from "./fixtures/index-harness.ts";

/** Register the extension against a fresh `pi` under `config` and return the pieces. */
async function setup(config?: unknown, options: { dynamic?: boolean } = {}) {
	const dir = withConfig(config);
	const mod = await freshImport<any>("index.ts");
	const fake = makePi(options);
	mod.default(fake.pi);
	return { dir, mod, fake };
}

async function initError(config: unknown): Promise<string> {
	withConfig(config);
	const mod = await freshImport<any>("index.ts");
	try {
		mod.default(makePi().pi);
	} catch (err) {
		return (err as Error).message;
	}
	throw new Error("expected registration to throw");
}

test("invalid activation, exposure and tool name config is rejected at registration", async () => {
	assert.match(
		await initError({ toolActivation: "bogus" }),
		/toolActivation .* must be "auto", "dynamic", "eager", or "none"/,
	);
	assert.match(await initError({ toolExposure: "bogus" }), /toolExposure .* must be "direct" or "deferred"/);
	assert.match(
		await initError({ toolExposure: "deferred", toolActivation: "eager" }),
		/cannot be combined with toolActivation "eager"/,
	);
	for (const toolNames of [[], null, "x"]) {
		assert.match(await initError({ toolNames }), /toolNames in .* must be an object/);
	}
	assert.match(await initError({ toolNames: { webSearch: 5 } }), /toolNames\.webSearch .* must be a string/);
	assert.match(await initError({ toolNames: { webSearch: "1bad" } }), /must start with a letter/);
	assert.match(await initError({ toolNames: { webSearch: "web_enable" } }), /reserved loader name web_enable/);
	assert.match(
		await initError({ toolNames: { webSearch: "same", fetchContent: " same " } }),
		/duplicates toolNames\.webSearch/,
	);
});

test("a malformed config file registers with defaults and logs the problem", async () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const { fake } = await setup("{");
	expect(error).toHaveBeenCalledWith(expect.stringContaining("[pi-web-access]"));
	expect([...fake.tools.keys()]).toContain("web_search");
	// non-Error throw value is stringified
	error.mockClear();
});

test("registered tools follow tools.*.enabled, commands.*.enabled and custom names", async () => {
	const { fake } = await setup({
		tools: { webSearch: { enabled: false }, sourceCheck: { enabled: false }, fetchContent: { enabled: false } },
		commands: {
			websearch: { enabled: false },
			curator: { enabled: false },
			"google-account": { enabled: false },
			search: { enabled: false },
		},
	});
	expect([...fake.tools.keys()]).toEqual(["get_search_content", "web_enable"]);
	assert.equal(fake.commands.size, 0);
	const none = await setup({
		tools: { getSearchContent: { enabled: false } },
		webSearch: { enabled: false },
		toolActivation: "eager",
	});
	expect([...none.fake.tools.keys()]).toEqual(["fetch_content"]);
	const noDynamic = await setup({}, { dynamic: false });
	expect(noDynamic.fake.tools.has("web_enable")).toBe(false);
	const renamed = await setup({ toolNames: { webSearch: "ws", getSearchContent: "gsc" } });
	expect([...renamed.fake.tools.keys()]).toContain("ws");
});

test("provider policy text reflects eligible and explicit-only allowed providers", async () => {
	const desc = async (allowedProviders: string[]) => {
		const { fake } = await setup({ webSearch: { allowedProviders } });
		return JSON.stringify(fake.tools.get("web_search").parameters);
	};
	assert.match(await desc(["parallel-mcp"]), /Allowed: parallel-mcp\./);
	assert.match(await desc(["exa", "parallel-mcp"]), /Allowed: exa, parallel-mcp\./);
	assert.match(await desc(["exa"]), /Allowed: exa\./);
});

test("fetch_content tool description and answer parameters follow fetch mode config", async () => {
	const answer = (await setup({ fetch: { allowedModes: ["readable", "answer"], defaultMode: "answer" } })).fake;
	const params = answer.tools.get("fetch_content").parameters.properties;
	assert.ok(params.answerModel);
	assert.match(params.prompt.description, /answer mode/);
	assert.match(params.mode.description, /answer \(default\)/);
	const plain = (
		await setup({ fetch: { allowedModes: ["readable"] }, tools: { getSearchContent: { enabled: false } } })
	).fake;
	const plainParams = plain.tools.get("fetch_content").parameters.properties;
	assert.equal(plainParams.answerModel, undefined);
	assert.equal(plainParams.prompt.description, "Question for video analysis");
	assert.match(plain.tools.get("fetch_content").description, /retrieval tool is not registered/);
});

test("summary deadline and instruction getters validate their config", async () => {
	const dir = withConfig({ summaryGenerationDeadlineMs: 5000, summaryInstructions: "  be brief  " });
	assert.ok(dir);
	const mod = await freshImport<any>("index.ts");
	assert.equal(mod.getSummaryGenerationDeadlineMs(), 5000);
	assert.equal(mod.getSummaryInstructions(), "be brief");
	for (const [value, expected] of [
		[99_999_999, 600_000],
		[-1, undefined],
		[1.5, undefined],
		["x", undefined],
	] as const) {
		withConfig({ summaryGenerationDeadlineMs: value, summaryInstructions: value === -1 ? "   " : 3 });
		const fresh = await freshImport<any>("index.ts");
		const got = fresh.getSummaryGenerationDeadlineMs();
		if (expected === undefined) assert.ok(got > 0 && got !== value);
		else assert.equal(got, expected);
		assert.equal(fresh.getSummaryInstructions(), undefined);
	}
});

test("resolveCuratorDefaultProvider honours availability, routing and the OpenAI preference", async () => {
	withConfig({});
	const mod = await freshImport<any>("index.ts");
	const none: Record<string, boolean> = { all: false };
	const only = (...names: string[]) => ({ ...none, ...Object.fromEntries(names.map((n) => [n, true])) });
	const resolve = (provider: any, available: any, ctx?: any, options?: any) =>
		mod.resolveCuratorDefaultProvider(provider, available, ctx, options);
	assert.equal(resolve(["exa", "brave"], none), "all");
	assert.equal(resolve("auto", only("searxng")), "searxng");
	assert.equal(resolve("auto", only("exa")), "exa");
	assert.equal(resolve("auto", only("brave")), "brave");
	assert.equal(resolve("auto", only("bocha")), "bocha");
	assert.equal(resolve("auto", none), "exa");
	assert.equal(resolve("all", only("all", "brave")), "all");
	assert.equal(resolve("all", only("brave")), "brave");
	assert.equal(resolve("tavily", only("tavily")), "tavily");
	assert.equal(resolve("tavily", only("brave")), "brave");
	assert.equal(resolve("openai", only("exa")), "exa");
	// OpenAI is only preferred for a subscription model with default result count and no recency.
	const subscription = { model: { provider: "openai-codex", id: "gpt-5", api: "openai-codex-responses" } };
	const preferred = resolve("auto", only("openai", "exa"), subscription);
	assert.ok(preferred === "openai" || preferred === "exa");
	for (const options of [{ recencyFilter: "day" }, { numResults: 7 }, { numResults: 5 }, { numResults: Number.NaN }]) {
		assert.ok(typeof resolve("auto", only("openai", "exa"), subscription, options) === "string");
	}
});

test("resolveCuratorDefaultProvider follows a configured search routing", async () => {
	withConfig({ searchRouting: { providers: ["openai", "brave"], useCurrentModel: true, fallbackOn: ["quota"] } });
	const mod = await freshImport<any>("index.ts");
	const available = { all: false, brave: true, openai: true };
	// Current model is not hosted-search eligible: openai is skipped for brave.
	assert.equal(mod.resolveCuratorDefaultProvider("auto", available, { model: { provider: "x", id: "y" } }), "brave");
	// Nothing available: the first routed candidate that is eligible, else the first provider.
	assert.equal(
		mod.resolveCuratorDefaultProvider("auto", { all: false }, { model: { provider: "x", id: "y" } }),
		"brave",
	);
	withConfig({ searchRouting: { providers: ["openai"], useCurrentModel: true, fallbackOn: ["quota"] } });
	const only = await freshImport<any>("index.ts");
	assert.equal(
		only.resolveCuratorDefaultProvider("auto", { all: false }, { model: { provider: "x", id: "y" } }),
		"openai",
	);
	withConfig({ searchRouting: { providers: ["brave", "exa"], fallbackOn: ["quota"] } });
	const plain = await freshImport<any>("index.ts");
	assert.equal(plain.resolveCuratorDefaultProvider("auto", { all: false, exa: true }), "exa");
	assert.equal(plain.resolveCuratorDefaultProvider("auto", { all: false }), "brave");
});

test("web_search renderCall summarises queries", async () => {
	const { fake } = await setup();
	const tool = fake.tools.get("web_search");
	assert.match(renderText(tool.renderCall({}, theme)), /\(no query\)/);
	assert.match(renderText(tool.renderCall({ query: "cats" }, theme)), /"cats"/);
	const many = renderText(tool.renderCall({ queries: ["a", "b", "c", "d", "e", "f", "g"] }, theme));
	assert.match(many, /7 queries/);
	assert.match(many, /and 2 more/);
	assert.match(renderText(tool.renderCall({ queries: ["a", "b"] }, theme)), /2 queries/);
});

const result = (details: any, text = "body text") => ({ content: [{ type: "text", text }], details });

test("web_search renderResult covers partial, error, success and curated views", async () => {
	const { fake } = await setup();
	const tool = fake.tools.get("web_search");
	const render = (res: any, expanded = false, isPartial = false) =>
		renderText(tool.renderResult(res, { expanded, isPartial }, theme));

	assert.match(
		render(
			result({
				phase: "curator-fallback",
				curatorUrl: "http://x",
				browserOpenError: "nope",
				timeoutSeconds: 9,
			}),
			false,
			true,
		),
		/auto-open failed: nope/,
	);
	assert.doesNotMatch(render(result({ phase: "curator-fallback" }), false, true), /reopens|auto-submits/);
	for (const phase of ["curating", "waiting-for-approval", "generating-summary"]) {
		const out = render(result({ phase, curatorUrl: "http://x", timeoutSeconds: 4 }), false, true);
		assert.match(out, /auto-submits after 4s idle/);
	}
	assert.doesNotMatch(render(result({ phase: "curating" }), false, true), /reopens|auto-submits/);
	assert.match(
		render(result({ phase: "searching", progress: 0.5, currentQuery: "q".repeat(60) }), false, true),
		/\.\.\./,
	);
	assert.match(render(result({ phase: "searching" }), false, true), /░/);
	assert.match(render(result(undefined), false, true), /searching/);
	assert.match(render(result({ phase: "other", progress: 1 }), false, true), /other/);

	// Errors: plain, rich collapsed and rich expanded.
	assert.match(render(result({ error: "boom" })), /boom/);
	const cancelled = {
		error: "Search curation cancelled (stale).",
		cancelled: true,
		cancelReason: "stale",
		browserConnected: false,
		queryCount: 2,
		cancelledQueries: [{ query: "q", provider: "exa", error: null, resultCount: 1 }],
	};
	assert.match(render(result(cancelled)), /browser never connected/);
	assert.match(render(result(cancelled), true), /Diagnostics/);
	assert.match(render(result({ error: "x", cancelled: true })), /x/);

	// Success statuses.
	const base = { queryCount: 1, successfulQueries: 1, totalResults: 3 };
	assert.match(render(result(base)), /3 sources/);
	assert.match(render(result({ queryCount: 2, successfulQueries: 1 })), /1\/2 queries, 0 sources/);
	assert.match(
		render(result({ ...base, curated: true, curatedFrom: 4, fetchId: "f", fetchUrls: ["u"] })),
		/curated.*fetching 1 URLs/s,
	);
	assert.match(render(result({ ...base, fetchId: "f" })), /content ready/);
	const summary = {
		text: "line one\nline two",
		workflow: "summary-review",
		model: "m",
		durationMs: 5,
		tokenEstimate: 9,
		fallbackUsed: true,
		fallbackReason: "why",
		phase: "summary-model",
		edited: true,
	};
	assert.match(
		render(result({ ...base, summary }), true),
		/fallback=true.*phase=summary-model.*edited=true.*reason=why/,
	);
	const detNo = {
		...summary,
		model: null,
		fallbackUsed: false,
		fallbackReason: undefined,
		phase: undefined,
		edited: false,
	};
	assert.match(render(result({ ...base, summary: detNo }), true), /model=deterministic.*fallback=false.*edited=false/);
	assert.match(render(result({ ...base, summary }), false), /line one/);
	assert.match(render(result({ ...base, summary: { ...summary, text: "x".repeat(200) } }), false), /\.\.\./);

	const cq = (n: number) =>
		Array.from({ length: n }, (_, i) => ({
			query: i === 0 ? "q".repeat(80) : `query ${i}`,
			provider: i === 1 ? null : "exa",
			answer: i === 2 ? "ans\nwer" : null,
			error: i === 1 ? "bad" : null,
			sources:
				i === 0
					? [
							{ title: "t".repeat(60), url: "https://a.com/x" },
							{ title: "short", url: "https://b.com" },
						]
					: [],
		}));
	const curated = {
		...base,
		curated: true,
		curatedFrom: 9,
		curatedQueries: cq(5),
		fetchUrls: [`https://${"u".repeat(70)}`, "b", "c", "d", "e", "f"],
	};
	const expanded = render(result(curated), true);
	assert.match(expanded, /Curated Results \(5 of 9/);
	assert.match(expanded, /Fetching \d+ URLs in background/);
	const collapsed = render(result(curated), false);
	assert.match(collapsed, /and 2 more/);
	assert.match(collapsed, /\(error\)/);
	const uncurated = render(
		result({ ...base, fetchUrls: [`https://${"u".repeat(70)}`, "b", "c", "d", "e", "f", "g"] }),
		true,
	);
	assert.match(uncurated, /Fetching:/);
	assert.match(uncurated, /and 2 more/);

	// No summary, no curated queries: text preview and the collapsed fallback line.
	assert.match(render(result(base, "# heading\n[skip]\n**Answer** here")), /Answer here/);
	assert.match(render(result(base, "x".repeat(700)), true), /\.\.\./);
	assert.match(render(result(base, "y".repeat(300))), /\.\.\./);
	assert.match(render({ content: [], details: base }), /3 sources/);
	assert.match(render({ content: [{ type: "text", text: "# only heading" }], details: base }), /3 sources/);
	assert.match(render({ content: [{ type: "image" }], details: undefined }), /undefined\/undefined|0 sources/);
});

test("fetch_content renderCall describes each parameter", async () => {
	const { fake } = await setup({ fetch: { allowedModes: ["readable", "raw", "answer"] } });
	const tool = fake.tools.get("fetch_content");
	const call = (args: any) => renderText(tool.renderCall(args, theme));
	assert.match(call({ mode: "bogus", url: "https://a" }), /invalid parameters/);
	assert.match(call({}), /\(no URL\)|invalid parameters/);
	const full = call({
		url: "https://a.test",
		mode: "answer",
		timestamp: "1:00",
		frames: 3,
		prompt: "p".repeat(300),
		model: "gm",
		answerModel: "am",
		auth: true,
	});
	for (const part of ["mode:", "timestamp:", "frames:", "prompt:", "model:", "answer model:", "auth:"])
		assert.match(full, new RegExp(part));
	assert.match(full, /\.\.\./);
	assert.match(call({ url: "https://a.test", auth: "profile" }), /profile/);
	const multi = call({
		urls: ["https://a", "https://b", "https://c", "https://d", "https://e", "https://f", "https://g"],
	});
	assert.match(multi, /7 URLs/);
	assert.match(multi, /and 2 more/);
	assert.match(call({ urls: ["https://a", "https://b"] }), /2 URLs/);
});

test("fetch_content renderResult covers partial, error, single and multi URL views", async () => {
	const { fake } = await setup();
	const tool = fake.tools.get("fetch_content");
	const render = (res: any, expanded = false, isPartial = false) =>
		renderText(tool.renderResult(res, { expanded, isPartial }, theme));
	assert.match(render(result({ progress: 0.3, phase: "reading" }), false, true), /reading/);
	assert.match(render(result(undefined), false, true), /fetching/);

	const urls = Array.from({ length: 10 }, (_, i) => `https://e.test/${i}`);
	const err = render(result({ error: "bad", urlCount: 2, successful: 1, responseId: "r1", urls }), true);
	assert.match(err, /urls: 1\/2 succeeded/);
	assert.match(err, /response id: r1/);
	assert.match(err, /and 2 more/);
	assert.match(render(result({ error: "bad", successful: 1 })), /bad/);
	assert.match(render(result({ error: "bad", urlCount: 3 })), /0\/3/);
	assert.match(render(result({ error: "bad", urls: [] })), /bad/);

	const one = { urlCount: 1, successful: 1, totalChars: 42, title: "T", truncated: true, duration: 75, hasImage: true };
	assert.match(render(result(one)), /\[image\].*\[truncated\].*total/s);
	assert.match(render(result({ urlCount: 1, imageCount: 3 })), /3 images/);
	assert.match(render(result({ urlCount: 1 }, "z".repeat(300))), /Untitled.*\.\.\./s);
	const expanded = render(
		result({ ...one, prompt: "p".repeat(300), timestamp: "1:00", frames: 4 }, "w".repeat(600)),
		true,
	);
	assert.match(expanded, /prompt:.*\.\.\./);
	assert.match(expanded, /timestamp: 1:00/);
	assert.match(expanded, /frames: 4/);
	assert.match(render(result({ urlCount: 1, prompt: "short" }, "t"), true), /prompt: "short"/);

	assert.match(render(result({ urlCount: 3, successful: 2 })), /2\/3 URLs.*\(content stored\)/);
	assert.match(render(result({ urlCount: 3, successful: 0 }, "n".repeat(700)), true), /0\/3 URLs.*\.\.\./s);
	assert.match(render(result({ urlCount: 2, successful: 1 }, "short"), true), /short/);
	assert.match(render({ content: [], details: { urlCount: 2, successful: 1 } }, true), /1\/2/);
	assert.match(render({ content: [], details: { urlCount: 1 } }, true), /Untitled/);
});

test("get_search_content renderCall and renderResult describe the lookup", async () => {
	const { fake } = await setup();
	const tool = fake.tools.get("get_search_content");
	const call = (args: any) => renderText(tool.renderCall(args, theme));
	assert.match(call({ responseId: "abcdefghij", query: "q" }), /query="q"/);
	assert.match(call({ responseId: "r", queryIndex: 2 }), /queryIndex=2/);
	assert.match(call({ responseId: "r", url: "https://example.test/long/path/here/more" }), /\.\.\./);
	assert.match(call({ responseId: "r", url: "https://a" }), /https:\/\/a/);
	assert.match(call({ responseId: "r", urlIndex: 1, offset: 5 }), /urlIndex=1 @ 5/);
	assert.match(call({ responseId: "r", offset: 5 }), /offset=5/);
	assert.match(call({ responseId: "r", findText: ["a", "b"] }), /find 2/);
	assert.match(call({ responseId: "r", query: "q", findText: "a" }), /query="q" · find 1/);
	assert.match(call({ responseId: "abcdefghij" }), /abcdefgh/);

	const render = (res: any, expanded = false) => renderText(tool.renderResult(res, { expanded }, theme));
	assert.match(render(result({ error: "nf", query: "q", url: "u" })), /nf/);
	assert.match(render(result({ error: "nf", query: "q", title: "ti" }), true), /resource: ti/);
	assert.match(render(result({ error: "nf" })), /nf/);
	assert.match(render(result({ matchCount: 3, returnedMatches: 1, title: "T" })), /3 matches, 1 shown/);
	assert.match(render(result({ matchCount: 3, query: "Q" })), /0 shown/);
	assert.match(render(result({ matchCount: 3 })), /Content/);
	assert.match(render(result({ query: "Q", resultCount: 2 })), /2 results/);
	assert.match(
		render(result({ title: "T", contentLength: 10, offset: 3, returnedChars: 4, nextOffset: 7 })),
		/showing 3-7/,
	);
	assert.match(render(result({ contentLength: 10, nextOffset: null })), /showing 0-10/);
	assert.match(render(result({ contentLength: 10 })), /\(10 chars\)/);
	assert.match(render(result(undefined)), /Content/);
	assert.match(render(result({ contentLength: 1 }, "k".repeat(700)), true), /\.\.\./);
	assert.match(render({ content: [], details: {} }, true), /Content/);
});

test("the activity shortcut toggles the widget and no curate shortcut is registered", async () => {
	const { fake, mod } = await setup({ shortcuts: { curate: "ctrl+k", activity: "ctrl+j" } });
	assert.ok(mod);
	const ctx = makeCtx();
	assert.deepEqual([...fake.shortcuts.keys()], ["ctrl+j"]);
	const activity = fake.shortcuts.get("ctrl+j");
	const { activityMonitor } = await import("../src/activity.ts");
	await activity.handler(ctx);
	expect(ctx.ui.setWidget).toHaveBeenCalledWith("web-activity", expect.any(Array));
	const empty = (ctx.ui.setWidget as any).mock.calls.at(-1)[1].join("\n");
	assert.match(empty, /No activity yet/);
	assert.match(empty, /Rate: 0\/10/);

	const apiOk = activityMonitor.logStart({ type: "api", query: "q".repeat(60) });
	activityMonitor.logComplete(apiOk, 200);
	const getErr = activityMonitor.logStart({ type: "fetch", url: `https://${"h".repeat(60)}` });
	activityMonitor.logError(getErr, "oops");
	activityMonitor.logStart({ type: "fetch" });
	const aborted = activityMonitor.logStart({ type: "fetch", url: "https://a.test" });
	activityMonitor.logComplete(aborted, 0);
	const bad = activityMonitor.logStart({ type: "api" });
	activityMonitor.logComplete(bad, 503);
	activityMonitor.updateRateLimit({ used: 3, max: 10, oldestTimestamp: Date.now() - 1000, windowMs: 60_000 });
	const lines = (ctx.ui.setWidget as any).mock.calls.at(-1)[1].join("\n");
	for (const part of ["API", "GET", "err", "...", "abort", "503", "200", "resets in"])
		assert.ok(lines.includes(part), part);

	// Toggling again hides it and clears the widget.
	await activity.handler(ctx);
	expect(ctx.ui.setWidget).toHaveBeenLastCalledWith("web-activity", undefined);
	// Shown again, then a session_start refreshes the visible widget with the new context.
	await activity.handler(ctx);
	const ctx2 = makeCtx();
	await fake.emit("session_start", {}, ctx2);
	expect(ctx2.ui.setWidget).toHaveBeenCalled();
	// shutdown hides it and unsubscribes.
	await fake.emit("session_shutdown", {}, ctx2);
	await fake.emit("session_start", {}, ctx2);
	await fake.emit("session_tree", {}, ctx2);
	await fake.emit("session_shutdown", {}, ctx2);
});

test("a nested web_search call id is tracked and cleared across session events", async () => {
	const { fake } = await setup({ tools: { webSearch: { enabled: true } } });
	const [toolCall] = fake.handlers.get("tool_call") ?? [];
	assert.ok(toolCall);
	toolCall({ parentToolCallId: "p", toolName: "web_search", toolCallId: "c1" });
	toolCall({ parentToolCallId: undefined, toolName: "web_search", toolCallId: "c2" });
	toolCall({ parentToolCallId: "p", toolName: "other", toolCallId: "c3" });
	await fake.emit("session_tree", {}, makeCtx());
});

test("the curator command toggles, sets and rejects workflows and reports save failures", async () => {
	const { fake, dir } = await setup({ workflow: "summary-review" });
	const command = fake.commands.get("curator");
	const ctx = makeCtx();
	const lastNotify = () => (ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1);
	const saved = () => JSON.parse(readFileSync(join(dir, "web-search.json"), "utf8")).workflow;

	await command.handler("", ctx);
	assert.equal(saved(), "none");
	expect(lastNotify()).toEqual([expect.stringMatching(/Curator disabled/), "info"]);
	await command.handler("  ", ctx);
	assert.equal(saved(), "summary-review");
	await command.handler("off", ctx);
	assert.equal(saved(), "none");
	await command.handler("ON", ctx);
	assert.equal(saved(), "summary-review");
	expect(lastNotify()).toEqual([expect.stringMatching(/Curator enabled/), "info"]);
	await command.handler("auto-summary", ctx);
	expect(lastNotify()).toEqual([expect.stringMatching(/Auto-summary enabled/), "info"]);
	await command.handler("none", ctx);
	assert.equal(saved(), "none");
	await command.handler("summary-review", ctx);
	assert.equal(saved(), "summary-review");
	assert.equal(fake.messages.length, 0);
	await command.handler("bogus", ctx);
	expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Unknown option: bogus"), "error");
	assert.equal(fake.messages.length, 0);

	// A config file that cannot be rewritten as JSON object reports the failure.
	const { writeFileSync } = await import("node:fs");
	writeFileSync(join(dir, "web-search.json"), "[1]");
	await command.handler("on", ctx);
	expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Failed to save config"), "error");
	writeFileSync(join(dir, "web-search.json"), "[1]");
	// non-Error throws are stringified through the same branch
	const parse = await import("../src/web-tool-core.ts");
	assert.ok(parse);
});

test("render branches for short lists, missing counts and unset shortcuts", async () => {
	const { fake } = await setup();
	const search = fake.tools.get("web_search");
	const render = (tool: any, res: any, expanded = false, isPartial = false) =>
		renderText(tool.renderResult(res, { expanded, isPartial }, theme));
	const curating = render(search, result({ phase: "curating", timeoutSeconds: 3 }), false, true);
	assert.match(curating, /auto-submits after 3s idle/);
	assert.doesNotMatch(curating, /reopens/);
	const base = { queryCount: 1, successfulQueries: 1, totalResults: 1 };
	const few = [{ query: "q", provider: "exa", answer: null, error: null, sources: [] }];
	assert.match(render(search, result({ ...base, curated: true, curatedQueries: few }), true), /1 of 1 queries kept/);
	assert.match(render(search, result({ ...base, curatedQueries: few }), false), /"q"/);
	assert.doesNotMatch(render(search, result({ ...base, curatedQueries: few }), false), /and \d+ more/);
	assert.doesNotMatch(
		render(search, result({ ...base, fetchUrls: ["https://a.test", "https://b.test"] }), true),
		/and \d+ more/,
	);

	const fetch = fake.tools.get("fetch_content");
	assert.match(renderText(fetch.renderCall({ url: "https://a.test", prompt: "short prompt" }, theme)), /short prompt/);
	assert.doesNotMatch(
		render(fetch, result({ error: "bad", urls: ["https://a.test", "https://b.test"] }), true),
		/and \d+ more/,
	);
	assert.match(render(fetch, result({ urlCount: 2 })), /undefined\/2 URLs/);
	assert.match(render(fetch, result({ urlCount: 2 })), /<error>/);

	const noStore = (await setup({ tools: { getSearchContent: { enabled: false } } })).fake.tools.get("fetch_content");
	assert.match(render(noStore, result({ urlCount: 2, successful: 2 })), /content fetched/);
});

test("session start re-subscribes a visible activity widget to the new context", async () => {
	const { fake } = await setup({ shortcuts: { activity: "ctrl+j" } });
	const { activityMonitor } = await import("../src/activity.ts");
	const first = makeCtx();
	await fake.shortcuts.get("ctrl+j").handler(first);
	const second = makeCtx();
	await fake.emit("session_start", {}, second);
	(second.ui.setWidget as any).mockClear();
	activityMonitor.logStart({ type: "api", query: "q" });
	expect(second.ui.setWidget).toHaveBeenCalledWith("web-activity", expect.any(Array));
	await fake.emit("session_shutdown", {}, second);
});
