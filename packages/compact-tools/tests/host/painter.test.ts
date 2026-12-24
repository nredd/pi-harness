/**
 * The painter against the rows stock `InteractiveMode` really paints: raw ANSI and blank lines,
 * with only running clocks normalised.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { type Component, stripTerminalSequences, Text } from "@earendil-works/pi-tui";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import registerCompactTools from "../../src/index.ts";
import { openTranscript, type Transcript } from "../../src/transcript.ts";

const WIDTH = 100;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Keeps ANSI styles and blank lines; drops running clocks and Pi's own `/bug` hint, a known difference. */
function stable(lines: readonly string[]): string[] {
	return lines
		.filter((line) => !line.includes("use /bug to send a report"))
		.map((line) => line.replace(/\d[\d.]*(ms|s)\b/g, "T"));
}

/** The container stock interactive mode keeps its transcript rows in. */
function chatOf(host: InteractiveHarness): Component {
	const seen = new Set<unknown>();
	type Node = Component & { children?: unknown[]; child?: unknown; content?: unknown; component?: unknown };
	const walk = (node: unknown): Component | undefined => {
		if (!node || typeof node !== "object" || seen.has(node)) return undefined;
		seen.add(node);
		const { children = [], child, content, component } = node as Node;
		if (children.some((c) => c instanceof ToolExecutionComponent || c instanceof UserMessageComponent)) {
			return node as Component;
		}
		for (const next of [...children, child, content, component]) {
			const found = walk(next);
			if (found) return found;
		}
		return undefined;
	};
	const chat = walk(host.tui);
	if (!chat) throw new Error("No chat container");
	return chat;
}

interface Scene {
	host: InteractiveHarness;
	pi: ExtensionAPI;
	ui: ExtensionContext["ui"];
	open(): Transcript;
	main(): string[];
}

async function open(factories: ((pi: ExtensionAPI) => void)[] = [], settings = {}): Promise<Scene> {
	const scratch = makeOwnedTempDir("painter-host-");
	cleanups.push(scratch.remove);
	const cwd = join(scratch.dir, "repo");
	mkdirSync(cwd);
	for (const name of ["a.txt", "b.txt"]) writeFileSync(join(cwd, name), "alpha\nbeta\n");
	const scene = {} as Scene;
	const host = await createInteractiveHarness({
		cwd,
		columns: WIDTH,
		rows: 50,
		initialActiveToolNames: [
			"bash",
			"read",
			"edit",
			"write",
			"grep",
			"find",
			"ls",
			"gated",
			"slow",
			"bare",
			"drawn",
			"blank",
		],
		settings: { terminal: { showImages: false }, ...settings },
		extensionFactories: [
			(pi) => {
				scene.pi = pi;
				pi.on("session_start", (_event, ctx) => {
					scene.ui = ctx.ui;
				});
			},
			...factories,
		],
	});
	cleanups.push(() => host.dispose());
	scene.host = host;
	scene.open = () => {
		const painter = openTranscript({ session: host.harness.session, tui: host.tui, host: scene.pi });
		cleanups.push(() => painter.dispose());
		return painter;
	};
	let chat: Component | undefined;
	scene.main = () => {
		// Found once: after a compaction it may hold no row the search recognises.
		chat ??= chatOf(host);
		return stable(chat.render(WIDTH));
	};
	return scene;
}

const calls = (...blocks: Parameters<typeof fauxAssistantMessage>[0] & unknown[]) =>
	fauxAssistantMessage(blocks, { stopReason: "toolUse" });

const RUN = [
	calls(
		fauxThinking("**Plan**"),
		fauxText("Reading"),
		fauxToolCall("read", { path: "a.txt" }),
		fauxToolCall("bash", { command: "echo one; echo two" }),
	),
	calls(fauxToolCall("read", { path: "missing" })),
	calls(fauxToolCall("edit", { path: "a.txt", edits: [{ oldText: "alpha", newText: "gamma" }] })),
	fauxAssistantMessage("Done"),
];

it("paints replayed and live user, assistant and tool rows as the main transcript does", async () => {
	const scene = await open();
	const live = scene.open();
	scene.host.harness.setResponses(RUN);
	await scene.host.submit("go");
	await scene.host.settle();
	for (const part of ["go", "Reading", "alpha", "gamma", "Done"]) expect(scene.main().join("\n")).toContain(part);
	expect(stable(live.render(WIDTH))).toEqual(scene.main());
	expect(stable(scene.open().render(WIDTH))).toEqual(scene.main());
});

