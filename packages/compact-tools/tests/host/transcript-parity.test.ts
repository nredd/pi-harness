/**
 * The painter with real grouped rows against what stock `InteractiveMode` paints for the same
 * session: raw ANSI and blank lines. Only durations and random image IDs are normalized. Lines that
 * only the main transcript has are taken out before comparing: its status line after an expand or
 * collapse, and the `/bug` hint, which is a known difference. Each known difference in the
 * `compact-tools` README that changes rows has a case that fails if it disappears.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createEventBus, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	resetCapabilitiesCache,
	setCapabilities,
	stripTerminalSequences,
	Text,
} from "@earendil-works/pi-tui";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { createHarness, fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { chatOf, createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { Type } from "@sinclair/typebox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import registerCompactTools from "../../src/index.ts";
import { BLOCK_ROWS_QUERY_EVENT, isBlockRowsQuery } from "../../src/row.ts";
import { openTranscript, type Transcript } from "../../src/transcript.ts";
import { calls, click, command, expectNoticeOnly, type View, WIDTH } from "./helpers.ts";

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

const SGR = String.raw`(?:\x1b\[[\d;]*m)*`;
const DURATION = String.raw`(?:\d+m )?\d[\d.]*(?:ms|s)\b`;
/** A duration with its separator, which a run faster than 1ms does not have at all. */
const DURATION_SEGMENT = new RegExp(`${SGR} · ${SGR}${DURATION}${SGR}`, "g");
const ANY_DURATION = new RegExp(DURATION, "g");
const TRAILING_SGR = new RegExp(`(?=${SGR}$)`);
const PADDING = new RegExp(` +(?=${SGR}$)`);

/**
 * The only two normalizations. Running times and durations: a ` · 1.2s` segment goes and its width
 * returns to the row's padding, so the row reads as one without a duration. Any other duration
 * reads `T`, and that row loses its padding, which the duration's width changes. Random Kitty
 * image IDs.
 */
function stable(lines: readonly string[]): string[] {
	return lines.map((line) => {
		let removed = 0;
		const untimed = line.replace(DURATION_SEGMENT, (segment) => {
			removed += stripTerminalSequences(segment).length;
			return "";
		});
		const padded = untimed.replace(TRAILING_SGR, " ".repeat(removed));
		const timed = padded.replace(ANY_DURATION, "T").replace(/,i=\d+/g, ",i=N");
		return timed.includes("T") && timed !== padded ? timed.replace(PADDING, "") : timed;
	});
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
		initialActiveToolNames: [
			"bash",
			"read",
			"edit",
			"write",
			"grep",
			"find",
			"ls",
			"plain",
			"picture",
			"patch",
			"apply",
			"Agent",
			"gated",
			"counted",
			"bare",
			"blank",
		],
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
	/** The main chat's rows as painted, durations included. */
	const painted = (): string[] => {
		// Found once: after a compaction it may hold no row the search recognises.
		chat ??= chatOf(host.tui);
		const lines = [...chat.render(WIDTH)];
		// Expanding the main chat appends a status line of its own, under a spacer.
		for (let at = lines.length - 1; at >= 0; at--) {
			if (lines[at]?.includes("Tool output: ")) lines.splice(at - 1, 2);
		}
		return lines;
	};
	const main = (): string[] => stable(painted());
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
	/** A painter that gets no grouping answer, so it draws native rows. */
	const openNative = (): Transcript => {
		const { getSettings } = pi as ExtensionAPI;
		const events = createEventBus();
		const painter = openTranscript({
			session: host.harness.session,
			tui: host.tui,
			host: { getSettings, events } as unknown as ExtensionAPI,
		});
		cleanups.push(() => painter.dispose());
		return painter;
	};
	const theme = () => (ui as ExtensionContext["ui"]).theme;
	return { host, open, openNative, main, painted, expandMain, run, theme, pi: () => pi as ExtensionAPI };
}

type Scene = Awaited<ReturnType<typeof openScene>>;

const rows = (painter: Transcript): string[] => stable(painter.render(WIDTH));
const text = (lines: readonly string[]): string => lines.map((line) => stripTerminalSequences(line)).join("\n");

/** Group headers, lone rows and the cards between them: where the runs of a transcript end. */
const outline = (lines: readonly string[]): string[] =>
	text(lines)
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => /^([●▸▾⎿✗✔]|CARD|FRAMED|Prose|Done|after|ok)/.test(line));

const read = (path: string) => fauxToolCall("read", { path });
const turnDone = () => fauxAssistantMessage("Done");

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

/** Tells compact-tools that `card` entries draw a row, as an extension with a card has to. */
const declareCard = (pi: ExtensionAPI) => {
	pi.events.on("pi-harness:entry-renderers:v1:query", (query) => {
		(query as { register(type: string, visible: () => boolean): void }).register("card", () => true);
	});
};

const extensions = [
	declareCard,
	(pi: ExtensionAPI) => {
		pi.registerEntryRenderer("card", (entry) => new Text(`CARD ${(entry.data as { n: number }).n}`, 1, 0));
		pi.registerEntryRenderer("silent", () => undefined);
		pi.registerMessageRenderer("framed", (message) => new Text(`FRAMED ${message.content}`, 1, 0));
		pi.on("user_bash", () => ({
			result: { output: "shell-output\n", exitCode: 0, cancelled: false, truncated: false },
		}));
		const add = (name: string, content: ToolContent[], details: object = {}) =>
			pi.registerTool({
				name,
				label: name,
				description: name,
				parameters: Type.Object({}),
				execute: async () => ({ content, details }),
			});
		add("plain", [{ type: "text", text: "plain result" }]);
		add("picture", [{ type: "image", data: PIXEL, mimeType: "image/png" }]);
		add("patch", [{ type: "text", text: "-old\n+new" }]);
		add("apply", [{ type: "text", text: "applied" }], { diff: "-1 before\n+1 after" });
	},
];

const SKILL = '<skill name="tidy" location="/skills/tidy.md">\nSweep the floor.\n</skill>';

