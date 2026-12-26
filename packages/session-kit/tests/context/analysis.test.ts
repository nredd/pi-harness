/** What each part of a small made-up conversation counts as. Every size here can be added up by hand. */
import type { ContextWithSystemEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { analyzeContext, type ContextInput, type ModelFacts } from "../../src/context/analysis.ts";
import type { Category, ContextReport } from "../../src/context/report.ts";

type Message = ContextWithSystemEvent["messages"][number];

const CLAUDE = "p/claude-demo";
const GPT = "p/gpt-demo";
/** A text of so many tokens at the ratio of Claude, 2.4 characters each. Whole numbers for multiples of 5. */
const text = (tokens: number, ratio = 2.4) => "x".repeat(Math.round(tokens * ratio));
/** A definition whose JSON has so many tokens at the ratio of Claude. */
const tool = (name: string, tokens: number) => {
	const definition = { name, description: "", parameters: {} };
	const padding = Math.round(tokens * 2.4) - JSON.stringify(definition).length;
	return { ...definition, description: "x".repeat(padding) };
};

let clock = 0;
const message = (fields: object): Message => ({ timestamp: ++clock, ...fields }) as unknown as Message;
const system = (fields: object) => message({ role: "system", content: "", ...fields });
const user = (tokens: number) => message({ role: "user", content: text(tokens) });
const result = (toolName: string, tokens: number) =>
	message({ role: "toolResult", toolCallId: "c", toolName, content: [{ type: "text", text: text(tokens) }] });
const custom = (customType: string, tokens: number, display = false) =>
	message({ role: "custom", customType, display, content: text(tokens), details: { copy: text(tokens) } });
const said = (tokens: number) => ({ type: "text", text: text(tokens) });
/** A call whose name and arguments have so many tokens. */
const call = (name: string, tokens: number) => {
	const padding = Math.round(tokens * 2.4) - name.length - JSON.stringify({ a: "" }).length;
	return { type: "toolCall", id: "c", name, arguments: { a: "x".repeat(padding) } };
};
const reply = (prompt: number, output: number, content: object[], fields: object = {}, model = "claude-demo") =>
	message({
		role: "assistant",
		provider: "p",
		model,
		stopReason: "stop",
		// Most of a prompt comes from the cache, and all of it is in the context.
		usage: { input: 10, cacheRead: prompt - 15, cacheWrite: 5, output, totalTokens: prompt + output },
		content,
		...fields,
	});

const MODELS: Record<string, ModelFacts> = {
	[CLAUDE]: {
		window: 1_000_000,
		compaction: { tokens: 367_000, by: "session-kit" },
		keepsSystem: true,
		keepsTools: true,
	},
	[GPT]: { window: 272_000, compaction: { tokens: 244_800, by: "session-kit" } },
};
const analyze = (messages: Message[], input: Partial<ContextInput> = {}) => {
	const report = analyzeContext({
		source: "live",
		messages,
		facts: (model) => MODELS[model],
		owner: (name) => `${name}-package`,
		sent: true,
		breaks: [],
		...input,
	});
	// Holds for every report: nothing is lost between the rows, their parts and the total.
	const sum = (rows: { tokens: number }[]) => rows.reduce((total, { tokens }) => total + tokens, 0);
	expect(sum(report.rows) + report.unexplained).toBe(report.used);
	expect(sum(report.sources)).toBe(sum(report.rows));
	for (const rows of [report.rows, report.sources, report.largest])
		expect(rows.map(({ tokens }) => tokens)).toEqual(rows.map(({ tokens }) => tokens).sort((a, b) => b - a));
	return report;
};
const tokens = (report: ContextReport): Partial<Record<Category, number>> =>
	Object.fromEntries(report.rows.map(({ category, tokens }) => [category, tokens]));
const source = (report: ContextReport, category: Category) =>
	Object.fromEntries(report.sources.filter((s) => s.category === category).map((s) => [s.name, s.tokens]));

const HEAD = {
	sections: {
		preamble: text(300),
		tools: text(100),
		project_context: text(200),
		skills: text(50),
		memory: text(40),
	},
	toolsAdded: [tool("read", 100), tool("bash", 200)],
};

describe("without a reply", () => {
	it("estimates everything with the ratio of the picked model's family", () => {
		const report = analyze([system(HEAD), user(10)], { selected: CLAUDE });
		expect(report).toMatchObject({
			version: 1,
			source: "live",
			used: 1_000,
			exact: false,
			window: 1_000_000,
			compaction: { tokens: 367_000, by: "session-kit" },
			unexplained: 0,
		});
		expect(report).not.toHaveProperty("model");
		expect(tokens(report)).toEqual({ prompt: 440, tools: 300, instructions: 200, skills: 50, user: 10 });
		expect(source(report, "prompt")).toEqual({ preamble: 300, tools: 100, memory: 40 });
		expect(report.sources).toContainEqual({
			category: "tools",
			name: "bash-package",
			tokens: 200,
			count: 1,
			tools: ["bash"],
		});
	});

	it.each([
		["anthropic/claude-demo", 1_000],
		["openai-codex/gpt-demo", 667],
		["google/gemini-demo", 774],
		["other/demo", 600],
	])("counts 2,400 characters for %s as %i tokens", (selected, expected) => {
		expect(analyze([user(1_000)], { selected }).used).toBe(expected);
	});

	it("knows no model, window or limit behind a router, and nothing of an empty session", () => {
		const report = analyze([message({ role: "user", content: "x".repeat(400) })]);
		expect(report).toMatchObject({ used: 100, exact: false });
		for (const key of ["model", "window", "compaction"]) expect(report).not.toHaveProperty(key);
		expect(analyze([])).toMatchObject({ used: 0, exact: false, rows: [], unexplained: 0, sources: [], largest: [] });
	});
});

describe("between two requests", () => {
	it("counts what was added as the growth, a reply as its output, and leaves nothing over", () => {
		const report = analyze([
			system(HEAD),
			user(10),
			reply(1_000, 40, [said(40)]),
			user(60),
			reply(1_100, 30, [call("read", 30)]),
			// Three results in one step whose growth is twice what their characters say.
			result("read", 100),
			result("bash", 200),
			result("read", 300),
			// 1,100 and 30, then 900: 1.5 times 600.
			reply(2_030, 70, [said(70)]),
		]);
		expect(report).toMatchObject({ model: CLAUDE, used: 2_100, exact: true, unexplained: 0 });
		expect(tokens(report)).toMatchObject({ results: 900, text: 110, calls: 30, user: 70 });
		expect(source(report, "results")).toEqual({ read: 600, bash: 300 });
		expect(report.rows.find(({ category }) => category === "results")?.count).toBe(3);
		expect(report.largest).toEqual([
			{ tool: "read", tokens: 450 },
			{ tool: "bash", tokens: 300 },
			{ tool: "read", tokens: 150 },
		]);
	});

	it("shows what characters can't explain instead of spreading it", () => {
		// 100 tokens by their characters may be 150, and 50 more for the framing of one message.
		const more = analyze([user(100), reply(1_000, 10, [said(10)])]);
		expect(more).toMatchObject({ used: 1_010, unexplained: 800 });
		expect(tokens(more)).toEqual({ user: 200, text: 10 });
		// 300 may be 200, but not the 50 the provider counted: something here wasn't sent.
		const less = analyze([user(300), reply(50, 10, [said(10)])]);
		expect(less).toMatchObject({ used: 60, unexplained: -150 });
		expect(tokens(less)).toEqual({ user: 200, text: 10 });
	});

	it("keeps whole numbers that add up", () => {
		const report = analyze([user(10), user(10), user(10), reply(31, 10, [said(10)])]);
		expect(tokens(report)).toEqual({ user: 31, text: 10 });
	});

	it("counts a message without text only where the provider counted something for it", () => {
		const report = analyze([
			user(100),
			reply(100, 10, [call("bash", 10)]),
			result("bash", 0),
			reply(115, 5, [said(5)]),
		]);
		expect(report).toMatchObject({ used: 120, unexplained: 0 });
		expect(source(report, "results")).toEqual({ bash: 5 });
	});

	it("estimates what came after the last reply", () => {
		const report = analyze([user(100), reply(100, 10, [call("bash", 10)]), result("bash", 40)]);
		expect(report).toMatchObject({ used: 150, exact: false, unexplained: 0 });
	});

	it("takes the total as the sum of its parts where a provider reports none", () => {
		const usage = { input: 60, cacheRead: 30, cacheWrite: 10, output: 20, totalTokens: 0 };
		expect(analyze([user(100), reply(0, 0, [said(20)], { usage })])).toMatchObject({ used: 120, exact: true });
	});

	it("skips failed replies, which Pi doesn't send again", () => {
		const failed = ["error", "aborted"].map((stopReason) => reply(500, 500, [said(500)], { stopReason }));
		const report = analyze([user(100), ...failed]);
		expect(report).not.toHaveProperty("model");
		expect(analyze([user(100), reply(100, 10, [said(10)]), ...failed])).toMatchObject({ used: 110, exact: true });
	});

	it("sizes a reply without usage by its characters", () => {
		const usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 };
		const thinking = { type: "thinking", thinking: text(30) };
		const report = analyze([
			user(100),
			reply(0, 0, [said(5)], { usage }),
			reply(0, 0, [thinking, said(20)], { usage }),
		]);
		expect(report).toMatchObject({ model: CLAUDE, used: 155, exact: false });
		expect(tokens(report)).toEqual({ user: 100, thinking: 30, text: 25 });
	});
});