/** Live from the start, replayed afterwards, and both against the main transcript. */
async function parity(drive: (scene: Scene) => Promise<void>, shown: string[], settings = {}, factories = extensions) {
	const scene = await open(factories, settings);
	const live = scene.open();
	await drive(scene);
	await scene.host.settle();
	for (const part of shown) expect(scene.main().join("\n")).toContain(part);
	return { scene, live: stable(live.render(WIDTH)), replay: stable(scene.open().render(WIDTH)) };
}

async function expectParity(...args: Parameters<typeof parity>) {
	const { scene, live, replay } = await parity(...args);
	expect(live).toEqual(scene.main());
	expect(replay).toEqual(scene.main());
}

const extensions = [
	(pi: ExtensionAPI) => {
		pi.registerEntryRenderer("card", (entry) => new Text(`CARD ${(entry.data as { n: number }).n}`, 1, 0));
		pi.registerEntryRenderer("silent", () => undefined);
		pi.registerEntryRenderer("broken", () => {
			throw new Error("entry boom");
		});
		pi.registerMessageRenderer("framed", (message) => new Text(`FRAMED ${message.content}`, 1, 0));
		pi.on("user_bash", () => ({
			result: { output: "shell-output\n", exitCode: 3, cancelled: false, truncated: true },
		}));
	},
];

async function prompt(
	scene: Scene,
	text: string,
	...responses: Parameters<Scene["host"]["harness"]["setResponses"]>[0]
) {
	scene.host.harness.setResponses(responses);
	await scene.host.submit(text);
	await scene.host.settle();
}

/** A built-in editor command, which Pi handles from raw input. */
async function command(scene: Scene, text: string, shown: string) {
	scene.host.input(text);
	scene.host.input("\r");
	await vi.waitFor(async () => {
		await scene.host.settle();
		expect(scene.host.viewport().join("\n")).toContain(shown);
	});
}

/** `main` is `replay` followed by nothing but the notice the main transcript adds itself. */
function expectNoticeOnly(main: string[], replay: string[], notice: string) {
	expect(main.slice(0, replay.length)).toEqual(replay);
	const rest = main.slice(replay.length).filter((line) => line.trim() !== "");
	expect(rest).toEqual([expect.stringContaining(notice)]);
}

it("paints a skill block", async () => {
	const skill = '<skill name="tidy" location="/skills/tidy.md">\nSweep the floor.\n</skill>';
	await expectParity(
		async (scene) => {
			await prompt(scene, skill, fauxAssistantMessage("ok"));
			await prompt(scene, `${skill}\n\nstart here`, fauxAssistantMessage("ok"));
		},
		["tidy", "start here"],
	);
});

it("paints custom messages and custom entries, shown, hidden and throwing", async () => {
	await expectParity(
		async (scene) => {
			scene.pi.appendEntry("card", { n: 1 });
			await prompt(scene, "go", fauxAssistantMessage("ok"));
			scene.pi.sendMessage({ customType: "note", content: "plain note", display: true });
			scene.pi.sendMessage({ customType: "framed", content: "framed note", display: true });
			scene.pi.sendMessage({ customType: "note", content: "hidden note", display: false });
			for (const type of ["silent", "broken", "unknown"]) scene.pi.appendEntry(type, {});
			scene.pi.appendEntry("card", { n: 2 });
		},
		["CARD 1", "plain note", "FRAMED framed note", "entry boom", "CARD 2"],
	);
});

it.each([
	["a failed turn", "error", "provider fell over", "provider fell over"],
	["an aborted turn", "aborted", undefined, "Operation aborted"],
	["a turn cut at the length limit", "length", undefined, "Partial"],
] as const)("paints %s", async (_name, stopReason, errorMessage, shown) => {
	await expectParity(
		async (scene) => {
			const failed = fauxAssistantMessage([fauxText("Partial"), fauxToolCall("read", { path: "a.txt" })], {
				stopReason,
				...(errorMessage && { errorMessage }),
			});
			await prompt(scene, "go", failed, fauxAssistantMessage("after"));
			await prompt(scene, "again", fauxAssistantMessage(fauxText("Only text"), { stopReason, errorMessage }));
		},
		[shown],
	);
});