/** Each with the outline of its runs, and whether the main chat alone adds the `/bug` hint. */
const SPLITS: [string, (scene: Scene) => Promise<void>, string[], boolean?][] = [
	[
		"custom entries, custom messages and prose inside one run",
		async (scene) => {
			// A response factory runs between two turns of the run, so no user message splits it.
			const after = (act: () => void, path: string) => () => {
				act();
				return calls(read(path));
			};
			const send = (customType: string, content: string, display: boolean) =>
				scene.pi().sendMessage({ customType, content, display }, { deliverAs: "steer" });
			await scene.run(
				"go",
				calls(read("a.txt")),
				after(() => scene.pi().appendEntry("silent", {}), "b.txt"),
				after(() => scene.pi().appendEntry("card", { n: 1 }), "c.txt"),
				after(() => send("note", "hidden note", false), "a.txt"),
				after(() => send("framed", "framed note", true), "b.txt"),
				calls(read("c.txt")),
				calls(fauxText("Prose"), read("a.txt")),
				calls(read("b.txt")),
				turnDone(),
			);
		},
		[
			"● Read 2 files (a.txt, +1)",
			"CARD 1",
			"● Read 3 files (c.txt, +2)",
			"FRAMED framed note",
			"● Read c.txt · 2 lines",
			"Prose",
			"● Read 2 files (a.txt, +1)",
			"Done",
		],
	],
	[
		"a skill block",
		async (scene) => {
			await scene.run(SKILL, calls(read("a.txt"), read("b.txt")), fauxAssistantMessage("ok"));
		},
		["● Read 2 files (a.txt, +1)", "ok"],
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
		["● Read 2 files (a.txt, +1)", "✗ read missing", "● Read 2 files (c.txt, +1)", "Done"],
	],
	...(["error", "aborted", "length"] as const).map((stopReason): (typeof SPLITS)[number] => [
		`a turn that stopped with ${stopReason}`,
		async (scene) => {
			const stopped = fauxAssistantMessage([read("c.txt")], { stopReason, errorMessage: "provider fell over" });
			await scene.run("go", calls(read("a.txt"), read("b.txt")), stopped, fauxAssistantMessage("after"));
			await scene.run("again", calls(read("a.txt")), calls(read("b.txt")), fauxAssistantMessage("after"));
		},
		// A response cut at the token limit is answered by another one in the same run.
		stopReason === "length"
			? ["● Read 2 files (a.txt, +1)", "✗ read c.txt", "after", "● Read 2 files (a.txt, +1)", "after"]
			: ["● Read 2 files (a.txt, +1)", "✗ read c.txt", "● Read 2 files (a.txt, +1)", "after"],
		stopReason === "error",
	]),
];

it.each(SPLITS)("splits grouped runs as the main chat does at %s", async (_name, drive, shape, bugHint = false) => {
	const scene = await openScene({ after: extensions });
	const live = scene.open();
	await drive(scene);
	// Known difference: an errored turn has the hint in the main chat only.
	if (bugHint) expect(text(scene.main())).toContain("use /bug to send a report");
	// Pinned, since a rule both sides share would change both alike. Error lines vary by path.
	expect(outline(scene.main()).filter((line) => !/^✗ (?!read )/.test(line))).toEqual(shape);
	const painters = { live, replayed: scene.open() };
	await expectParity(scene, painters);
	await command(scene, "/reload", "Reloaded");
	const replayed = scene.open();
	await scene.host.settle();
	// The reload notice is the main transcript's own, below the rows, and so is the `/bug` hint.
	const reloaded = scene.main().filter((line) => !line.includes("use /bug to send a report"));
	expectNoticeOnly(reloaded, rows(replayed), "Reloaded");
});

it("replays a user shell command between runs, which an open painter lacks until then", async () => {
	const scene = await openScene({ after: extensions });
	const live = scene.open();
	await scene.run("go", calls(read("a.txt"), read("b.txt")), fauxAssistantMessage([]));
	await command(scene, "!make noise", "shell-output");
	await scene.run("again", calls(read("a.txt"), read("b.txt")), fauxAssistantMessage("Done"));
	expect(text(rows(live))).not.toContain("shell-output");
	await expectParity(scene, { replayed: scene.open() });
});

/** The rows that differ, as `[main, painter]`, when both have the same number of rows. */
function differing(main: readonly string[], painted: readonly string[]): [string, string][] {
	expect(painted).toHaveLength(main.length);
	return main.flatMap((line, index) => (line === painted[index] ? [] : [[line, painted[index] as string]]));
}

/** The expanded main chat and an expanded replay of it. */
async function expandedPair(scene: Scene): Promise<[string[], string[]]> {
	const replayed = scene.open();
	await scene.expandMain(true);
	replayed.toggleExpanded();
	await scene.host.settle();
	return [scene.main(), rows(replayed)];
}

/** compact-tools draws these results itself, from text, images and a `details` diff. */
it.each([
	[
		"grouped",
		"-1 before",
		"-1 before",
		() => [calls(...["plain", "picture", "patch", "apply"].map((name) => fauxToolCall(name, {})))],
	],
	[
		"alone",
		"-old",
		"applied",
		() => ["plain", "picture", "patch", "apply"].map((name) => calls(fauxText(name), fauxToolCall(name, {}))),
	],
])(
	"paints results of tools without a renderer, %s, as the main chat does",
	async (_name, colored, applied, responses) => {
		const scene = await openScene({ after: extensions });
		const live = scene.open();
		await scene.run("go", ...responses(), turnDone());
		await expectParity(scene, { live, replayed: scene.open() });
		await scene.expandMain(true);
		await scene.host.settle();
		const theme = scene.theme();
		// Expanded, so that a parity of two empty or collapsed rows cannot pass.
		const main = scene.main().join("\n");
		expect(main).toContain("plain result");
		expect(main).toContain("[1 image]");
		expect(main).toContain(`${theme.getFgAnsi("toolDiffRemoved")}${colored}`);
		expect(text(scene.main())).toContain(applied);
	},
);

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