describe("system messages", () => {
	const later = (model: string, fields: object, prompt: number) => [
		system(HEAD),
		user(10),
		reply(1_000, 10, [said(10)], {}, model),
		system(fields),
		user(20),
		reply(prompt, 10, [said(10)], {}, model),
	];

	it.each([
		["defined anew", [{ toolsAdded: [tool("bash", 250)], toolsRemoved: [{ name: "bash" }] }], 250],
		["taken away and added again", [{ toolsRemoved: [{ name: "bash" }] }, { toolsAdded: [tool("bash", 200)] }], 200],
	])("counts a tool that is %s twice where the model keeps the first definition", (_what, changes, size) => {
		const report = analyze([
			...[system(HEAD), user(10), reply(1_000, 10, [said(10)])],
			...[...changes.map(system), user(20), reply(1_030 + size, 10, [said(10)])],
		]);
		expect(report).toMatchObject({ used: 1_040 + size, unexplained: 0 });
		expect(source(report, "tools")).toEqual({ "read-package": 100, "bash-package": 200 + size });
		expect(report.sources).toContainEqual(expect.objectContaining({ count: 2, tools: ["bash"] }));
	});

	it("counts a change before the first reply in what that reply counted", () => {
		const report = analyze(
			[
				...[system(HEAD), system({ toolsAdded: [tool("bash", 250)] }), user(10)],
				reply(1_050, 10, [said(10)], {}, "claude-folding"),
			],
			{ facts: () => ({}) },
		);
		expect(report).toMatchObject({ used: 1_060, unexplained: 0 });
		expect(source(report, "tools")).toEqual({ "read-package": 100, "bash-package": 250 });
	});

	it("takes away the size a part was counted at, not its estimate", () => {
		// The provider counted half more than the characters say, so the tools are 450 and not 300.
		const messages = [
			...[system(HEAD), user(10), reply(1_500, 10, [said(10)], {}, "claude-folding")],
			...[system({ toolsRemoved: [{ name: "read" }, { name: "bash" }] }), user(20)],
		];
		const pending = analyze(messages, { facts: () => ({}) });
		expect(pending).toMatchObject({ used: 1_510 - 450 + 20, exact: false, unexplained: 0 });
		const next = reply(1_080, 10, [said(10)], {}, "claude-folding");
		const report = analyze([...messages, next], { facts: () => ({}) });
		expect(report).toMatchObject({ used: 1_090, exact: true, unexplained: 0 });
		expect(tokens(report)).toEqual({ prompt: 660, instructions: 300, skills: 75, user: 35, text: 20 });
	});

	it("counts a section that changed in the middle both times where the model keeps the first", () => {
		const report = analyze(
			later("claude-demo", { sections: { tools: text(80), rules: text(30), memory: null } }, 1_140),
		);
		expect(report.unexplained).toBe(0);
		expect(source(report, "resent")).toEqual({ tools: 80 });
		// A new section is there for the first time, and a removed one stays where it was.
		expect(source(report, "prompt")).toEqual({ preamble: 300, tools: 100, memory: 40, rules: 30 });
	});

	it("counts only its last value where the adapter folds system messages into the first", () => {
		// 1,010 counted, 20 and 40 less in the head, and 30 and 20 more.
		const folded = later("claude-folding", { sections: { tools: text(80), rules: text(30), memory: null } }, 1_000);
		const report = analyze(folded, { facts: () => ({}) });
		expect(tokens(report)).not.toHaveProperty("resent");
		expect(Object.keys(source(report, "prompt")).sort()).toEqual(["preamble", "rules", "tools"]);
	});

	it.each([
		["a section grows", { sections: { tools: text(400) } }, 300, { prompt: 740, tools: 300 }],
		["a section shrinks", { sections: { preamble: text(100) } }, -200, { prompt: 240, tools: 300 }],
		["a tool is defined anew", { toolsAdded: [tool("bash", 500)] }, 300, { prompt: 440, tools: 600 }],
		["a tool is taken away", { toolsRemoved: [{ name: "bash" }] }, -200, { prompt: 440, tools: 100 }],
		[
			"a tool is defined anew as a removal and an addition",
			{ toolsAdded: [tool("bash", 500)], toolsRemoved: [{ name: "bash" }] },
			300,
			{ prompt: 440, tools: 600 },
		],
	])("takes what %s in the head out of the step that sent it", (_what, fields, growth, expected) => {
		const messages = later("claude-folding", fields, 1_010 + growth + 20);
		const report = analyze(messages, { facts: () => ({}) });
		// Claude's ratio, so the head's 990 tokens and the two prompts are what the provider counted.
		expect(report).toMatchObject({ exact: true, unexplained: 0 });
		expect(tokens(report)).toMatchObject({ ...expected, user: 30 });
		// Before the reply that counts it, the change is in the estimate.
		const pending = analyze(messages.slice(0, -1), { facts: () => ({}) });
		expect(pending).toMatchObject({ used: 1_010 + growth + 20, exact: false, unexplained: 0 });
		expect(tokens(pending)).toMatchObject(expected);
	});

	it.each([
		["a tool", { toolsRemoved: [{ name: "bash" }] }, { toolsAdded: [tool("bash", 200)] }, 200],
		["a section", { sections: { preamble: null } }, { sections: { preamble: text(300) } }, 300],
	])("counts %s that is taken away and sent again", (_what, away, again, size) => {
		const ask = (fields: object, prompt: number) => [
			...[system(fields), user(10)],
			reply(prompt, 10, [said(10)], {}, "claude-folding"),
		];
		const messages = [...ask(HEAD, 1_000), ...ask(away, 1_020 - size), ...ask(again, 1_040)];
		const report = analyze(messages, { facts: () => ({}) });
		expect(report).toMatchObject({ used: 1_050, exact: true, unexplained: 0 });
		expect(tokens(report)).toMatchObject({ prompt: 440, tools: 300, user: 30, text: 30 });
		// Both between the same two replies.
		const quick = [...ask(HEAD, 1_000), system(away), ...ask(again, 1_020)];
		expect(analyze(quick, { facts: () => ({}) })).toMatchObject({ used: 1_030, exact: true, unexplained: 0 });
	});

	it("adds what a part grows by, however much more than its characters it was counted at", () => {
		// 60 for the 20 tokens of the second step, which is what a message has around its text.
		const ask = (fields: object, size: number, prompt: number) => [
			...[system(fields), user(size)],
			reply(prompt, 10, [said(10)], {}, "claude-folding"),
		];
		const small = [...ask(HEAD, 10, 1_000), ...ask({ sections: { rules: text(10) } }, 10, 1_070)];
		const messages = [...small, ...ask({ sections: { rules: text(1_000) } }, 20, 2_090)];
		const pending = analyze(messages.slice(0, -1), { facts: () => ({}) });
		expect(pending).toMatchObject({ used: 1_080 + 990 + 20, unexplained: 0 });
		const report = analyze(messages, { facts: () => ({}) });
		expect(report).toMatchObject({ used: 2_100, exact: true, unexplained: 0 });
		expect(source(report, "prompt")).toMatchObject({ rules: 30 + 990 });
	});

	it.each([
		["keeps", true, ["bash-package", "edit-package", "read-package"]],
		["loses", false, ["edit-package", "read-package"]],
	])("%s a removed tool with `keepsTools: %s`", (_verb, keepsTools, expected) => {
		const messages = later("claude-demo", { toolsAdded: [tool("edit", 100)], toolsRemoved: [{ name: "bash" }] }, 1_130);
		const report = analyze(messages, { facts: () => ({ keepsSystem: true, keepsTools }) });
		expect(Object.keys(source(report, "tools")).sort()).toEqual(expected);
	});

	it.each([true, false])(
		"takes the removal of a section that was never there with `keepsSystem: %s`",
		(keepsSystem) => {
			const messages = [system(HEAD), system({ sections: { never: null } }), user(10)];
			const report = analyze(messages, { selected: CLAUDE, facts: () => ({ keepsSystem }) });
			expect(report).toMatchObject({ used: 1_000, unexplained: 0 });
		},
	);

	it("counts a prompt without sections", () => {
		const report = analyze(
			[system({ content: text(100) }), system({ content: [{ type: "text", text: text(20) }] }), user(10)],
			{ selected: CLAUDE },
		);
		expect(source(report, "prompt")).toEqual({ "system prompt": 120 });
	});
});