it("paints hidden thinking, no outer padding and a narrower code indent from the parent's settings", async () => {
	await expectParity(
		async (scene) => {
			await prompt(
				scene,
				"go",
				calls(fauxThinking("secret"), fauxToolCall("read", { path: "a.txt" })),
				fauxAssistantMessage("```\ncode\n```"),
			);
		},
		["Thinking...", "code"],
		{ hideThinkingBlock: true, outputPad: 0, markdown: { codeBlockIndent: "      " } },
	);
});

it("replays a user shell command", async () => {
	const { scene, replay } = await parity(
		async (scene) => {
			await prompt(scene, "go", fauxAssistantMessage("ok"));
			await command(scene, "!make noise", "shell-output");
			await command(scene, "!!make more", "make more");
		},
		["shell-output"],
	);
	expect(replay).toEqual(scene.main());
});

it("paints a compaction where the running main transcript puts it, and first when replayed", async () => {
	const scene = await open(extensions, { compaction: { enabled: false, keepRecentTokens: 1 } });
	const live = scene.open();
	await prompt(scene, "one", fauxAssistantMessage("first answer"));
	await prompt(scene, "two", fauxAssistantMessage("second answer"));
	scene.host.harness.setResponses([fauxAssistantMessage("SUMMARY"), fauxAssistantMessage("SUMMARY")]);
	scene.main();
	await command(scene, "/compact", "[compaction]");
	expect(scene.main().join("\n")).toContain("[compaction]");
	expect(stable(live.render(WIDTH))).toEqual(scene.main());
	const replay = stable(scene.open().render(WIDTH));
	await command(scene, "/reload", "Reloaded");
	expectNoticeOnly(scene.main(), replay, "Reloaded");
});

it("paints a branch summary after moving in the tree", async () => {
	let target = "";
	const move = (pi: ExtensionAPI) => {
		pi.registerCommand("back", {
			handler: async (_args, ctx) => {
				await ctx.navigateTree(target, { summarize: true });
			},
		});
	};
	const scene = await open([...extensions, move]);
	await prompt(scene, "one", fauxAssistantMessage("first answer"));
	target = scene.host.harness.session.sessionManager.getLeafId() as string;
	await prompt(scene, "two", fauxAssistantMessage("second answer"));
	scene.host.harness.setResponses([fauxAssistantMessage("BRANCH NOTES")]);
	await scene.host.submit("/back");
	await scene.host.settle();
	expect(scene.main().join("\n")).toContain("[branch]");
	const replay = stable(scene.open().render(WIDTH));
	expectNoticeOnly(scene.main(), replay, "Navigated");
});

it.each([
	["cancelled", "Compaction cancelled", (): { cancel?: boolean } | undefined => ({ cancel: true }), []],
	[
		"failed",
		"summary model broke",
		(): { cancel?: boolean } | undefined => undefined,
		[fauxAssistantMessage("", { stopReason: "error", errorMessage: "summary model broke" })],
	],
] as const)("paints a %s compaction", async (_name, shown, before, responses) => {
	const hook = (pi: ExtensionAPI) => {
		pi.on("session_before_compact", before);
	};
	const scene = await open([hook], { compaction: { enabled: false, keepRecentTokens: 1 }, retry: { enabled: false } });
	const live = scene.open();
	await prompt(scene, "one", fauxAssistantMessage("first answer"));
	await prompt(scene, "two", fauxAssistantMessage("second answer"));
	scene.host.harness.setResponses([...responses, ...responses]);
	await command(scene, "/compact", shown);
	expect(stable(live.render(WIDTH))).toEqual(scene.main());
});

it("paints what an extension appends during a compaction above the summary", async () => {
	const hook = (pi: ExtensionAPI) => {
		pi.on("session_compact", () => pi.appendEntry("card", { n: 9 }));
	};
	const scene = await open([...extensions, hook], { compaction: { enabled: false, keepRecentTokens: 1 } });
	const live = scene.open();
	await prompt(scene, "one", fauxAssistantMessage("first answer"));
	await prompt(scene, "two", fauxAssistantMessage("second answer"));
	scene.host.harness.setResponses([fauxAssistantMessage("SUMMARY"), fauxAssistantMessage("SUMMARY")]);
	scene.main();
	await command(scene, "/compact", "[compaction]");
	expect(scene.main().join("\n")).toContain("CARD 9");
	expect(stable(live.render(WIDTH))).toEqual(scene.main());
});