/** Known difference: the drawn session's own nested agents stay outside the groups. */
it("does not group a nested `Agent` row", async () => {
	const agent = (pi: ExtensionAPI) => {
		pi.events.on(BLOCK_ROWS_QUERY_EVENT, (query) => {
			if (isBlockRowsQuery(query)) query.register("Agent", () => true);
		});
		pi.registerTool({
			name: "Agent",
			label: "Agent",
			description: "Agent",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "done" }], details: {} }),
			renderShell: "self",
			renderCall: () => new Text("   ● Explore  scan", 0, 0),
			renderResult: () => new Text("", 0, 0),
		});
	};
	const scene = await openScene({ after: [agent] });
	// Opened before the run, so its rows show durations as the main chat's do.
	const live = scene.open();
	await scene.run("go", calls(read("a.txt")), calls(fauxToolCall("Agent", {})), calls(read("b.txt")), turnDone());
	const block = (lines: string[]) => {
		const all = lines.map((line) => stripTerminalSequences(line).trimEnd());
		return all.slice(
			all.findIndex((line) => line.includes("● Read")),
			all.indexOf(" Done"),
		);
	};
	expect(block(scene.main())).toEqual(["   ● Read a.txt", "   ● Explore  scan", "   ● Read b.txt", ""]);
	// Unjoined, each read is a lone row, which shows its line count instead of the run's duration.
	const own = ["   ● Read a.txt · 2 lines", "", "   ● Explore  scan", "", "   ● Read b.txt · 2 lines", ""];
	expect(block(rows(live))).toEqual(own);
});

/**
 * Known difference: compact-tools ignores such a resolver in the painter's compact rows. An
 * expanded lone row draws with the renderers under compact-tools, which are that resolver's.
 */
it("keeps compact rows where a resolver ahead of compact-tools answers in the main chat", async () => {
	const own = (pi: ExtensionAPI) => {
		pi.registerToolRenderer((name, next) =>
			name === "read"
				? { renderCall: () => new Text("OWN READ", 0, 0), renderResult: () => new Text("", 0, 0) }
				: next(),
		);
	};
	const scene = await openScene({ before: [own] });
	await scene.run("go", calls(read("a.txt")), turnDone());
	const replayed = scene.open();
	await scene.host.settle();
	expect(text(scene.main())).toContain("OWN READ");
	expect(text(scene.main())).not.toContain("● Read");
	expect(text(rows(replayed))).not.toContain("OWN READ");
	expect(text(rows(replayed))).toContain("● Read a.txt");
	await scene.expandMain(true);
	replayed.toggleExpanded();
	await scene.host.settle();
	expect(text(scene.main())).not.toContain("alpha");
	expect(text(rows(replayed))).toContain("OWN READ");
	expect(text(rows(replayed))).toContain("alpha");
});

/** Known difference: an expanded result is cut before its renderer sees it. */
it("cuts a long expanded result before a renderer sees it", async () => {
	const output = `${"x\n".repeat(9_000)}END`;
	const long = (pi: ExtensionAPI) => {
		const add = (name: string, renderers: object) =>
			pi.registerTool({
				name,
				label: name,
				description: name,
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: output }], details: {} }),
				...renderers,
			});
		add("plain", {});
		add("counted", {
			renderCall: () => new Text("counted", 0, 0),
			renderResult: (result: { content: { text?: string }[] }) =>
				new Text(`received ${result.content[0]?.text?.length}`, 0, 0),
		});
	};
	const scene = await openScene({ after: [long] });
	// Prose between them keeps each a lone row, whose whole result an expanded view shows.
	await scene.run(
		"go",
		calls(fauxToolCall("plain", {})),
		calls(fauxText("then"), fauxToolCall("counted", {})),
		turnDone(),
	);
	const [main, painted] = await expandedPair(scene);
	expect(text(main)).toContain("END");
	expect(text(painted)).not.toContain("END");
	expect(text(painted)).toContain("... (truncated, 2003 more characters)");
	expect(text(main)).toContain(`received ${output.length}`);
	const received = Number(/received (\d+)/.exec(text(painted))?.[1]);
	expect(received).toBeGreaterThanOrEqual(16_000);
	expect(received).toBeLessThan(output.length);
});

/** Known difference: Pi exports no Mermaid transformer. */
it("shows a Mermaid diagram as source", async () => {
	const scene = await openScene();
	await scene.run("go", fauxAssistantMessage("```mermaid\ngraph LR\n  A --> B\n```"));
	const replayed = scene.open();
	await scene.host.settle();
	expect(text(scene.main())).not.toContain("A --> B");
	expect(text(rows(replayed))).toContain("A --> B");
});

const NOTICES = { notices: { cacheMisses: true, cacheWarming: true, reasoningDrops: true, compactionCosts: true } };

/**
 * Known difference: Pi's notices are absent, and so are the splits the main chat makes for them.
 */
it("has none of Pi's notices and groups across where they stand", async () => {
	const scene = await openScene({ settings: { ...NOTICES, compaction: { enabled: false, keepRecentTokens: 1 } } });
	const model = scene.host.harness.session.model as { provider: string; id: string };
	const usage = { input: 100_000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 100_001 };
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 };
	scene.host.harness.session.sessionManager.appendUsage("cache_warm", model.provider, model.id, { ...usage, cost });
	const dropped = {
		...calls(read("b.txt")),
		diagnostics: [
			{
				type: "anthropic_input_transformations",
				timestamp: 0,
				details: { transformations: [{ type: "thinking_dropped" }] },
			},
		],
	};
	// The prompt is large enough for the missed cache to be worth a notice.
	const live = scene.open();
	scene.host.harness.setResponses([calls(read("a.txt")), dropped, calls(read("c.txt")), turnDone()]);
	await scene.host.harness.session.prompt("x ".repeat(60_000));
	await scene.host.settle();
	// Pi shows this one only as the response ends.
	expect(text(scene.main())).toContain("Anthropic dropped 1 thinking block");
	expect(text(rows(live))).not.toContain("thinking block");
	await command(scene, "/reload", "Reloaded");
	const notices = ["Cache miss", "Cache warmed"];
	const replayed = scene.open();
	await scene.host.settle();
	for (const notice of notices) {
		expect(text(scene.main())).toContain(notice);
		expect(text(rows(replayed))).not.toContain(notice);
	}
	expect(text(rows(replayed))).toContain("● Read 3 files");
	expect(text(scene.main())).not.toContain("● Read 3 files");

	scene.host.harness.setResponses([fauxAssistantMessage("SUMMARY"), fauxAssistantMessage("SUMMARY")]);
	await command(scene, "/compact", "[compaction]");
	await command(scene, "/reload", "Reloaded");
	const compacted = scene.open();
	await scene.host.settle();
	expect(text(scene.main())).toContain("tokens billed");
	expect(text(rows(compacted))).not.toContain("tokens billed");
});