describe("messages", () => {
	it("tells hidden messages, subagent reports and what the user wrote apart by their type", () => {
		const report = analyze(
			[
				user(10),
				message({ role: "bashExecution", command: "ls", output: "", exitCode: 0 }),
				message({ role: "bashExecution", command: "ls", output: text(500), exitCode: 0, excludeFromContext: true }),
				custom("a-new-package:note", 40),
				custom("a-new-package:shown", 30, true),
				custom("subagent-notification", 70),
				message({ role: "branchSummary", summary: text(100), fromId: "e" }),
				// Pi sends no message of a role it doesn't know.
				message({ role: "from-the-future", content: text(1_000) }),
			],
			{ selected: CLAUDE },
		);
		expect(source(report, "extensions")).toEqual({ "a-new-package:note": 40, "a-new-package:shown": 30 });
		expect(source(report, "agents")).toEqual({ "subagent-notification": 70 });
		// "Ran `ls`\n(no output)" is what's sent for the command, 20 characters.
		expect(source(report, "user")).toEqual({ message: 10, "! command": 8 });
		// With the words Pi puts around it, 99 characters.
		expect(source(report, "summary")).toEqual({ branch: 141 });
		expect(report.used).toBe(299);
	});

	it("counts an image apart from the result it came with, and lets it be larger than usual", () => {
		const image = { type: "image", data: "x".repeat(100_000), mimeType: "image/png" };
		const read = (content: object[]) => message({ role: "toolResult", toolCallId: "c", toolName: "read", content });
		const estimate = analyze([read([said(10), image]), message({ role: "user", content: [image] })], {
			selected: CLAUDE,
		});
		expect(source(estimate, "images")).toEqual({ read: 1_200, message: 1_200 });
		expect(source(estimate, "results")).toEqual({ read: 10 });
		const exact = analyze([
			user(100),
			reply(100, 10, [call("read", 10)]),
			read([said(10), image]),
			reply(3_735, 5, [said(5)]),
		]);
		// 3,625 for 10 and 1,200 by the estimate.
		expect(exact).toMatchObject({ unexplained: 0 });
		expect(tokens(exact)).toMatchObject({ images: 3_595, results: 30 });
	});

	it("counts a kind of content it doesn't know by its JSON", () => {
		const report = analyze([message({ role: "user", content: [{ type: "file", data: "x".repeat(215) }] })], {
			selected: CLAUDE,
		});
		// {"type":"file","data":"..."} has 25 characters around the data.
		expect(report.used).toBe(100);
	});
});