it.each([
	["cancelled", "Auto-compaction cancelled", true],
	["failed", "summary model broke", false],
])("paints an automatic compaction that %s", async (_name, shown, cancel) => {
	const hook = (pi: ExtensionAPI) => {
		pi.on("session_before_compact", () => (cancel ? { cancel: true } : undefined));
	};
	// A reserve above the context window compacts after the answer.
	const compaction = { enabled: true, reserveTokens: 10_000_000, keepRecentTokens: 1 };
	const scene = await open([hook], { compaction, retry: { enabled: false } });
	const live = scene.open();
	const broke = fauxAssistantMessage("", { stopReason: "error", errorMessage: "summary model broke" });
	await prompt(scene, "one", fauxAssistantMessage("first answer"), broke, broke);
	await prompt(scene, "two", fauxAssistantMessage("second answer"), broke, broke);
	expect(scene.main().join("\n")).toContain(shown);
	expect(stable(live.render(WIDTH))).toEqual(scene.main());
});

it("paints the line left while a summary is retried", async () => {
	const settings = {
		compaction: { enabled: false, keepRecentTokens: 1 },
		retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
	};
	const scene = await open([], settings);
	const live = scene.open();
	await prompt(scene, "one", fauxAssistantMessage("first answer"));
	await prompt(scene, "two", fauxAssistantMessage("second answer"));
	const overloaded = fauxAssistantMessage("", { stopReason: "error", errorMessage: "529 overloaded_error" });
	scene.host.harness.setResponses([overloaded, overloaded, overloaded, overloaded]);
	const events: string[] = [];
	scene.host.harness.session.subscribe((event) => events.push(event.type));
	scene.main();
	await command(scene, "/compact", "Compaction failed");
	expect(events).toContain("summarization_retry_scheduled");
	expect(stable(live.render(WIDTH))).toEqual(scene.main());
});