/** Known difference: with either setting on, the main chat ends a run at every turn. */
it.each(["cacheMisses", "reasoningDrops"])("groups across turns that draw no notice, with %s on", async (key) => {
	const scene = await openScene({ settings: { notices: { [key]: true } } });
	await scene.run("go", calls(read("a.txt")), calls(read("b.txt")), turnDone());
	const replayed = scene.open();
	await scene.host.settle();
	expect(outline(scene.main())).toEqual(["● Read a.txt · 2 lines", "● Read b.txt · 2 lines", "Done"]);
	expect(outline(rows(replayed))).toEqual(["● Read 2 files (a.txt, +1)", "Done"]);
});

it("groups across a cache-warming entry inside a run", async () => {
	const scene = await openScene({ settings: { notices: { cacheWarming: true } } });
	const { provider, id } = scene.host.harness.session.model as { provider: string; id: string };
	const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 };
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 };
	const warmed = () => {
		scene.host.harness.session.sessionManager.appendUsage("cache_warm", provider, id, { ...usage, cost });
		return calls(read("b.txt"));
	};
	await scene.run("go", calls(read("a.txt")), warmed, turnDone());
	await command(scene, "/reload", "Reloaded");
	const replayed = scene.open();
	await scene.host.settle();
	expect(outline(scene.main())).toEqual(["● Read a.txt · 2 lines", "● Read b.txt · 2 lines", "Done"]);
	expect(text(scene.main())).toContain("Cache warmed");
	expect(outline(rows(replayed))).toEqual(["● Read 2 files (a.txt, +1)", "Done"]);
});

/** A replay reads the stored times that `/reload` does, so nothing needs normalizing. */
it("shows the durations the main chat shows after /reload", async () => {
	const scene = await openScene();
	const slow = () => new Promise<ReturnType<typeof calls>>((done) => setTimeout(() => done(calls(read("b.txt"))), 20));
	await scene.run("go", calls(read("a.txt")), slow, turnDone());
	await command(scene, "/reload", "Reloaded");
	const replayed = scene.open();
	await scene.host.settle();
	const painted = replayed.render(WIDTH);
	expect(text(painted)).toMatch(/● Read 2 files \(a\.txt, \+1\) · \d[\d.]*m?s/);
	expectNoticeOnly(scene.painted(), painted, "Reloaded");
});

it("paints a compaction as the running main chat does, and replays it as /reload does", async () => {
	const scene = await openScene({ settings: { compaction: { enabled: false, keepRecentTokens: 1 } } });
	const live = scene.open();
	await scene.run("one", calls(read("a.txt"), read("b.txt")), turnDone());
	await scene.run("two", calls(read("a.txt")), calls(read("c.txt")), turnDone());
	scene.host.harness.setResponses([fauxAssistantMessage("SUMMARY"), fauxAssistantMessage("SUMMARY")]);
	scene.main();
	await command(scene, "/compact", "[compaction]");
	expect(text(scene.main())).toContain("[compaction]");
	expect(rows(live)).toEqual(scene.main());
	const replay = rows(scene.open());
	// Known difference: the replay puts the summary first, which the running main chat does not.
	const summaryFirst = (lines: string[]) => text(lines).indexOf("[compaction]") < text(lines).indexOf("Done");
	expect(summaryFirst(replay)).toBe(true);
	expect(summaryFirst(scene.main())).toBe(false);
	await command(scene, "/reload", "Reloaded");
	expectNoticeOnly(scene.main(), replay, "Reloaded");
});

/** Compaction keeps the last turn with a call: by `/compact`, or by a `turn_end` draft that Pi commits. */
it.each(["/compact", "a boundary draft"])(
	"keeps calls after %s below the summary, through later turns and another compaction",
	async (kind) => {
		let armed = false;
		const lastCall = (sessionManager: ExtensionContext["sessionManager"]): string =>
			[...sessionManager.getBranch()]
				.reverse()
				.find(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "assistant" &&
						entry.message.content.some((part) => part.type === "toolCall"),
				)?.id as string;
		const compacting = (pi: ExtensionAPI) => {
			pi.on("session_before_compact", (_event, ctx) => ({
				compaction: { summary: "SUMMARY", firstKeptEntryId: lastCall(ctx.sessionManager), tokensBefore: 1 },
			}));
			pi.on("turn_end", (event) => {
				if (!armed) return;
				armed = false;
				return {
					entries: [{ type: "compaction", summary: "SUMMARY", firstKeptEntryId: event.messageEntryId as string }],
				};
			});
		};
		const scene = await openScene({
			after: [compacting],
			settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
		});
		const live = scene.open();
		/** A turn with no prose that no user message starts, so only a summary can end the run before it. */
		const proceed = async (path: string): Promise<void> => {
			scene.host.harness.setResponses([calls(read(path)), fauxAssistantMessage([])]);
			scene.pi().sendMessage({ customType: "go", content: "go", display: false }, { triggerTurn: true });
			await scene.host.harness.session.waitForIdle();
			await scene.host.settle();
		};
		const compactAfter = async (path: string): Promise<void> => {
			if (kind === "/compact") {
				await proceed(path);
				await command(scene, "/compact", "[compaction]");
			} else {
				armed = true;
				await proceed(path);
			}
		};
		await scene.run("go", fauxAssistantMessage([]));
		for (const [kept, next, later] of [
			["a.txt", "b.txt", "c.txt"],
			["c.txt", "a.txt", "b.txt"],
		] as const) {
			await compactAfter(kept);
			await proceed(next);
			expect(outline(scene.main()).at(-1)).toBe(`● Read ${next} · 2 lines`);
			await expectParity(scene, { live });
			await proceed(later);
			await expectParity(scene, { live });
		}
	},
);

