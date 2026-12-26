/** Which messages, model and limits a report on the running session is made from. */
import type { ExtensionAPI, ExtensionContext, SessionEntry, ToolInfo } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it, vi } from "vitest";
import { defaultConfig, type KitConfig } from "../../src/config.ts";
import { captureContext, sourceName } from "../../src/context/capture.ts";

type Settings = ReturnType<ExtensionAPI["getSettings"]>;
const cost = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
/** What the registry knows. `inPlace` is how Anthropic's models take changes, `items` how OpenAI's do. */
const MODELS: Record<string, object> = {
	big: { contextWindow: 1_000_000, cost },
	small: { contextWindow: 100_000, cost },
	inPlace: { cost, compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } },
	items: { cost, compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true } },
	folds: { cost, compat: { supportsAdditionalTools: true } },
};
const allTools = ["read", "bash"].map((name) => ({
	name,
	description: `${name} demo`,
	parameters: {},
	sourceInfo: { source: "npm:@demo/tools@1.2.3", path: "/x/tools/index.ts", origin: "package", scope: "user" },
})) as unknown as ToolInfo[];

const reply = (model: string, text = "x".repeat(40)) => ({
	role: "assistant",
	provider: "p",
	model,
	stopReason: "stop",
	timestamp: 5,
	content: [{ type: "text", text }],
	usage: { input: 1_000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 1_010 },
});
const head = { role: "system", content: "", sections: { preamble: "x".repeat(4_000) }, timestamp: 1 };

function setup({
	config = defaultConfig(),
	settings = {},
	name = "session",
}: {
	config?: KitConfig;
	settings?: Settings["compaction"];
	name?: string;
} = {}) {
	const rec = createRecordingPi({
		allTools,
		activeTools: ["read"],
		sessionName: name,
		settings: { compaction: settings } as Settings,
	});
	const live = captureContext(rec.pi, config);
	const branch: SessionEntry[] = [];
	const projected: object[] = [];
	const ctx = {
		model: { provider: "router", id: "default", api: "pi-virtual", contextWindow: 0 },
		// A registered model knows its own name.
		modelRegistry: { find: (provider: string, id: string) => MODELS[id] && { provider, id, ...MODELS[id] } },
		getSystemPrompt: () => "Be brief.\n\n<skills>\none\n</skills>\n\n<cwd>\n/x\n</cwd>",
		sessionManager: { getBranch: () => branch, buildSessionProjection: () => ({ messages: [...projected] }) },
	} as unknown as ExtensionContext;
	const request = (...messages: object[]) => rec.dispatch("context_with_system", { messages }, ctx);
	const answer = (message: object) => rec.dispatch("message_end", { message }, ctx);
	return { live, rec, ctx, branch, projected, request, answer };
}
const names = (report: { sources: { category: string; name: string }[] }) =>
	report.sources.map(({ category, name }) => `${category}: ${name}`).sort();