describe("thinking", () => {
	const signed = { type: "thinking", thinking: text(5), thinkingSignature: "x".repeat(9_000) };

	it("is as large as the provider says, whatever its text and its signature show", () => {
		const usage = { input: 100, cacheRead: 0, cacheWrite: 0, output: 500, reasoning: 440, totalTokens: 600 };
		const report = analyze([user(100), reply(0, 0, [signed, said(20), call("bash", 40)], { usage })]);
		expect(report).toMatchObject({ used: 600, unexplained: 0 });
		expect(tokens(report)).toEqual({ user: 100, thinking: 440, text: 20, calls: 40 });
	});

	it("is the output that text and calls leave where the provider doesn't say", () => {
		const report = analyze([user(100), reply(100, 500, [signed, signed, said(20), call("bash", 40)])]);
		expect(tokens(report)).toEqual({ user: 100, thinking: 440, text: 20, calls: 40 });
		expect(source(report, "thinking")).toEqual({ thinking: 440 });
	});

	it("takes nothing from a reply that has no room for it", () => {
		const report = analyze([user(100), reply(100, 45, [signed, said(20), call("bash", 40)])]);
		expect(report).toMatchObject({ used: 145, unexplained: 0 });
		expect(tokens(report)).toEqual({ user: 100, text: 15, calls: 30 });
	});
});