/** Known difference: Pi sends no session event for a move in the tree. */
it("has a branch summary only once rebuilt", async () => {
	let target = "";
	const move = (pi: ExtensionAPI) => {
		pi.registerCommand("back", {
			handler: async (_args, ctx) => {
				await ctx.navigateTree(target, { summarize: true });
			},
		});
	};
	const scene = await openScene({ after: [move] });
	const live = scene.open();
	await scene.run("one", calls(read("a.txt")), turnDone());
	target = scene.host.harness.session.sessionManager.getLeafId() as string;
	await scene.run("two", calls(read("b.txt")), turnDone());
	scene.host.harness.setResponses([fauxAssistantMessage("BRANCH NOTES")]);
	await scene.host.submit("/back");
	await scene.host.settle();
	expect(text(scene.main())).toContain("[branch]");
	expect(text(rows(live))).not.toContain("[branch]");
	const replay = rows(scene.open());
	expect(text(replay)).toContain("[branch]");
	expectNoticeOnly(scene.main(), replay, "Navigated");
});

it("keeps the partial answer of a run that throws mid-answer, with its calls grouped", async () => {
	const scene = await openScene();
	const throughout = scene.open();
	let midway: Transcript | undefined;
	scene.host.harness.session.subscribe((event) => {
		if (midway || event.type !== "message_update" || event.message.role !== "assistant") return;
		if (event.message.content.filter((part) => part.type === "toolCall").length < 2) return;
		midway = scene.open();
		// Pi calls listeners unguarded, so this fails the run.
		throw new Error("stream broke");
	});
	await scene.run("go", calls(fauxText("Partial answer"), read("a.txt"), read("b.txt")));
	for (const part of ["Partial answer", "stream broke"]) expect(text(scene.main())).toContain(part);
	await expectParity(scene, { throughout, midway: midway as Transcript });
});

it("ends with the main chat's rows when opened at any event of a run", async () => {
	const gate = { release: () => {}, waiting: deferred<void>() };
	const gated = (pi: ExtensionAPI) => {
		pi.registerTool({
			name: "gated",
			label: "gated",
			description: "gated",
			parameters: Type.Object({}),
			execute: (_id, _params, _signal, onUpdate) =>
				new Promise((resolve) => {
					onUpdate?.({ content: [{ type: "text", text: "PARTIAL" }], details: {} });
					gate.release = () => resolve({ content: [{ type: "text", text: "ok" }], details: {} });
					gate.waiting.resolve();
				}),
			renderCall: () => new Text("gated call", 0, 0),
			renderResult: (result) => new Text((result.content[0] as { text: string }).text, 0, 0),
		});
	};
	const scene = await openScene({ after: [gated] });
	const painters: Record<string, Transcript> = {};
	let count = 0;
	scene.host.harness.session.subscribe((event) => {
		const at = `${count++}:${event.type}`;
		painters[at] = scene.open();
		queueMicrotask(() => {
			painters[`${at}:micro`] = scene.open();
		});
	});
	scene.host.harness.setResponses([
		calls(fauxThinking("**Plan**"), fauxText("Reading"), read("a.txt"), fauxToolCall("gated", {})),
		calls(read("b.txt")),
		calls(read("c.txt")),
		turnDone(),
	]);
	const running = scene.host.submit("go");
	await gate.waiting.promise;
	await scene.host.settle();
	// Known difference: output from before a painter opened is missing until the next update.
	const late = scene.open();
	painters.late = late;
	await scene.expandMain(true);
	late.toggleExpanded();
	await scene.host.settle();
	expect(text(scene.main())).toContain("PARTIAL");
	expect(text(rows(late))).not.toContain("PARTIAL");
	late.toggleExpanded();
	await scene.expandMain(false);
	gate.release();
	await running;
	await scene.host.settle();
	expect(Object.keys(painters).length).toBeGreaterThan(30);
	await expectParity(scene, painters);
});

/** Known difference: thinking text follows the drawn session's extensions, not the showing one's. */
it("draws another session's thinking as that session would", async () => {
	const scene = await openScene();
	const child = await createHarness();
	cleanups.push(() => child.cleanup());
	child.setResponses([fauxAssistantMessage([fauxThinking("**One**\n\n**Two**"), fauxText("Done")])]);
	await child.session.prompt("go");
	await scene.run("go", fauxAssistantMessage([fauxThinking("**One**\n\n**Two**"), fauxText("Done")]));
	const painter = openTranscript({ session: child.session, tui: scene.host.tui, host: scene.pi() });
	cleanups.push(() => painter.dispose());
	await scene.host.settle();
	expect(text(scene.main())).toContain("One · Two");
	expect(text(rows(painter))).not.toContain("One · Two");
	expect(text(rows(painter))).toMatch(/One *\n *\n *Two/);
});

/** compact-tools catches a throwing result renderer itself, so grouping stays on in both. */
it("keeps grouping when a tool's result renderer throws", async () => {
	const broken = (pi: ExtensionAPI) => {
		pi.registerTool({
			name: "plain",
			label: "plain",
			description: "plain",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "plain result" }], details: {} }),
			renderCall: () => new Text("plain call", 0, 0),
			renderResult: () => {
				throw new Error("renderer boom");
			},
		});
	};
	const scene = await openScene({ after: [broken] });
	await scene.run("go", calls(read("a.txt"), read("b.txt")), calls(fauxToolCall("plain", {})), turnDone());
	await expectParity(scene, { replayed: scene.open() });
});