it("paints the line left when retries run out", async () => {
	const overloaded = fauxAssistantMessage("", { stopReason: "error", errorMessage: "529 overloaded_error" });
	const { scene, live } = await parity(
		async (scene) => {
			await prompt(scene, "go", overloaded, overloaded);
		},
		["Retry failed after 1 attempts"],
		{ retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
	);
	// The line is never saved, so only a painter that was open has it.
	expect(live).toEqual(scene.main());
});

it("paints a custom entry appended while a message streams", async () => {
	const scene = await open(extensions);
	const live = scene.open();
	let appended = false;
	scene.host.harness.session.subscribe((event) => {
		if (event.type !== "message_update" || appended) return;
		appended = true;
		scene.pi.appendEntry("card", { n: 7 });
	});
	await prompt(scene, "go", fauxAssistantMessage("streamed answer"));
	expect(scene.main().join("\n")).toContain("CARD 7");
	expect(stable(live.render(WIDTH))).toEqual(scene.main());
});

/** A tool with no renderers of its own, which answers with `text`, or with no content at all. */
function bare(pi: ExtensionAPI) {
	pi.registerTool({
		name: "bare",
		label: "bare",
		description: "bare",
		parameters: Type.Object({ text: Type.Optional(Type.String()) }),
		execute: async (_id, { text }) => ({
			content: text === undefined ? [] : [{ type: "text" as const, text }],
			details: {},
		}),
	});
}

const BARE_RESULTS = [
	["no content", {}],
	["an empty text", { text: "" }],
	["only whitespace", { text: "  \n\t " }],
	["tabs", { text: "a\tb\n\tc" }],
] as const;

describe.each([
	["native", [bare]],
	["grouped", [registerCompactTools, bare]],
])("a tool with no result renderer, %s", (_mode, factories) => {
	it.each(
		BARE_RESULTS.flatMap(([name, args]) => [[name, "alone", args, 1] as const, [name, "in a run", args, 3] as const]),
	)("paints %s %s as the main transcript does", async (_name, _place, args, calling) => {
		const scene = await open(factories);
		const live = scene.open();
		const batch = Array.from({ length: calling }, () => fauxToolCall("bare", args));
		await prompt(scene, "go", calls(...batch), fauxAssistantMessage("Done"));
		const replay = scene.open();
		for (const painter of [live, replay]) expect(stable(painter.render(WIDTH))).toEqual(scene.main());
		scene.host.input("\x0f");
		await scene.host.settle();
		for (const painter of [live, replay]) {
			painter.toggleExpanded();
			expectNoticeOnly(scene.main(), stable(painter.render(WIDTH)), "Tool output: expanded");
		}
	});
});

it.each([1, 3])("caps each long grouped result of %i calls to a tool with no result renderer", async (calling) => {
	const scene = await open([registerCompactTools, bare]);
	const live = scene.open();
	const batch = Array.from({ length: calling }, () => fauxToolCall("bare", { text: `${"x".repeat(17_000)}TAIL` }));
	await prompt(scene, "go", calls(...batch), fauxAssistantMessage("Done"));
	live.toggleExpanded();
	// A repaint gets the same cut result, so grouping does not take it for a new one.
	live.invalidate();
	const shown = stripTerminalSequences(live.render(WIDTH).join("\n"));
	expect(shown).not.toContain("TAIL");
	expect(shown.match(/truncated, 1004 more/g)).toHaveLength(calling);
});

/** 2000 lines of 20 characters, well over the cap, each naming its call. */
const longResult = (call: number) =>
	Array.from({ length: 2000 }, (_, line) => `c${call} line ${String(line).padStart(4, "0")} ......`).join("\n");

/** How a long-answering tool draws its result: itself, not at all, or with a renderer that draws nothing. */
type Draws = "drawn" | "bare" | "blank";

function long(name: Draws, answer = longResult) {
	return (pi: ExtensionAPI) => {
		pi.registerTool({
			name,
			label: name,
			description: name,
			parameters: Type.Object({ call: Type.Number() }),
			execute: async (_id, { call }) => ({ content: [{ type: "text" as const, text: answer(call) }], details: {} }),
			...(name !== "bare" && {
				renderResult: (result: { content: { type: string; text?: string }[] }) =>
					new Text(name === "blank" ? "" : result.content.map((part) => part.text ?? "").join(""), 0, 0),
			}),
		});
	};
}

type Clickable = Pick<Transcript, "render" | "handleMouse">;

/** Click the first painted line that `matches`, after the `skip` earlier ones. */
function click(view: Clickable, matches: RegExp, skip = 0) {
	const lines = view.render(WIDTH).map((line) => stripTerminalSequences(line));
	const rows = lines.flatMap((line, row) => (matches.test(line) ? [row] : []));
	const y = rows[skip] as number;
	expect(y, `${matches} in:\n${lines.slice(0, 40).join("\n")}`).toBeDefined();
	const at = { type: "click", button: "left", x: 4, y, screenX: 4, screenY: y, width: WIDTH, height: lines.length };
	view.handleMouse(at as never);
}

const painted = (view: Clickable) => view.render(WIDTH).map((line) => stripTerminalSequences(line));

/** A run of three long results in a grouped session. */
async function longRun(name: Draws, answer?: (call: number) => string) {
	const scene = await open([registerCompactTools, long(name, answer)]);
	const painter = scene.open();
	const batch = [1, 2, 3].map((call) => fauxToolCall(name, { call }));
	await prompt(scene, "go", calls(...batch), fauxAssistantMessage("Done"));
	return { scene, painter };
}

/** Open the run, then the body of its second call, and return that body's lines. */
function openSecondBody(view: Clickable, name: Draws): string[] {
	click(view, new RegExp(name));
	click(view, /▸/, 1);
	const shown = painted(view);
	expect(shown.join("\n")).toContain("▾");
	const body = shown.filter((line) => line.includes("c2 line"));
	expect(body.length).toBeGreaterThan(100);
	return body;
}

// Each drawn line stands for at least 20 characters of the result.
it.each(["drawn", "bare", "blank"] as const)("caps a %s result's body opened by clicking", async (name) => {
	const { painter } = await longRun(name);
	const body = openSecondBody(painter, name);
	expect(body.length * 20).toBeLessThanOrEqual(16_000);
	expect(painted(painter).join("\n")).toContain("... (truncated,");
});

it("caps the expanded row of a result whose renderer draws nothing", async () => {
	const scene = await open([registerCompactTools, long("blank")]);
	const painter = scene.open();
	await prompt(scene, "go", calls(fauxToolCall("blank", { call: 1 })), fauxAssistantMessage("Done"));
	painter.toggleExpanded();
	painter.invalidate();
	expect(
		painted(painter)
			.join("\n")
			.match(/truncated, /g),
	).toHaveLength(1);
});

it("closes an opened body which the cap leaves only a few lines of", async () => {
	const { painter } = await longRun("bare", (call) => `c${call} ${"y".repeat(17_000)}\n${longResult(call)}`);
	click(painter, /bare/);
	const closed = painted(painter);
	// The closed preview already counts what the whole result has over the cap.
	const note = /truncated, 41003 more/g;
	expect(closed.join("\n").match(note)).toHaveLength(3);
	click(painter, /▸/, 1);
	expect(painted(painter).join("\n").match(note)).toHaveLength(3);
	click(painter, /▾ ✓/);
	expect(painted(painter)).toEqual(closed);
});

it.each(["bare", "blank"] as const)(
	"draws the whole %s body in the main transcript after the same clicks",
	async (name) => {
		const { scene } = await longRun(name);
		scene.main();
		const chat = chatOf(scene.host) as Component & Clickable;
		expect(openSecondBody(chat, name)).toHaveLength(2000);
	},
);

it.each(["drawn", "bare", "blank"] as const)(
	"previews and counts an opened %s run as the main transcript does",
	async (name) => {
		// Under the cap per preview, but far over it in all: the counts are of the full result.
		const { scene, painter } = await longRun(name);
		scene.main();
		const chat = chatOf(scene.host) as Component & Clickable;
		click(chat, new RegExp(name));
		click(painter, new RegExp(name));
		expect(painted(chat).join("\n")).toContain("1996 more lines");
		expect(stable(painter.render(WIDTH))).toEqual(scene.main());
	},
);

it("keeps the partial answer when a run throws mid-stream", async () => {
	const scene = await open();
	const throughout = scene.open();
	let midway: Transcript | undefined;
	let atFailure: Transcript | undefined;
	const session = scene.host.harness.session;
	session.subscribe((event) => {
		if (event.type === "message_start" && event.message.role === "assistant" && event.message.errorMessage) {
			// A painter opened now draws the message from the state, then also receives this event.
			expect(session.state.streamingMessage).toBe(event.message);
			atFailure = scene.open();
		}
		if (midway || event.type !== "message_update" || event.message.role !== "assistant") return;
		if (!event.message.content.some((part) => part.type === "toolCall")) return;
		midway = scene.open();
		// Pi calls listeners unguarded, so this fails the run.
		throw new Error("stream broke");
	});
	await prompt(scene, "go", calls(fauxText("Partial answer"), fauxToolCall("read", { path: "a.txt" })));
	for (const part of ["Partial answer", "read a.txt", "stream broke"]) {
		expect(stripTerminalSequences(scene.main().join("\n"))).toContain(part);
	}
	expect(stable(throughout.render(WIDTH))).toEqual(scene.main());
	expect(stable((midway as Transcript).render(WIDTH))).toEqual(scene.main());
	// The partial answer was never saved, so this one has the failure message only, and only once.
	expect(
		stripTerminalSequences((atFailure as Transcript).render(WIDTH).join("\n")).match(/Error: stream/g),
	).toHaveLength(1);
});

it("ends with the same rows when opened at any event of a run", async () => {
	const gate = { release: () => {}, waiting: deferred<void>() };
	const gated = (pi: ExtensionAPI) => {
		pi.registerTool({
			name: "gated",
			label: "gated",
			description: "gated",
			parameters: Type.Object({}),
			execute: (_id, _params, _signal, onUpdate) =>
				new Promise((resolve) => {
					onUpdate?.({ content: [{ type: "text", text: "partial" }], details: {} });
					gate.release = () => resolve({ content: [{ type: "text", text: "ok" }], details: {} });
					gate.waiting.resolve();
				}),
		});
	};
	const scene = await open([...extensions, gated]);
	const painters = new Map<string, Transcript>();
	let count = 0;
	scene.host.harness.session.subscribe((event) => {
		const at = `${count++}:${event.type}`;
		painters.set(at, scene.open());
		queueMicrotask(() => painters.set(`${at}:micro`, scene.open()));
	});
	scene.host.harness.setResponses([
		calls(
			fauxThinking("**Plan**"),
			fauxText("Reading"),
			fauxToolCall("read", { path: "a.txt" }),
			fauxToolCall("gated", {}),
		),
		calls(fauxToolCall("read", { path: "missing" })),
		fauxAssistantMessage("Done"),
	]);
	const running = scene.host.submit("go");
	await gate.waiting.promise;
	painters.set("half-finished batch", scene.open());
	gate.release();
	await running;
	await scene.host.settle();
	scene.pi.sendMessage({ customType: "note", content: "late note", display: true });
	scene.pi.appendEntry("card", { n: 3 });
	await scene.host.settle();
	expect(painters.size).toBeGreaterThan(40);
	const main = JSON.stringify(scene.main());
	const differ = [...painters].filter(([, p]) => JSON.stringify(stable(p.render(WIDTH))) !== main).map(([at]) => at);
	expect(differ).toEqual([]);
});