describe("the messages", () => {
	it("are the last request's and the reply to it, not the session's", async () => {
		const { live, ctx, projected, request, answer } = setup();
		projected.push(head, { role: "custom", customType: "not-sent", content: "x".repeat(4_000), timestamp: 2 });
		const listener = vi.fn();
		const stop = live.onChange(listener);
		const hidden = { role: "custom", customType: "only-sent", content: "x".repeat(40), timestamp: 2 };
		await request(head, hidden);
		expect(names(live.report(ctx))).toEqual(["extensions: only-sent", "prompt: preamble"]);
		expect(live.report(ctx)).toMatchObject({ source: "live", exact: false, used: 1_010 });
		expect(live.report(ctx)).not.toHaveProperty("model");

		await answer(hidden);
		expect(listener).toHaveBeenCalledExactlyOnceWith(ctx);
		await answer(reply("big"));
		expect(listener).toHaveBeenCalledTimes(2);
		expect(live.report(ctx)).toMatchObject({ model: "p/big", exact: true, used: 1_010 });
		stop();
		await answer(reply("big"));
		expect(listener).toHaveBeenCalledTimes(2);
	});

	it.each(["session_tree", "session_compact", "model_select", "agent_settled"])("change with %s", async (event) => {
		const { live, rec, ctx } = setup();
		const listener = vi.fn();
		live.onChange(listener);
		await rec.dispatch(event, {}, ctx);
		expect(listener).toHaveBeenCalledExactlyOnceWith(ctx);
	});

	it.each([
		["was compacted before", { type: "compaction" }],
		["had another prompt", { type: "message", message: { role: "system", content: "" } }],
	])("know when the branch %s, which the session's messages don't say", (_what, entry) => {
		const { live, ctx, branch, projected } = setup();
		const at = (ms: number) => new Date(ms).toISOString();
		branch.push({ ...entry, id: "e1", timestamp: at(3) } as SessionEntry);
		branch.push({ type: "message", id: "e2", timestamp: at(4), message: { role: "user" } } as SessionEntry);
		branch.push({ type: "compaction", id: "e3", timestamp: at(9) } as SessionEntry);
		// A reply on each side of the first entry, both kept by the compaction at the end.
		const usage = { ...reply("big").usage, input: 200_000, totalTokens: 200_010 };
		const first = { ...reply("big"), timestamp: 2, usage };
		projected.push(head, { role: "compactionSummary", summary: "Short.", timestamp: 9 }, first, reply("big"));
		// 4,000 characters of prompt, 113 of the summary as Pi wraps it, and 10 tokens for each reply.
		expect(live.report(ctx)).toMatchObject({ used: 1_000 + 28 + 20, exact: false, unexplained: 0 });
	});

	it("are the session's after a compaction that nobody announced", async () => {
		const { live, ctx, branch, projected, request, answer } = setup();
		await request(head, { role: "user", content: "x".repeat(4_000), timestamp: 2 });
		await answer(reply("big"));
		projected.push(head, { role: "compactionSummary", summary: "Short.", timestamp: 9 }, reply("big"));
		branch.push({ type: "compaction", id: "c1" } as SessionEntry);
		const report = live.report(ctx);
		expect(report).toMatchObject({ model: "p/big", exact: false });
		expect(names(report)).toEqual(["prompt: preamble", "summary: compaction", "text: text"]);
		// The next request has it, and is the source again.
		await request(head, { role: "user", content: "Go on.", timestamp: 10 });
		expect(names(live.report(ctx))).toEqual(["prompt: preamble", "user: message"]);
	});

	it.each(["session_tree", "session_start", "session_shutdown"])("are the session's after %s", async (event) => {
		const { live, rec, ctx, projected, request, answer } = setup();
		await request(head, { role: "user", content: "Another branch.", timestamp: 2 });
		projected.push(head, reply("big"));
		await rec.dispatch(event, {}, ctx);
		expect(names(live.report(ctx))).toEqual(["prompt: preamble", "text: text"]);
		// The session can differ from what that reply has counted, so its total is an estimate until the next one.
		expect(live.report(ctx)).toMatchObject({ used: 1_010, exact: false });
		await request(head, reply("big"), { role: "user", content: "Go on.", timestamp: 6 });
		await answer({ ...reply("big"), timestamp: 7 });
		expect(live.report(ctx).exact).toBe(true);
	});

	it("start with the prompt and tools as they are where nothing was sent yet", async () => {
		const { live, ctx, projected, answer } = setup();
		await answer(reply("big"));
		projected.push({ role: "user", content: "Hello.", timestamp: 2 });
		const report = live.report(ctx);
		expect(names(report)).toEqual([
			...["prompt: cwd", "prompt: preamble", "skills: skills"],
			...["tools: tools", "user: message"],
		]);
		// "Be brief." and "<cwd>\n/x\n</cwd>", 9 and 15 characters.
		expect(report.rows.find(({ category }) => category === "prompt")).toMatchObject({ tokens: 6, count: 2 });
		expect(report.sources.find(({ category }) => category === "tools")?.tools).toEqual(["read"]);
	});

	it("of a subagent are its last request's too, also without a session file to find them by", async () => {
		const { live, ctx, projected, request } = setup({ name: "Explore#0123abcd" });
		Object.assign(ctx.sessionManager, { getSessionFile: () => undefined });
		projected.push(head);
		await request(head, { role: "user", content: "Look around.", timestamp: 2 });
		expect(names(live.report(ctx))).toEqual(["prompt: preamble", "user: message"]);
	});
});