/** A `plain` tool whose `method` throws, the first `times` calls of each row. */
const brittle = (method: "renderCall" | "renderResult", times: number) => (pi: ExtensionAPI) => {
	const draw = (which: string, context: { state: { threw?: number } }): Component => {
		if (which === method && (context.state.threw ?? 0) < times) {
			context.state.threw = (context.state.threw ?? 0) + 1;
			throw new Error("renderer boom");
		}
		return new Text(`plain ${which}`, 0, 0);
	};
	pi.registerTool({
		name: "plain",
		label: "plain",
		description: "plain",
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: "plain result" }], details: {} }),
		renderCall: (_args, _theme, context) => draw("renderCall", context),
		renderResult: (_result, _options, _theme, context) => draw("renderResult", context),
	});
};

/** Draws `plain` with its own renderers, as compact-tools leaves a `native` tool to do. */
function nativePlain(): void {
	const scratch = makeOwnedTempDir("parity-config-");
	cleanups.push(scratch.remove);
	const config = join(scratch.dir, "config.json");
	writeFileSync(config, JSON.stringify({ tools: { plain: { mode: "native" } } }));
	vi.stubEnv("PI_COMPACT_TOOLS_CONFIG", config);
}

/** `plain` inside a run, heading one alone, and a run after it that shows grouping is still on. */
const AROUND_PLAIN = [
	calls(read("a.txt"), fauxToolCall("plain", {}), read("b.txt")),
	calls(fauxText("Prose"), fauxToolCall("plain", {})),
	calls(fauxText("Prose"), read("a.txt"), read("b.txt")),
	turnDone(),
];

it.each(
	(["native", "compact"] as const).flatMap((kind) =>
		(["renderCall", "renderResult"] as const).flatMap((method) =>
			[1, Number.POSITIVE_INFINITY].map((times) => [kind, method, times] as const),
		),
	),
)("keeps grouping as the main chat does when a %s tool's %s throws %s times", async (kind, method, times) => {
	if (kind === "native") nativePlain();
	const scene = await openScene({ after: [brittle(method, times)] });
	const live = scene.open();
	await scene.run("go", ...AROUND_PLAIN);
	// A row replayed from a saved call renders once per method, so one that throws only once shows
	// Pi's fallback until its next update.
	const painters: Record<string, Transcript> = times === 1 ? { live } : { live, replayed: scene.open() };
	await expectParity(scene, painters);
	const replayed = scene.open();
	await scene.host.settle();
	for (const painter of [live, replayed]) {
		expect(text(rows(painter))).not.toContain("Grouped rows are off");
		expect(text(rows(painter))).toContain("● Read 2 files");
	}
});

/** A `plain` tool whose `method` returns a component that throws in `render` while `broken()`. */
const fragile =
	(method: "renderCall" | "renderResult", broken: () => boolean, fails?: "fails") => (pi: ExtensionAPI) => {
		const draw = (which: string): Component => ({
			render: () => {
				if (which === method && broken()) throw new Error("late boom");
				return [`plain ${which}`];
			},
			invalidate() {},
		});
		pi.registerTool({
			name: "plain",
			label: "plain",
			description: "plain",
			parameters: Type.Object({}),
			execute: async () => {
				if (fails) throw new Error("tool failed");
				return { content: [{ type: "text", text: "plain result" }], details: {} };
			},
			renderCall: () => draw("renderCall"),
			renderResult: () => draw("renderResult"),
		});
	};

/**
 * A component that throws while it renders ends the main chat's frame. The painter's row shows its
 * literal text, and the groups stay.
 */
it.each(
	(["native", "compact"] as const).flatMap((kind) =>
		(["renderCall", "renderResult"] as const).map((method) => [kind, method] as const),
	),
)("keeps grouping when a lone %s tool's %s component throws while rendering", async (kind, method) => {
	if (kind === "native") nativePlain();
	let broken = false;
	const scene = await openScene({ after: [fragile(method, () => broken)] });
	await scene.run(
		"go",
		calls(read("a.txt"), read("b.txt")),
		// Alone, so that a compact row draws the tool's own component once expanded.
		calls(fauxText("Prose"), fauxToolCall("plain", {})),
		turnDone(),
	);
	const painter = scene.open();
	if (kind === "compact") {
		await scene.expandMain(true);
		painter.toggleExpanded();
	}
	await scene.host.settle();

	// Broken only between frames of the host, which would not survive one.
	broken = true;
	let main = "";
	try {
		scene.painted();
	} catch (error) {
		main = (error as Error).message;
	}
	painter.invalidate();
	const lines = rows(painter);
	const y = lines.findIndex((line) => text([line]).includes("plain {}"));
	// A click on the literal text reaches nothing that could fail and leave a notice.
	painter.handleMouse({ type: "click", button: "left", x: 2, y, width: WIDTH, height: lines.length } as never);
	const painted = text(rows(painter));
	broken = false;

	expect(main).toBe("late boom");
	expect(painted).toContain("plain {}");
	expect(painted).toContain(kind === "native" ? "● Read 2 files" : "▾ Read 2 files");
	expect(painted).not.toContain("Grouped rows are off");
	expect(painted).not.toContain("render failed");
});

it("keeps later calls visible when a failed row becomes a group head", async () => {
	let broken = false;
	const scene = await openScene({ after: [fragile("renderResult", () => broken)] });
	const live = scene.open();
	live.toggleExpanded();
	await scene.run(
		"go",
		calls(fauxToolCall("plain", {})),
		() => {
			broken = true;
			live.invalidate();
			expect(text(rows(live))).toContain("plain {}");
			broken = false;
			return calls(read("b.txt"));
		},
		turnDone(),
	);
	expect(text(rows(live))).toContain("b.txt");
});

/**
 * A failed row can come to head a run, and then draws the calls of the rows after it, or leave
 * one. Either way it must not hide them behind the literal text it showed before.
 */
