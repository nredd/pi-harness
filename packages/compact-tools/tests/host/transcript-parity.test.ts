/**
 * The painter with real grouped rows against what stock `InteractiveMode` paints for the same
 * session: raw ANSI and blank lines. Only durations and random image IDs are normalized.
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
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { Type } from "@sinclair/typebox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import registerCompactTools from "../../src/index.ts";
import { openTranscript, type Transcript } from "../../src/transcript.ts";

const WIDTH = 100;
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpMIQAAAABJRU5ErkJggg==";
type ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
const cleanups: (() => unknown)[] = [];

beforeEach(() => {
	// An inherited config path would change the grouping rules under test.
	vi.stubEnv("PI_COMPACT_TOOLS_CONFIG", "");
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
});

/** The only two normalizations: running times and durations, and random Kitty image IDs. */
function stable(lines: readonly string[]): string[] {
	return lines.map((line) => line.replace(/\d[\d.]*(ms|s)\b/g, "T").replace(/,i=\d+/g, ",i=N"));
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

interface SceneOptions {
	/** Extensions that load before compact-tools. */
	before?: ((pi: ExtensionAPI) => void)[];
	after?: ((pi: ExtensionAPI) => void)[];
	settings?: Record<string, unknown>;
}

async function openScene({ before = [], after = [], settings = {} }: SceneOptions = {}) {
	const scratch = makeOwnedTempDir("parity-");
	cleanups.push(scratch.remove);
	const cwd = join(scratch.dir, "repo");
	mkdirSync(cwd);
	for (const name of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(cwd, name), "alpha\nbeta\n");
	let pi: ExtensionAPI | undefined;
	let ui: ExtensionContext["ui"] | undefined;
	const host = await createInteractiveHarness({
		cwd,
		columns: WIDTH,
		rows: 50,
		initialActiveToolNames: ["bash", "read", "edit", "write", "grep", "find", "ls", "plain", "picture"],
		settings: { terminal: { showImages: false }, ...settings },
		extensionFactories: [
			...before,
			registerCompactTools,
			(api) => {
				pi = api;
				api.on("session_start", (_event, ctx) => {
					ui = ctx.ui;
				});
			},
			...after,
		],
	});
	cleanups.push(() => host.dispose());
	const open = (): Transcript => {
		const painter = openTranscript({ session: host.harness.session, tui: host.tui, host: pi as ExtensionAPI });
		cleanups.push(() => painter.dispose());
		return painter;
	};
	let chat: Component | undefined;
	const main = (): string[] => {
		// Found once: after a compaction it may hold no row the search recognises.
		chat ??= chatOf(host);
		const lines = stable(chat.render(WIDTH));
		// Expanding the main chat appends a status line of its own, under a spacer.
		const status = lines.findIndex((line) => line.includes("Tool output: "));
		if (status >= 0) lines.splice(status - 1, 2);
		return lines;
	};
	const expandMain = async (expanded: boolean): Promise<void> => {
		(ui as ExtensionContext["ui"]).setToolsExpanded(expanded);
		await host.settle();
	};
	const run = async (
		text: string,
		...responses: Parameters<InteractiveHarness["harness"]["setResponses"]>[0]
	): Promise<void> => {
		host.harness.setResponses(responses);
		await host.submit(text);
		await host.settle();
	};
	return { host, open, main, expandMain, run, pi: () => pi as ExtensionAPI };
}

type Scene = Awaited<ReturnType<typeof openScene>>;

const rows = (painter: Transcript): string[] => stable(painter.render(WIDTH));
const text = (lines: readonly string[]): string => lines.map((line) => stripTerminalSequences(line)).join("\n");

const calls = (...blocks: Parameters<typeof fauxAssistantMessage>[0] & unknown[]) =>
	fauxAssistantMessage(blocks, { stopReason: "toolUse" });
const read = (path: string) => fauxToolCall("read", { path });

/** Runs that group across turns, and everything that splits or leaves a run in a plain session. */
const RUN = [
	calls(fauxThinking("**Plan**"), fauxText("Reading"), read("a.txt"), read("b.txt")),
	calls(fauxThinking("**More**"), fauxToolCall("grep", { pattern: "alpha" }), fauxToolCall("ls", {})),
	calls(read("missing"), read("a.txt"), fauxToolCall("bash", { command: "echo one; echo two" })),
	calls(fauxText("Editing"), fauxToolCall("write", { path: "new.txt", content: "one\ntwo\nthree\nfour\nfive\nsix\n" })),
	calls(read("b.txt")),
	fauxAssistantMessage("Done"),
];

it.each([
	["hidden", true],
	["shown", false],
])("paints grouped runs as the main chat does, live and replayed, thinking %s", async (_name, hide) => {
	const scene = await openScene({ settings: { hideThinkingBlock: hide } });
	const live = scene.open();
	await scene.run("go", ...RUN);
	const replay = scene.open();
	await scene.host.settle();
	expect(text(scene.main())).toMatch(/● (Read|Wrote|Searched)/);
	expect(rows(live)).toEqual(scene.main());
	expect(rows(replay)).toEqual(scene.main());
	await scene.expandMain(true);
	live.toggleExpanded();
	replay.toggleExpanded();
	await scene.host.settle();
	expect(text(scene.main())).toContain("▾");
	expect(rows(live)).toEqual(scene.main());
	expect(rows(replay)).toEqual(scene.main());
});

/** Both painted forms of the main chat against painters that are already open, then collapsed again. */
async function expectParity(scene: Scene, painters: Record<string, Transcript>): Promise<void> {
	for (const expanded of [false, true, false]) {
		if (expanded) {
			await scene.expandMain(true);
			for (const painter of Object.values(painters)) painter.toggleExpanded();
		}
		await scene.host.settle();
		let main = scene.main();
		const hint = main.findIndex((line) => line.includes("use /bug to send a report"));
		if (hint >= 0) {
			for (const painter of Object.values(painters)) expect(text(rows(painter))).not.toContain("use /bug");
			main = main.filter((_line, index) => index !== hint);
		}
		for (const [name, painter] of Object.entries(painters)) {
			expect(rows(painter), `${name}, ${expanded ? "expanded" : "collapsed"}`).toEqual(main);
		}
		if (expanded) {
			await scene.expandMain(false);
			for (const painter of Object.values(painters)) painter.toggleExpanded();
		}
	}
}

const extensions = [
	(pi: ExtensionAPI) => {
		pi.registerEntryRenderer("card", (entry) => new Text(`CARD ${(entry.data as { n: number }).n}`, 1, 0));
		pi.registerEntryRenderer("silent", () => undefined);
		pi.registerMessageRenderer("framed", (message) => new Text(`FRAMED ${message.content}`, 1, 0));
		pi.on("user_bash", () => ({
			result: { output: "shell-output\n", exitCode: 0, cancelled: false, truncated: false },
		}));
		const add = (name: string, content: ToolContent[]) =>
			pi.registerTool({
				name,
				label: name,
				description: name,
				parameters: Type.Object({}),
				execute: async () => ({ content, details: {} }),
			});
		add("plain", [{ type: "text", text: "plain result" }]);
		add("picture", [{ type: "image", data: PIXEL, mimeType: "image/png" }]);
	},
];

/** A built-in editor command, which Pi handles from raw input. */
async function command(scene: Scene, line: string, shown: string): Promise<void> {
	scene.host.input(line);
	scene.host.input("\r");
	await vi.waitFor(async () => {
		await scene.host.settle();
		expect(scene.host.viewport().join("\n")).toContain(shown);
	});
}

const SKILL = '<skill name="tidy" location="/skills/tidy.md">\nSweep the floor.\n</skill>';

const SPLITS: [string, (scene: Scene) => Promise<void>, string[]][] = [
	[
		"a custom entry and displayed and hidden custom messages",
		async (scene) => {
			await scene.run("go", calls(read("a.txt")), calls(read("b.txt")), fauxAssistantMessage([]));
			scene.pi().appendEntry("card", { n: 1 });
			scene.pi().appendEntry("silent", {});
			await scene.run("again", calls(read("a.txt")), calls(read("b.txt")), fauxAssistantMessage([]));
			scene.pi().sendMessage({ customType: "note", content: "hidden note", display: false });
			await scene.run("more", calls(read("a.txt")), fauxAssistantMessage([]));
			scene.pi().sendMessage({ customType: "framed", content: "framed note", display: true });
			await scene.run("last", calls(read("c.txt")), fauxAssistantMessage([]));
		},
		["CARD 1", "FRAMED framed note"],
	],
	[
		"a skill block",
		async (scene) => {
			await scene.run(SKILL, calls(read("a.txt"), read("b.txt")), fauxAssistantMessage("ok"));
		},
		["tidy"],
	],
	[
		"failed calls",
		async (scene) => {
			await scene.run(
				"go",
				calls(read("a.txt"), read("b.txt")),
				calls(read("missing"), read("c.txt"), read("a.txt")),
				fauxAssistantMessage("Done"),
			);
		},
		["read missing"],
	],
	...(["error", "aborted", "length"] as const).map((stopReason): (typeof SPLITS)[number] => [
		`a turn that stopped with ${stopReason}`,
		async (scene) => {
			const stopped = fauxAssistantMessage([read("c.txt")], { stopReason, errorMessage: "provider fell over" });
			await scene.run("go", calls(read("a.txt"), read("b.txt")), stopped, fauxAssistantMessage("after"));
			await scene.run("again", calls(read("a.txt")), calls(read("b.txt")), fauxAssistantMessage("after"));
		},
		stopReason === "error" ? ["use /bug"] : ["after"],
	]),
];

it.each(SPLITS)("splits grouped runs as the main chat does at %s", async (_name, drive, shown) => {
	const scene = await openScene({ after: extensions });
	const live = scene.open();
	await drive(scene);
	for (const part of shown) expect(text(scene.main())).toContain(part);
	const painters = { live, replayed: scene.open() };
	await expectParity(scene, painters);
	await command(scene, "/reload", "Reloaded");
	const replayed = scene.open();
	await scene.host.settle();
	// The reload notice is the main transcript's own, below the rows, and so is the `/bug` hint.
	const reloaded = scene.main().filter((line) => !line.includes("use /bug to send a report"));
	expect(rows(replayed)).toEqual(reloaded.slice(0, rows(replayed).length));
});

it("replays a user shell command between runs", async () => {
	const scene = await openScene({ after: extensions });
	await scene.run("go", calls(read("a.txt"), read("b.txt")), fauxAssistantMessage([]));
	await command(scene, "!make noise", "shell-output");
	await scene.run("again", calls(read("a.txt"), read("b.txt")), fauxAssistantMessage("Done"));
	await expectParity(scene, { replayed: scene.open() });
});

/**
 * MISMATCH, pending a source fix: a replayed painter draws the word diff of a grouped `edit` that
 * heads its run with reverse video, which the main chat does not. Turn into `it` once fixed.
 */
it.fails("paints the grouped edit body of a replay as the main chat does", async () => {
	const scene = await openScene();
	await scene.run(
		"go",
		calls(fauxToolCall("edit", { path: "a.txt", edits: [{ oldText: "alpha", newText: "gamma" }] }), read("b.txt")),
		fauxAssistantMessage("Done"),
	);
	await expectParity(scene, { replayed: scene.open() });
});

/**
 * MISMATCH, pending a source fix: the painter gives a tool that has no result renderer one of its
 * own, so an expanded row draws its text and images differently. Turn into `it` once fixed.
 */
it.fails("paints the expanded result of a tool without a renderer as the main chat does", async () => {
	const scene = await openScene({ after: extensions });
	await scene.run("go", calls(fauxToolCall("plain", {}), fauxToolCall("picture", {})), fauxAssistantMessage("Done"));
	await expectParity(scene, { replayed: scene.open() });
});

it("paints another tool and an image result that stay collapsed as the main chat does", async () => {
	const scene = await openScene({ after: extensions });
	const live = scene.open();
	await scene.run(
		"go",
		calls(read("a.txt"), fauxToolCall("picture", {}), read("b.txt")),
		calls(fauxToolCall("plain", {}), read("c.txt")),
		fauxAssistantMessage("Done"),
	);
	const replayed = scene.open();
	await scene.host.settle();
	expect(text(scene.main())).toContain("Used picture");
	expect(rows(live)).toEqual(scene.main());
	expect(rows(replayed)).toEqual(scene.main());
});