describe("the limit", () => {
	const off = defaultConfig();
	off.compaction.modelLimits = false;
	const without = defaultConfig();
	without.features.compaction = false;
	const reserve = { modelOverrides: { "router/default": { reserveTokens: 700_000 } } };
	it.each([
		["the limit of the model that answered", "big", {}, { tokens: 367_000, by: "session-kit" }],
		["Pi's trigger where that comes first", "small", {}, { tokens: 83_616, by: "pi" }],
		["Pi's trigger with a reserve for the picked model", "big", { settings: reserve }, { tokens: 300_000, by: "pi" }],
		["Pi's trigger with `modelLimits` off", "big", { config: off }, { tokens: 983_616, by: "pi" }],
		["Pi's trigger without the feature", "big", { config: without }, { tokens: 983_616, by: "pi" }],
		[
			"0 where the reserve is larger than the window",
			"small",
			{ settings: { reserveTokens: 200_000 } },
			{ tokens: 0, by: "pi" },
		],
		["none with compaction off", "big", { settings: { enabled: false } }, undefined],
		["none for a model without a window", "inPlace", {}, undefined],
		["none for a model the registry doesn't know", "gone", {}, undefined],
	])("is %s", async (_name, model, options, expected) => {
		const { live, ctx, request, answer } = setup(options);
		await request(head);
		await answer(reply(model));
		expect(live.report(ctx).compaction).toEqual(expected);
	});

	it("is that of another model picked after the reply, with that model's own reserve", async () => {
		const overrides = { "p/big": { reserveTokens: 900_000 }, "p/small": { reserveTokens: 40_000 } };
		const { live, ctx, request, answer } = setup({ settings: { modelOverrides: overrides } });
		await request(head);
		await answer(reply("big"));
		expect(live.report(ctx).compaction).toEqual({ tokens: 367_000, by: "session-kit" });
		Object.assign(ctx, { model: { provider: "p", id: "small", api: "demo" } });
		expect(live.report(ctx)).toMatchObject({
			model: "p/big",
			window: 100_000,
			compaction: { tokens: 60_000, by: "pi" },
		});
	});

	it("is the picked model's before it answers, but not a virtual one's", async () => {
		const { live, ctx, request } = setup();
		await request(head);
		expect(live.report(ctx)).not.toHaveProperty("compaction");
		Object.assign(ctx, { model: { provider: "p", id: "big", api: "demo" } });
		expect(live.report(ctx)).toMatchObject({ window: 1_000_000, compaction: { tokens: 367_000 } });
		Object.assign(ctx, { model: undefined });
		expect(live.report(ctx)).not.toHaveProperty("window");
	});
});

it.each([
	["inPlace", ["prompt: preamble", "resent: preamble", "tools: not loaded", "tools: tools"]],
	["items", ["prompt: preamble", "resent: preamble", "tools: not loaded", "tools: tools"]],
	["folds", ["prompt: preamble", "tools: tools"]],
])("knows how the adapter of %s sends later changes", async (model, expected) => {
	const { live, ctx, request, answer } = setup();
	const [read] = allTools;
	await request(
		{ ...head, toolsAdded: [read, { name: "gone", description: "", parameters: {} }] },
		{ role: "system", content: "", sections: { preamble: "Shorter." }, toolsRemoved: [{ name: "gone" }], timestamp: 2 },
	);
	await answer({
		...reply(model),
		usage: { input: 1_100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 1_110 },
	});
	expect(names(live.report(ctx)).filter((name) => !name.startsWith("text"))).toEqual(expected);
});

it.each([
	["npm:@demo/pi-tools@1.2.3", "/x/index.ts", "package", "pi-tools"],
	["npm:tools", "/x/index.ts", "package", "tools"],
	["git:github.com/demo/tools.git@v1", "/x/index.ts", "package", "tools"],
	["/opt/demo/code/tools/", "/opt/demo/code/tools/src/index.ts", "package", "tools"],
	["/", "/index.ts", "package", "/"],
	["builtin", "builtin:read", "top-level", "built-in"],
	["sdk", "<sdk:demo>", "top-level", "sdk"],
	["auto", "/opt/demo/extensions/demo.ts", "top-level", "demo"],
	["auto", "/opt/demo/extensions/demo/index.ts", "top-level", "demo"],
	["cli", "demo.ts", "temporary", "demo"],
])("names the source %s of %s without its path", (source, path, origin, expected) => {
	expect(sourceName({ source, path, origin: origin as "package" })).toBe(expected);
});