it.each(
	(["native", "compact"] as const).flatMap((kind) =>
		(["renderCall", "renderResult"] as const).flatMap((method) =>
			([undefined, "fails"] as const).map((fails) => [kind, method, fails ?? "succeeds", fails] as const),
		),
	),
)("shows the calls after a %s row whose %s component keeps throwing and %s", async (kind, method, _, fails) => {
	if (kind === "native") nativePlain();
	// Broken only while the painter draws, as the host would not survive one of its own frames.
	let broken = false;
	const scene = await openScene({ after: [fragile(method, () => broken, fails)] });
	const live = scene.open();
	live.toggleExpanded();
	const paint = () => {
		broken = true;
		try {
			live.invalidate();
			return text(rows(live));
		} finally {
			broken = false;
		}
	};
	await scene.run(
		"go",
		calls(fauxToolCall("plain", {})),
		() => {
			expect(paint()).toContain("plain {}");
			return calls(read("a.txt"));
		},
		calls(read("b.txt")),
		turnDone(),
	);

	for (const expanded of [true, false, true]) {
		const painted = paint();
		// An expanded run lists its calls, and a collapsed one counts them in its header.
		for (const later of expanded ? ["read a.txt", "read b.txt"] : ["Read 2 files (a.txt, +1)"]) {
			expect(painted).toContain(later);
		}
		// Trying the row again piles nothing up.
		expect(paint()).toBe(painted);
		expect(painted).not.toContain("Grouped rows are off");
		expect(painted).not.toContain("render failed");
		live.toggleExpanded();
	}
});

/**
 * An expanded run draws a member's result component itself and falls back to the result's text,
 * so the main chat survives this one. It never draws a member's call component.
 */
it("paints a result component that throws inside an expanded run as the main chat does", async () => {
	const scene = await openScene({ after: [fragile("renderResult", () => true)] });
	const live = scene.open();
	await scene.run("go", calls(read("a.txt"), fauxToolCall("plain", {}), read("b.txt")), turnDone());
	const painters = { live, replayed: scene.open() };

	await expectParity(scene, painters);
	for (const painter of Object.values(painters)) {
		painter.toggleExpanded();
		expect(text(rows(painter))).toContain("plain result");
		expect(text(rows(painter))).not.toContain("plain renderResult");
		expect(text(rows(painter))).not.toContain("Grouped rows are off");
	}
});

const edit = () => fauxToolCall("edit", { path: "a.txt", edits: [{ oldText: "alpha", newText: "gamma" }] });

/** Where an `edit` stands in its run, which once changed how an expanded replay drew its diff. */
it.each([
	["heading its run", () => [calls(edit(), read("b.txt"))]],
	["later in its run", () => [calls(read("b.txt"), edit())]],
	["heading a run across turns", () => [calls(edit()), calls(read("b.txt"))]],
	["later in a run across turns", () => [calls(read("b.txt")), calls(edit())]],
	["alone", () => [calls(edit())]],
])("paints the diff of an edit %s as the main chat does", async (_name, responses) => {
	const scene = await openScene();
	const live = scene.open();
	await scene.run("go", ...responses(), turnDone());
	const painters = { live, replayed: scene.open() };
	await expectParity(scene, painters);
	await scene.expandMain(true);
	await scene.host.settle();
	expect(text(scene.main())).toContain("+1 gamma");
});

/** Known difference: the main chat only splits a run at a card whose extension declares it. */
it("splits a run at an undeclared card, where the main chat does not", async () => {
	const undeclared = (pi: ExtensionAPI) => {
		pi.registerEntryRenderer("card", () => new Text("CARD", 1, 0));
	};
	const scene = await openScene({ after: [undeclared] });
	const live = scene.open();
	const withCard = () => {
		scene.pi().appendEntry("card", {});
		return calls(read("b.txt"));
	};
	await scene.run("go", calls(read("a.txt")), withCard, calls(read("c.txt")), turnDone());
	const replayed = scene.open();
	await scene.host.settle();
	expect(outline(scene.main())).toEqual(["● Read 3 files (a.txt, +2)", "CARD", "Done"]);
	const split = ["● Read a.txt · 2 lines", "CARD", "● Read 2 files (b.txt, +1)", "Done"];
	expect(outline(rows(live))).toEqual(split);
	expect(outline(rows(replayed))).toEqual(split);
});

/** Known difference: a sliced viewport can cut an image sequence, so the painter never draws one. */
it.each([
	["grouped", [fauxToolCall("picture", {}), read("a.txt")]],
	["alone", [fauxToolCall("picture", {})]],
])("leaves out only the image the main chat draws under a %s row", async (_name, blocks) => {
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
	cleanups.push(resetCapabilitiesCache);
	const scene = await openScene({ after: extensions, settings: { terminal: { showImages: true } } });
	const live = scene.open();
	await scene.run("go", calls(...blocks), turnDone());
	const replayed = scene.open();
	await scene.expandMain(true);
	live.toggleExpanded();
	replayed.toggleExpanded();
	await scene.host.settle();
	const main = scene.main();
	const image = main.findIndex((line) => line.includes("\x1b_G"));
	expect(image).toBeGreaterThan(0);
	// The image takes a spacer above its sequence, and the empty rows it covers below.
	const after = main.findIndex((line, index) => index > image && stripTerminalSequences(line).trim() !== "");
	for (const painter of [live, replayed]) {
		const painted = rows(painter);
		expect(text(painted)).toContain("[1 image]");
		expect(painted.join("\n")).not.toContain("\x1b_G");
		expect(painted.slice(0, image - 1)).toEqual(main.slice(0, image - 1));
		expect(painted.slice(image - 1).filter((line) => stripTerminalSequences(line).trim())).toEqual(
			main.slice(after).filter((line) => stripTerminalSequences(line).trim()),
		);
	}
});

/** A tool that answers `output`, drawn by compact-tools or by a renderer that draws nothing. */
function answering(name: "bare" | "blank", output: string) {
	return (pi: ExtensionAPI) => {
		pi.registerTool({
			name,
			label: name,
			description: name,
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: output }], details: {} }),
			...(name === "blank" && { renderResult: () => new Text("", 0, 0) }),
		});
	};
}