describe("after a compaction", () => {
	/** What Pi keeps of the history stands behind the summary, and is older. */
	const compacted = () => {
		const kept = [
			result("read", 100),
			reply(8_000, 40, [call("read", 40)]),
			result("read", 200),
			reply(8_340, 60, [said(60)]),
		];
		return [system(HEAD), message({ role: "compactionSummary", summary: text(400), tokensBefore: 9_000 }), ...kept];
	};
	/** The summary with the words Pi puts around it, 107 characters. */
	const WRAPPED = 445;

	it("takes the growth between two kept replies, and never their totals", () => {
		const report = analyze(compacted());
		expect(report).toMatchObject({ model: CLAUDE, exact: false, unexplained: 0 });
		// 300 between the two replies. The first result has no reply before it, so 100 is an estimate.
		expect(tokens(report)).toEqual({
			...{ prompt: 440, tools: 300, instructions: 200, skills: 50 },
			...{ summary: WRAPPED, results: 400, calls: 40, text: 60 },
		});
		expect(report.used).toBe(990 + WRAPPED + 500);
	});

	it("is exact again with the next reply, whose total covers what had no size yet", () => {
		const report = analyze([...compacted(), user(10), reply(990 + WRAPPED + 510, 20, [said(20)])]);
		expect(report).toMatchObject({ used: 990 + WRAPPED + 530, exact: true, unexplained: 0 });
		expect(tokens(report)).toMatchObject({ prompt: 440, summary: WRAPPED, results: 400, user: 10, text: 80 });
	});

	/** `/compact` again before much was added, so the second summary keeps a reply of each side of the first. */
	const twice = () => {
		const first = reply(8_000, 40, [said(40)]);
		const between = clock + 1;
		clock += 1;
		const kept = [first, user(100), reply(1_000, 60, [said(60)])];
		const summary = message({ role: "compactionSummary", summary: text(400), tokensBefore: 9_000 });
		const breaks = [between, (summary as { timestamp: number }).timestamp];
		return { messages: [system(HEAD), summary, ...kept], breaks };
	};

	it("takes no growth across an older compaction or another head, which nothing in the messages marks", () => {
		const { messages, breaks } = twice();
		const report = analyze(messages, { breaks });
		expect(report).toMatchObject({ used: 990 + WRAPPED + 200, exact: false, unexplained: 0 });
		expect(tokens(report)).toMatchObject({ prompt: 440, summary: WRAPPED, user: 100, text: 100 });
		// The next reply has counted the context as it is, and nothing is stretched to make up for a wrong total.
		const next = analyze([...messages, user(10), reply(990 + WRAPPED + 210, 20, [said(20)])], { breaks });
		expect(next).toMatchObject({ used: 990 + WRAPPED + 230, exact: true, unexplained: 0 });
		expect(tokens(next)).toMatchObject({ prompt: 440, summary: WRAPPED, user: 110, text: 120 });
	});

	it("makes a change to a head that no reply has counted yet", () => {
		// 400 are known from the kept replies. The provider counts a fifth less than the characters of the rest say.
		const rest = 790 + WRAPPED + 100 + 10;
		const messages = [...compacted(), system({ toolsRemoved: [{ name: "bash" }] }), user(10)];
		const answered = [...messages, reply(400 + rest * 0.8, 20, [said(20)])];
		const report = analyze(answered, { facts: () => ({}) });
		expect(report).toMatchObject({ used: 420 + rest * 0.8, exact: true, unexplained: 0 });
		expect(source(report, "tools")).toEqual({ "read-package": 80 });
	});

	it("takes no growth between two kept replies when a hook changes the head there", () => {
		const kept = [
			...[reply(8_000, 40, [said(40)]), system({ toolsRemoved: [{ name: "bash" }] })],
			...[user(100), reply(7_940, 60, [said(60)])],
		];
		const summary = message({ role: "compactionSummary", summary: text(400), tokensBefore: 9_000 });
		const report = analyze([system(HEAD), summary, ...kept], { facts: () => ({}) });
		expect(report).toMatchObject({ used: 790 + WRAPPED + 200, exact: false, unexplained: 0 });
		expect(source(report, "tools")).toEqual({ "read-package": 100 });
	});

	it("is an estimate while the messages are only the session's", () => {
		const messages = [...compacted(), user(10), reply(990 + WRAPPED + 510, 20, [said(20)])];
		const { exact, ...rest } = analyze(messages, { sent: false });
		expect(exact).toBe(false);
		expect(analyze(messages)).toEqual({ ...rest, exact: true });
	});

	it("takes no total from a reply as old as the summary", () => {
		const messages = compacted();
		const at = (messages[1] as { timestamp: number }).timestamp;
		const reported = analyze([...messages, user(10), reply(5_000, 20, [said(20)], { timestamp: at })]);
		expect(reported.exact).toBe(false);
	});
});