/** A run of two calls of `name`, open by a click in the main chat and in a painter, bodies closed. */
async function openedRun(name: "bare" | "blank", output: string) {
	const scene = await openScene({ after: [answering(name, output)] });
	const live = scene.open();
	await scene.run("go", calls(fauxToolCall(name, {}), fauxToolCall(name, {})), turnDone());
	const replayed = scene.open();
	scene.main();
	const chat = chatOf(scene.host.tui) as View;
	const views = { main: chat, live, replayed };
	for (const view of Object.values(views)) click(view, new RegExp(name));
	await scene.host.settle();
	return { scene, ...views };
}

const NUMBERED = Array.from({ length: 2000 }, (_, line) => `line ${String(line).padStart(4, "0")} ..........`);

/** Known difference: a painter cuts a body opened by clicking, which the main chat draws in full. */
it.each(["bare", "blank"] as const)("cuts the clicked-open body of a %s result", async (name) => {
	const { scene, live, replayed } = await openedRun(name, NUMBERED.join("\n"));
	// Closed, the previews and their counts are those of the whole result.
	for (const painter of [live, replayed]) expect(rows(painter)).toEqual(scene.main());
	const chat = chatOf(scene.host.tui) as View;
	for (const view of [chat, live, replayed]) click(view, /▸/);
	await scene.host.settle();
	expect(text(scene.main())).toContain("line 1999");
	for (const painter of [live, replayed]) {
		expect(text(rows(painter))).toContain("line 0100");
		expect(text(rows(painter))).not.toContain("line 1999");
		expect(text(rows(painter))).toContain("... (truncated, ");
	}
});

/** Known difference: the same cut, where an expanded renderer leaves the result to be drawn as text. */
it("cuts the expanded row of a result whose renderer draws nothing", async () => {
	const scene = await openScene({ after: [answering("blank", NUMBERED.join("\n"))] });
	await scene.run("go", calls(fauxToolCall("blank", {})), turnDone());
	const [main, painted] = await expandedPair(scene);
	expect(text(main)).toContain("line 1999");
	expect(text(painted)).not.toContain("line 1999");
	expect(text(painted)).toContain("... (truncated, ");
});

/** Known difference: a cap that falls within the first four lines of a result changes its closed preview. */
it("shows the truncation note in a closed preview when the cap falls before its fourth line", async () => {
	const long = `first ${"y".repeat(17_000)}`;
	const { scene, live, replayed } = await openedRun("bare", [long, "second", "third", "fourth", "fifth"].join("\n"));
	expect(text(scene.main())).toContain("second");
	for (const painter of [live, replayed]) {
		expect(text(rows(painter))).not.toContain("second");
		expect(text(rows(painter))).toContain("... (truncated, ");
	}
});

it("shortens the fourth line of a closed preview when the cap falls early in it", async () => {
	// Three lines leave 7 characters of the cap to the fourth.
	const lines = [..."abc"].map((letter) => letter.repeat(5_330)).concat("d".repeat(5_000), "e", "f");
	const { scene, live, replayed } = await openedRun("bare", lines.join("\n"));
	for (const painter of [live, replayed]) {
		const pairs = differing(scene.main(), rows(painter));
		// The fourth line of each of the two bodies, and nothing else.
		expect(pairs.map((pair) => pair.map((line) => stripTerminalSequences(line).trim().length))).toEqual([
			[94, 7],
			[94, 7],
		]);
	}
});

it("keeps the closed preview when the capped fourth line still fills its row", async () => {
	const lines = Array.from({ length: 6 }, (_, line) => `line ${line} ${"y".repeat(5_000)}`);
	const { scene, live, replayed } = await openedRun("bare", lines.join("\n"));
	expect(text(scene.main())).toContain("line 3");
	for (const painter of [live, replayed]) expect(rows(painter)).toEqual(scene.main());
});

/** `x` lines past the cap, then `END`. */
const PAST_CAP = `${"x\n".repeat(9_000)}END`;

/** Known difference: grouping caps a result whose renderer throws, which Pi draws in full. */
it("cuts the lone row of a result whose renderer throws, but not as a native row", async () => {
	const broken = (pi: ExtensionAPI) => {
		pi.registerTool({
			name: "bare",
			label: "bare",
			description: "bare",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: PAST_CAP }], details: {} }),
			renderCall: () => new Text("bare call", 0, 0),
			renderResult: () => {
				throw new Error("renderer boom");
			},
		});
	};
	const scene = await openScene({ after: [broken] });
	await scene.run("go", calls(fauxToolCall("bare", {})), turnDone());
	const native = scene.openNative();
	const [main, painted] = await expandedPair(scene);
	native.toggleExpanded();
	await scene.host.settle();
	expect(text(main)).toContain("END");
	expect(text(painted)).not.toContain("END");
	expect(text(painted)).toContain("... (truncated, ");
	expect(text(rows(native))).toContain("END");
});

/** Known difference: the same for a tool the session no longer knows, alone or opened in a group. */
it.each(["alone", "in a group"])("cuts the result of an unknown tool %s, but not as a native row", async (place) => {
	let known = true;
	const gone = (pi: ExtensionAPI) => {
		if (known) answering("bare", PAST_CAP)(pi);
	};
	const scene = await openScene({ after: [gone] });
	const grouped = place === "in a group";
	const blocks = [fauxToolCall("bare", {}), ...(grouped ? [read("a.txt")] : [])];
	await scene.run("go", calls(...blocks), turnDone());
	known = false;
	await command(scene, "/reload", "Reloaded");
	expect(
		scene
			.pi()
			.getAllTools()
			.map((tool) => tool.name),
	).not.toContain("bare");
	const painter = scene.open();
	const native = scene.openNative();
	await scene.expandMain(true);
	painter.toggleExpanded();
	native.toggleExpanded();
	await scene.host.settle();
	if (grouped) {
		// Expanded, a group still has its bodies closed.
		for (const view of [chatOf(scene.host.tui) as View, painter]) click(view, /▸.*bare/);
		await scene.host.settle();
	}
	expect(text(scene.main())).toContain("END");
	expect(text(rows(painter))).not.toContain("END");
	expect(text(rows(painter))).toContain("... (truncated, ");
	expect(text(rows(native))).toContain("END");
});