describe("after a model switch", () => {
	const before = () => [
		user(1_200),
		reply(2_000, 900, [{ type: "thinking", thinking: text(5), thinkingSignature: "x".repeat(900) }, said(600)]),
	];

	it("starts over with the total of the model that answers now, and its limit", () => {
		// Behind a router nobody announces the switch. 2,880 and 1,440 characters at 3.6 each, no thinking.
		const report = analyze([...before(), user(300), reply(1_400, 100, [said(150)], {}, "gpt-demo")]);
		expect(report).toMatchObject({
			model: GPT,
			used: 1_500,
			exact: true,
			window: 272_000,
			compaction: { tokens: 244_800, by: "session-kit" },
			unexplained: 0,
		});
		expect(tokens(report)).toEqual({ user: 1_000, text: 500 });
	});

	// Pi checks the next request against the model that is picked.
	it("takes the window and limit of another picked model, and its sizes from the one that answered", () => {
		const report = analyze(before(), { selected: GPT });
		expect(report).toMatchObject({
			...{ model: CLAUDE, used: 2_900, exact: false },
			...{ window: 272_000, compaction: { tokens: 244_800, by: "session-kit" } },
		});
		expect(report.rows).toEqual(analyze(before(), { selected: CLAUDE }).rows);
		expect(analyze(before(), { selected: CLAUDE })).toMatchObject({ exact: true, window: 1_000_000 });
	});

	it("has no window or limit for a picked model that nothing is known of", () => {
		const report = analyze(before(), { selected: "p/unknown" });
		for (const key of ["window", "compaction"]) expect(report).not.toHaveProperty(key);
	});

	it("measures across the replies of another model in between", () => {
		const report = analyze([
			user(100),
			reply(100, 10, [said(10)]),
			user(50),
			reply(110, 40, [said(60)], {}, "gpt-demo"),
			user(30),
			reply(250, 10, [said(10)]),
		]);
		expect(report).toMatchObject({ model: CLAUDE, used: 260, exact: true, unexplained: 0 });
		expect(tokens(report)).toEqual({ user: 180, text: 80 });
	});
});

it("holds names and sizes only", () => {
	const secret = "SECRET-CONTENT";
	const report = analyze([
		system({ sections: { cwd: secret }, toolsAdded: [{ name: "read", description: secret, parameters: {} }] }),
		message({ role: "user", content: secret }),
		reply(100, 20, [{ type: "toolCall", id: secret, name: "read", arguments: { path: secret } }]),
		message({ role: "toolResult", toolCallId: secret, toolName: "read", content: [{ type: "text", text: secret }] }),
	]);
	expect(JSON.stringify(report)).not.toContain(secret);
});
