/**
 * Grouping against the rows stock `InteractiveMode` really paints. The component tests replay our own
 * idea of the event order; this suite lets the host decide what sits between two tool rows, so a Pi
 * release that draws something new there, or stops drawing something the grouping model lists, fails here.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { deferred } from "@nredd/pi-test-lib/deferred";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxText,
	fauxThinking,
	fauxToolCall,
} from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { Type } from "@sinclair/typebox";
import { afterEach, expect, it } from "vitest";
import { setMemberSuspended } from "../../src/grouping.ts";
import registerCompactTools from "../../src/index.ts";
import { BLOCK_ROWS_QUERY_EVENT, isBlockRowsQuery } from "../../src/row.ts";
import { type CompactRuntime, currentRuntime, withRuntime } from "../../src/runtime.ts";

/** A one-pixel PNG, so stock `read` returns an image block. */
const PIXEL = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
	"base64",
);
const RELOADED = " Reloaded keybindings, extensions, skills, prompts, themes, and context files";
const A = "   ● Read a.txt · 2 lines";
const B = "   ● Read b.txt · 2 lines";
const BOTH = "   ● Read 2 files (a.txt, +1)";
/** A closed run ends in its duration, which depends on the clock. */
const DURATION = / · \d[\d.]*m?s$/;

interface Stage {
	host: InteractiveHarness;
	pi: ExtensionAPI;
	ui: ExtensionContext["ui"];
	/** Resolves when Pi hands a user shell command to extensions. */
	shell: ReturnType<typeof deferred<void>>;
}

interface Scene {
	columns?: number;
	settings?: Record<string, unknown>;
	/** Continue a saved session, as a resume does. */
	sessionManager?: SessionManager;
	factories?: ((pi: ExtensionAPI) => void)[];
}

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

let cwd: string;

/** Stock interactive mode with the stock built-in tools and this extension, on a fresh scratch project. */
async function open(scene: Scene = {}): Promise<Stage> {
	if (!scene.sessionManager) {
		const scratch = makeOwnedTempDir("compact-host-");
		cleanups.push(scratch.remove);
		cwd = join(scratch.dir, "repo");
		mkdirSync(cwd);
		for (const name of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(cwd, name), "alpha\nbeta\n");
		writeFileSync(join(cwd, "dot.png"), PIXEL);
	}
	const stage = { shell: deferred<void>() } as Stage;
	stage.host = await createInteractiveHarness({
		cwd,
		columns: scene.columns ?? 100,
		rows: 50,
		initialActiveToolNames: [
			"bash",
			"read",
			"edit",
			"write",
			"grep",
			"find",
			"ls",
			"Agent",
			"plan_mode_question",
			"gated",
		],
		settings: { hideThinkingBlock: true, terminal: { showImages: false }, ...scene.settings },
		sessionManager: scene.sessionManager,
		extensionFactories: [
			registerCompactTools,
			(pi) => {
				stage.pi = pi;
				pi.on("session_start", (_event, ctx) => {
					stage.ui = ctx.ui;
				});
				// An extension answers a user shell command, so no real shell runs. Pi draws and saves the block itself.
				pi.on("user_bash", () => {
					stage.shell.resolve();
					return { result: { output: "shell-output\n", exitCode: 0, cancelled: false, truncated: false } };
				});
				// A custom entry draws a row only when a renderer is registered, and grouping learns of it by this query.
				pi.registerEntryRenderer("card", () => new Text("ENTRY CARD", 1, 0));
				pi.events.on("pi-harness:entry-renderers:v1:query", (query) => {
					(query as { register(type: string, visible: () => boolean): void }).register("card", () => true);
				});
			},
			...(scene.factories ?? []),
		],
	});
	cleanups.push(() => stage.host.dispose());
	return stage;
}

/** Every painted row above the editor, as text with one style signature per run of equal cells. */
function painted(host: InteractiveHarness): string[] {
	const rows = host.viewport().map((row) => row.trimEnd());
	// The editor's two borders are the last two rules; a shell block draws its own above them.
	const end = rows.flatMap((row, index) => (/^─{20,}$/.test(row) ? [index] : [])).at(-2);
	// Fullscreen mode pins the editor to the bottom, below the chat's unused rows.
	let last = end ?? 0;
	while (last > 0 && rows[last - 1] === "") last--;
	return rows.slice(0, last).map((row, index) => {
		const cells = host.terminal.getStyledLine(index).slice(0, row.length);
		const styles = cells.map((cell) => `${cell.foregroundMode}:${cell.foreground}:${cell.bold}`);
		return `${row}\u0000${styles.filter((style, at) => style !== styles[at - 1]).join(",")}`;
	});
}

/** The transcript rows as text, without durations. */
function transcript(host: InteractiveHarness): string[] {
	return painted(host).map((row) => (row.split("\u0000")[0] as string).replace(DURATION, ""));
}

/** The transcript without blank rows, for cases that are about order and not spacing. */
function visible(host: InteractiveHarness): string[] {
	return texts(painted(host));
}

/** The text of painted rows that are not blank. */
function texts(rows: string[]): string[] {
	return rows.map((row) => (row.split("\u0000")[0] as string).replace(DURATION, "")).filter(Boolean);
}

/** Stock `/reload` rebuilds the chat from the saved session. Returns the rows it drew, minus its own status line. */
async function reload(host: InteractiveHarness): Promise<string[]> {
	host.input("/reload");
	host.input("\r");
	await host.settle();
	const rows = painted(host);
	expect(rows.slice(-2).map((row) => row.split("\u0000")[0])).toEqual(["", RELOADED]);
	return rows.slice(0, -2);
}

/** The rebuilt chat must paint the very rows the live session painted: same text, same styles, same durations. */
async function expectSameAfterReload(host: InteractiveHarness): Promise<void> {
	const live = painted(host);
	expect(await reload(host)).toEqual(live);
}

/** Start a turn with a message that draws nothing, so only what the test put on screen separates the rows. */
async function continueQuietly({ host, pi }: Stage): Promise<void> {
	pi.sendMessage({ customType: "wake", content: "continue", display: false }, { triggerTurn: true });
	await host.harness.session.waitForIdle();
	await host.settle();
}

type Content = Parameters<typeof fauxAssistantMessage>[0];
type TurnOptions = Parameters<typeof fauxAssistantMessage>[1];

/**
 * A scripted model turn. A real provider reports how long each response took and a run's duration
 * starts where the response ended.
 */
function turn(content: Content, options: TurnOptions = {}) {
	return Object.assign(fauxAssistantMessage(content, options), { durationMs: 1 });
}
const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) => fauxToolCall(name, args);
/** A turn that asks for these calls and nothing else. */
const calls = (...blocks: ReturnType<typeof call>[]) => turn(blocks, { stopReason: "toolUse" });
const read = (path: string) => calls(call("read", { path }));
/** A turn that thinks before its call. */
const pondering = (path: string) =>
	turn([fauxThinking("Considering"), call("read", { path })], { stopReason: "toolUse" });
/** A turn that says something before its call. */
const narrating = (path: string) =>
	turn([fauxText("Looking further"), call("read", { path })], { stopReason: "toolUse" });
/** A turn that ends the run without drawing a row. */
const silent = () => turn([]);

it("opens the configuration report in a claiming inspector without adding a transcript message", async () => {
	let report: { title: string; body: string; copyText?: string } | undefined;
	const stage = await open({
		factories: [
			(pi) => {
				pi.events.on("pi-harness:inspector:v1:open", (event) => {
					const payload = event as { title: string; body: string; copyText?: string; claim(handle: unknown): void };
					report = payload;
					payload.claim({ update() {}, close() {}, closed: Promise.resolve() });
				});
			},
		],
	});
	await stage.host.submit("/compact-tools show");
	expect(report?.title).toBe("Compact tools");
	expect(report?.body).toContain("verbosity");
	expect(report?.copyText).toBe(report?.body);
	expect(visible(stage.host)).not.toContain(report?.body);
});

it("retains the existing show fallback when no inspector claims the report", async () => {
	let seen = false;
	const stage = await open({
		factories: [
			(pi) => {
				pi.events.on("pi-harness:inspector:v1:open", () => {
					seen = true;
				});
			},
		],
	});
	await stage.host.submit("/compact-tools show");
	expect(seen).toBe(true);
});

it("refreshes a grouped member's synthetic base component through its head invalidation", async () => {
	let value = "before";
	let tick: (() => void) | undefined;
	let headInvalidate: (() => void) | undefined;
	let member: { render(width: number): readonly string[] } | undefined;
	let calls = 0;
	const stage = await open({
		factories: [
			(pi) => {
				pi.events.on(BLOCK_ROWS_QUERY_EVENT, (query) => {
					if (isBlockRowsQuery(query)) query.register("Agent", (ctx) => !ctx.isError);
				});
				pi.registerToolRenderer((name, next) => {
					if (name !== "Agent") return next();
					const base = next();
					return {
						renderShell: "self",
						renderCall(args, theme, context) {
							const inner = base?.renderCall?.(args, theme, {
								...context,
								invalidate: () => {
									context.invalidate();
									headInvalidate?.();
								},
							});
							if (context.toolCallId === "first") {
								headInvalidate = context.invalidate;
								return { render: (width: number) => ["HEAD", ...(member?.render(width) ?? [])], invalidate() {} };
							}
							member = inner;
							headInvalidate?.();
							return { render: () => [], invalidate() {} };
						},
					};
				});
				pi.registerTool({
					name: "Agent",
					label: "Agent",
					description: "Synthetic Agent",
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					renderShell: "self",
					renderCall(_args, theme, context) {
						calls++;
						if (context.toolCallId === "second") tick = context.invalidate;
						return {
							render: (width: number) => new Text(theme.fg("toolTitle", value), 0, 0).render(width),
							invalidate() {},
						};
					},
				});
			},
		],
	});
	stage.host.harness.setResponses([
		turn([fauxToolCall("Agent", {}, { id: "first" }), fauxToolCall("Agent", {}, { id: "second" })], {
			stopReason: "toolUse",
		}),
		silent(),
	]);
	await stage.host.submit("go");
	expect(visible(stage.host)).toContain("before");
	value = "after";
	tick?.();
	await stage.host.settle();
	expect(visible(stage.host)).toContain("after");
	expect(calls).toBeGreaterThan(2);
});

it("documents the extra stock spacer for a grouped custom message on reload", async () => {
	let completion = "";
	let invalidate: (() => void) | undefined;
	const stage = await open({
		factories: [
			(pi) => {
				pi.events.on(BLOCK_ROWS_QUERY_EVENT, (query) => {
					if (isBlockRowsQuery(query)) query.register("Agent", (ctx) => !ctx.isError);
				});
				pi.registerToolRenderer((name, next) =>
					name !== "Agent"
						? next()
						: {
								renderShell: "self",
								renderCall(_args, _theme, ctx) {
									invalidate = ctx.invalidate;
									return { render: () => [`activity${completion}`], invalidate() {} };
								},
							},
				);
				pi.registerTool({
					name: "Agent",
					label: "Agent",
					description: "Synthetic Agent",
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "" }], details: {} }),
				});
				pi.registerMessageRenderer("probe-completion", (message) => {
					completion = ` · ${message.content}`;
					invalidate?.();
					return { render: () => [], invalidate() {} };
				});
			},
		],
	});
	stage.host.harness.setResponses([
		turn([fauxToolCall("Agent", {}, { id: "first" })], { stopReason: "toolUse" }),
		silent(),
		silent(),
	]);
	await stage.host.submit("go");
	stage.pi.sendMessage({ customType: "probe-completion", content: "finished", display: true }, { triggerTurn: true });
	await stage.host.harness.session.waitForIdle();
	await stage.host.settle();
	const live = painted(stage.host);
	expect(texts(live)).toContain("activity · finished");
	expect(await reload(stage.host)).toEqual([...live, "\u0000"]);
});

it("hidden completion message plus entry renderer forwarding repaints live without a spacer and matches replay", async () => {
	let completion = "";
	let rowInvalidate: (() => void) | undefined;
	const stage = await open({
		factories: [
			(pi) => {
				pi.events.on(BLOCK_ROWS_QUERY_EVENT, (query) => {
					if (isBlockRowsQuery(query)) query.register("Agent", (ctx) => !ctx.isError);
				});
				pi.registerTool({
					name: "Agent",
					label: "Agent",
					description: "Synthetic Agent",
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "launched" }], details: { agentId: "a1" } }),
					renderShell: "self",
					renderCall: () => ({ render: () => [`activity${completion}`], invalidate() {} }),
					renderResult: (_r, _o, _t, ctx) => {
						rowInvalidate = ctx.invalidate;
						return { render: () => [], invalidate() {} };
					},
				});
				pi.registerEntryRenderer<{ agentId: string; summary: string }>("probe-completion-entry", (entry) => {
					if (entry.data?.agentId === "a1" && rowInvalidate) {
						completion = ` · ${entry.data.summary}`;
						rowInvalidate();
						return undefined;
					}
					return { render: () => [`standalone · ${entry.data?.summary ?? ""}`], invalidate() {} };
				});
			},
		],
	});
	stage.host.harness.setResponses([
		turn([fauxToolCall("Agent", {}, { id: "first" })], { stopReason: "toolUse" }),
		silent(),
		silent(),
	]);
	await stage.host.submit("go");
	stage.pi.sendMessage({ customType: "probe-completion", content: "finished", display: false }, { triggerTurn: true });
	stage.pi.appendEntry("probe-completion-entry", { agentId: "a1", summary: "finished" });
	await stage.host.harness.session.waitForIdle();
	await stage.host.settle();
	const live = painted(stage.host);
	expect(texts(live)).toContain("activity · finished");
	// Reset closure state before reload so replay proves the persisted entry drives the repaint.
	completion = "";
	rowInvalidate = undefined;
	expect(await reload(stage.host)).toEqual(live);

	// An orphan entry with no matching visible Agent row renders its standalone fallback.
	stage.pi.appendEntry("probe-completion-entry", { agentId: "orphan", summary: "no-row" });
	await stage.host.settle();
	expect(texts(painted(stage.host))).toContain("standalone · no-row");
});

it("counts a run of calls across assistant turns on one row and leaves no row where a call hides", async () => {
	const stage = await open();
	const { host } = stage;
	host.harness.setResponses([
		read("a.txt"),
		calls(call("read", { path: "b.txt" }), call("ls", { path: "." })),
		read("c.txt"),
		turn("DONE"),
	]);
	await host.submit("go");
	// Exact rows: one spacer above the run and above the reply, and nothing for the three hidden calls.
	expect(transcript(host)).toEqual(["", " go", "", "", "   ● Read 3 files (a.txt, +2) · Listed .", "", " DONE"]);
	await expectSameAfterReload(host);
});

it.each([
	["no thinking", (path: string) => read(path)],
	["hidden thinking in every turn", (path: string) => pondering(path)],
])("keeps one row and no blank row between turns with %s", async (_name, ask) => {
	const { host } = await open();
	host.harness.setResponses([ask("a.txt"), ask("b.txt"), ask("c.txt"), turn("DONE")]);
	await host.submit("go");
	// `setHiddenThinkingLabel("")` must leave a hidden thinking block without a row or a spacer.
	expect(transcript(host)).toEqual(["", " go", "", "", "   ● Read 3 files (a.txt, +2)", "", " DONE"]);
	await expectSameAfterReload(host);
});

it("starts a new run under thinking that Pi shows in full", async () => {
	// Stock's default. Each turn's thinking sits above that turn's calls, as assistant text does.
	const { host } = await open({ settings: { hideThinkingBlock: false } });
	host.harness.setResponses([pondering("a.txt"), pondering("b.txt"), silent()]);
	await host.submit("go");
	expect(visible(host)).toEqual([" go", " Considering", A, " Considering", B]);
	await expectSameAfterReload(host);
});

it("starts a new run under the label Pi draws for hidden thinking, and joins the runs once the label is blank", async () => {
	const { host } = await open();
	// The extension restores Pi's own label in this mode, so a hidden block draws one row.
	await host.harness.session.prompt("/compact-tools thinking native");
	host.harness.setResponses([pondering("a.txt"), pondering("b.txt"), silent()]);
	await host.submit("go");
	expect(visible(host).slice(1)).toEqual([" go", " Thinking...", A, " Thinking...", B]);
	// The mode was set for this run only: a reload blanks the label again and the rows between the calls go.
	expect(texts(await reload(host))).toEqual([" go", BOTH]);
});

it("splits the run at assistant text, with the later calls below it", async () => {
	const { host } = await open();
	host.harness.setResponses([read("a.txt"), narrating("b.txt"), read("c.txt"), turn("DONE")]);
	await host.submit("go");
	expect(transcript(host)).toEqual([
		"",
		" go",
		"",
		"",
		A,
		"",
		" Looking further",
		"",
		"   ● Read 2 files (b.txt, +1)",
		"",
		" DONE",
	]);
	await expectSameAfterReload(host);
});

/** Something Pi can put on screen between two calls: how to cause it, and the rows it must draw. */
interface Between extends Scene {
	/** Runs before the first prompt. */
	before?: (stage: Stage) => void;
	/** Runs after the first call settled and before the model asks for the second one. */
	during?: (stage: Stage) => void;
	/** Runs once the first turn has ended, when the element needs an idle session. */
	idle?: (stage: Stage) => Promise<void>;
	/** The model response that carries the element, in place of a plain second call. */
	second?: FauxResponseStep;
	/** The rows between the two activity rows. */
	rows: string[];
	/** The rows a rebuild draws, when Pi does not save the element. */
	replayed?: string[];
}

const USAGE = {
	input: 1000,
	output: 10,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 1010,
	cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
};
const warm = ({ pi }: Stage) => pi.appendUsage({ kind: "cache_warm", provider: "faux", model: "faux-1", usage: USAGE });
const SKILL = '<skill name="demo" location="/skills/demo/SKILL.md">\nDo the demo.\n</skill>';

const BREAKS: Record<string, Between> = {
	"a displayed extension message": {
		idle: async ({ host, pi }) => {
			pi.sendMessage({ customType: "note", content: "VISIBLE NOTE", display: true }, { triggerTurn: true });
			await host.harness.session.waitForIdle();
			await host.settle();
		},
		second: silent(),
		rows: [" [note]", " VISIBLE NOTE"],
	},
	"a custom entry with a renderer": {
		during: ({ pi }) => pi.appendEntry("card", {}),
		rows: [" ENTRY CARD"],
	},
	"a cache-warming notice": {
		settings: { notices: { cacheWarming: true } },
		during: warm,
		rows: [" Cache warmed: $1.000"],
	},
	"a reasoning-drop notice": {
		settings: { notices: { reasoningDrops: true } },
		second: Object.assign(read("b.txt"), {
			diagnostics: [
				{
					type: "anthropic_input_transformations",
					details: { transformations: [{ type: "thinking_dropped", reason: "expired" }] },
				},
			],
		}),
		// Pi draws the notice under the turn that reported it, so the split is above the next turn.
		rows: [B, " Anthropic dropped 1 thinking block: expired (details in session)"],
		replayed: [B],
	},
	"a cache-miss notice": {
		settings: { notices: { cacheMisses: true } },
		factories: [
			(pi) => {
				// A provider with a prompt cache, and a prompt whose start changes once: the second request re-bills it.
				let requests = 0;
				pi.on("context", (event) => ({
					messages: [
						{ role: "user", content: `${requests++ === 0 ? "first" : "later"} ${"x".repeat(100_000)}`, timestamp: 0 },
						...event.messages,
					],
				}));
			},
		],
		// Stock names the session to the provider, which keys the prompt cache.
		before: ({ host }) => {
			host.harness.session.agent.sessionId = "cached";
		},
		second: read("b.txt"),
		rows: [B, " Cache miss: 25k tokens re-billed"],
	},
	"the line for a truncated response": {
		idle: continueQuietly,
		second: turn([], { stopReason: "length" }),
		rows: [" Response was truncated before completion."],
	},
	"the error line of a failed turn without calls": {
		idle: continueQuietly,
		second: turn([], { stopReason: "error", errorMessage: "boom" }),
		rows: [" Error: boom", " If this looks like a pi bug, use /bug to send a report to the developers."],
		replayed: [" Error: boom"],
	},
	"a user message": {
		idle: async ({ host }) => host.submit("more"),
		second: silent(),
		rows: [" more"],
	},
	"a skill invocation": {
		idle: async ({ host }) => {
			await host.harness.session.prompt(SKILL);
			await host.settle();
		},
		second: silent(),
		rows: [" [skill] demo (ctrl+o to expand)"],
	},
	"a shell command the user runs": {
		idle: async (stage) => {
			stage.host.input("!echo shell-output");
			stage.host.input("\r");
			await stage.shell.promise;
			await stage.host.settle();
			await continueQuietly(stage);
		},
		second: silent(),
		rows: ["─".repeat(100), " $ echo shell-output", " shell-output", "─".repeat(100)],
	},
};

it.each(Object.entries(BREAKS))("draws %s between two calls and splits the run there", async (_name, between) => {
	const stage = await open(between);
	const { host } = stage;
	between.before?.(stage);
	const third = between.second ? [read("c.txt")] : [];
	host.harness.setResponses([
		read("a.txt"),
		between.second ??
			(() => {
				between.during?.(stage);
				return read("b.txt");
			}),
		...(between.idle ? [] : [...third, silent()]),
	]);
	await host.submit("go");
	if (between.idle) {
		host.harness.setResponses([read("b.txt"), silent()]);
		await between.idle(stage);
	}
	const last = between.idle || !between.second ? B : "   ● Read c.txt · 2 lines";
	// The element is on screen, the earlier call is above it and the later call is below it.
	expect(visible(host)).toEqual([" go", A, ...between.rows, last]);
	expect(texts(await reload(host))).toEqual([" go", A, ...(between.replayed ?? between.rows), last]);
});

/** What the model calls hidden: each must draw no row, or the count would grow across something visible. */
const HIDDEN: Record<string, (stage: Stage) => void> = {
	"an extension message that is not displayed": () => {},
	"a custom entry without a renderer": ({ pi }) => pi.appendEntry("state", {}),
	"cache warming with its notice off": warm,
};

it.each(Object.entries(HIDDEN))("draws nothing for %s and keeps the run whole", async (_name, add) => {
	const stage = await open();
	const { host } = stage;
	host.harness.setResponses([read("a.txt"), silent()]);
	await host.submit("go");
	host.harness.setResponses([read("b.txt"), turn("DONE")]);
	add(stage);
	// The next turn starts from an extension message that is not displayed.
	await continueQuietly(stage);
	expect(transcript(host)).toEqual(["", " go", "", "", BOTH, "", " DONE"]);
	await expectSameAfterReload(host);
});

it("keeps a failed call in its run and an image result on its own row", async () => {
	const { host } = await open();
	host.harness.setResponses([
		read("a.txt"),
		read("b.txt"),
		read("missing.txt"),
		read("c.txt"),
		read("dot.png"),
		read("a.txt"),
		read("b.txt"),
		turn("DONE"),
	]);
	await host.submit("go");
	expect(visible(host)).toEqual([
		" go",
		"   ● Read 4 files (a.txt, +3) · 1 failed",
		"   ● Read dot.png · 1 image",
		BOTH,
		" DONE",
	]);
	await expectSameAfterReload(host);
});

/** A tool whose calls fail when the test says so. */
function gated(gate: Promise<void>, started: () => void) {
	return (pi: ExtensionAPI) => {
		pi.registerTool({
			name: "gated",
			label: "Gated",
			description: "Settles on demand",
			parameters: Type.Object({ id: Type.String() }),
			execute: async (_id, { id }) => {
				started();
				await gate;
				throw new Error(`broke ${id}`);
			},
		});
	};
}

it.each(["head", "middle", "last"])(
	"keeps a %s call that fails after its neighbours in the painted run",
	async (at) => {
		const gate = deferred<void>();
		const started = deferred<void>();
		const { host } = await open({ factories: [gated(gate.promise, started.resolve)] });
		cleanups.push(gate.resolve);
		const bad = call("gated", { id: "bad" });
		const reads = [call("read", { path: "a.txt" }), call("read", { path: "b.txt" })];
		reads.splice(["head", "middle", "last"].indexOf(at), 0, bad);
		host.harness.setResponses([calls(...reads), read("c.txt"), turn("DONE")]);
		const done = host.submit("go");
		await started.promise;
		const rows = () => host.viewport().map((row) => row.trimEnd());
		await expect.poll(rows).toContain("   ○ 3 calls · Using gated");
		gate.resolve();
		await done;
		expect(visible(host)).toEqual([" go", "   ● Read 3 files (a.txt, +2) · Used gated (bad) · 1 failed", " DONE"]);
		await expectSameAfterReload(host);
	},
);

it("paints a lone failed call as one quiet line and names the failures of a run", async () => {
	const { host } = await open();
	const say = (text: string, ...blocks: ReturnType<typeof call>[]) =>
		turn([fauxText(text), ...blocks], { stopReason: "toolUse" });
	const badEdit = () => call("edit", { path: "a.txt", edits: [{ oldText: "absent", newText: "gamma" }] });
	host.harness.setResponses([
		say("ONE", call("bash", { command: "exit 2" })),
		say("TWO", badEdit()),
		// Fails schema validation.
		say("THREE", call("grep", {})),
		say("FOUR", call("read", { path: "x" }), call("read", { path: "y" })),
		say("FIVE", call("read", { path: "a.txt" }), badEdit(), call("grep", {})),
		turn("DONE"),
	]);
	await host.submit("go");
	const quiet = [
		" go",
		" ONE",
		"   ● Ran exit 2 · exit 2",
		" TWO",
		"   ● Edited a.txt · failed",
		" THREE",
		"   ● Searched · failed",
		" FOUR",
		"   ● Read 2 files (x, +1) · 2 failed",
		" FIVE",
		"   ● Edited a.txt · Read a.txt · Searched · 2 failed",
		" DONE",
	];
	expect(visible(host)).toEqual(quiet);
	// Only the bullet says it in color, and only when nothing in the row succeeded.
	const bullet = (text: string) => {
		const at = host.viewport().findIndex((row) => row.includes(text));
		return host.terminal.getStyledLine(at)[3];
	};
	const red = bullet("Ran exit 2");
	expect(bullet("Read 2 files")).toMatchObject({ foreground: red?.foreground });
	expect(bullet("Edited a.txt · Read")?.foreground).not.toBe(red?.foreground);
	await expectSameAfterReload(host);

	// Opened, every failure shows its error.
	host.input("\x0f");
	await host.settle();
	const opened = visible(host).join("\n");
	expect(opened).toMatch(/✗ read x\n {5}ENOENT/);
	expect(opened).toMatch(/✓ read a\.txt/);
	expect(opened).toMatch(/✗ edit a\.txt\n.*Could not find/);
	expect(opened).toMatch(/✗ grep.*\n.*Validation failed/);
	host.input("\x0f");
	await host.settle();
	expect(visible(host).filter((row) => quiet.includes(row))).toEqual(quiet);
});

it("joins diff edit rows with surrounding compact activity", async () => {
	const { host } = await open();
	host.harness.setResponses([
		read("a.txt"),
		calls(call("edit", { path: "a.txt", edits: [{ oldText: "beta", newText: "gamma" }] })),
		read("b.txt"),
		silent(),
	]);
	await host.submit("go");
	expect(visible(host)).toEqual([" go", "   ● Read 2 files (a.txt, +1) · Edited a.txt"]);
	await expectSameAfterReload(host);
});

it.each(["dark", "light"].flatMap((theme) => [40, 80, 140].map((columns) => ({ theme, columns }))))(
	"paints a failed edit as one row without a background at $columns columns in the $theme theme, live and after reload",
	async ({ theme, columns }) => {
		const { host } = await open({ columns, settings: { theme } });
		host.harness.setResponses([
			calls(call("edit", { path: "a.txt", edits: [{ oldText: "absent", newText: "gamma" }] })),
			silent(),
		]);
		await host.submit("go");
		/** The row of the failed call and the blank one below it, with their painted cells. */
		const failedRows = () => {
			const rows = host.viewport();
			const at = rows.findIndex((row) => row.includes("Edited a.txt"));
			expect(rows[at]?.trimEnd()).toBe("   ● Edited a.txt · failed");
			expect(rows[at + 1]?.trim()).toBe("");
			return [at, at + 1].map((index) => ({ text: rows[index], cells: host.terminal.getStyledLine(index) }));
		};
		const live = failedRows();
		expect(new Set(live.flatMap((row) => row.cells.map((cell) => cell.background)))).toEqual(new Set([undefined]));
		// Not the `reload` helper: its status line wraps at 40 columns.
		host.input("/reload");
		host.input("\r");
		await host.settle();
		expect(host.viewport().join("")).toContain("Reloaded");
		expect(failedRows()).toEqual(live);
	},
);

it("opens a failed row into its tinted card by a click on any of its columns, and closes it again", async () => {
	const { host } = await open();
	host.harness.setResponses([read("missing.txt"), silent()]);
	await host.submit("go");
	const collapsed = visible(host);
	const title = () => host.viewport().findIndex((row) => /read missing\.txt/i.test(row));
	for (const column of [0, 3, 40]) {
		await host.click(column, title());
		// The expanded card is stock Pi's: the title without its mark.
		expect(visible(host)[1], String(column)).toBe(" read missing.txt");
		await host.click(column, title());
		expect(visible(host), String(column)).toEqual(collapsed);
	}
});

it.each(["on", "off"])(
	"keeps the calls of an interrupted turn on their own failed rows with grouping %s",
	async (grouping) => {
		const { host } = await open();
		if (grouping === "off") await host.submit("/compact-tools group off");
		host.harness.setResponses([
			read("a.txt"),
			turn([call("read", { path: "b.txt" })], { stopReason: "error", errorMessage: "boom" }),
		]);
		await host.submit("go");
		const failed = [" go", A, "   ✗ read b.txt", "     ✗ boom"];
		const chat = (rows: string[]) => rows.slice(rows.indexOf(" go"));
		expect(chat(visible(host))).toEqual([
			...failed,
			" If this looks like a pi bug, use /bug to send a report to the developers.",
		]);
		expect(chat(texts(await reload(host)))).toEqual(failed);
	},
);

it("counts a command stopped with escape as failed, below which Pi reports the interruption", async () => {
	const started = deferred<void>();
	const held = (pi: ExtensionAPI) =>
		pi.registerTool({
			name: "gated",
			label: "Gated",
			description: "Runs until it is aborted",
			parameters: Type.Object({}),
			execute: (_id, _params, signal) =>
				new Promise<never>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(new Error("Command aborted")));
					started.resolve();
				}),
		});
	const { host } = await open({ factories: [held] });
	host.harness.setResponses([read("a.txt"), calls(call("gated", {})), turn("NEVER")]);
	const done = host.submit("go");
	await started.promise;
	host.input("\x1b");
	await done;
	expect(visible(host)).toEqual([" go", "   ● Read a.txt · Used gated · 1 failed", " Operation aborted"]);
	await expectSameAfterReload(host);
});

it("puts the next call below the summary of a compaction and regroups the retained rows on a rebuild", async () => {
	const stage = await open({ settings: { compaction: { enabled: false, keepRecentTokens: 25, reserveTokens: 1000 } } });
	const { host } = stage;
	host.harness.setResponses([turn("old answer")]);
	await host.submit("first");
	host.harness.setResponses([calls(call("read", { path: "a.txt" }), call("bash", { command: "exit 2" })), silent()]);
	await host.submit("go");
	host.harness.setResponses([turn("SUMMARY"), read("b.txt"), silent()]);
	await host.harness.session.compact();
	await continueQuietly(stage);
	// Live, Pi redraws the retained rows above its summary.
	const summary = [" [compaction]", expect.stringMatching(/^ Compacted from [\d,]+ tokens \(ctrl\+o to expand\)$/)];
	expect(visible(host)).toEqual([" go", "   ● Ran exit 2 · Read a.txt · 1 failed", ...summary, B]);
	// A rebuild draws the summary first, so nothing separates the two calls any more.
	expect(texts(await reload(host))).toEqual([
		...summary,
		" go",
		"   ● Read 2 files (a.txt, +1) · Ran exit 2 · 1 failed",
	]);
});

it("replays a resumed session to the rows the live session painted, and splits at a branch summary", async () => {
	const first = await open();
	first.host.harness.setResponses([
		read("a.txt"),
		pondering("b.txt"),
		narrating("c.txt"),
		read("missing.txt"),
		read("a.txt"),
		silent(),
	]);
	await first.host.submit("go");
	const live = painted(first.host);
	const run = "   ● Read 3 files (c.txt, +2) · 1 failed";
	expect(texts(live)).toEqual([" go", BOTH, " Looking further", run]);
	const { sessionManager } = first.host.harness;
	await first.host.dispose();

	const resumed = await open({ sessionManager });
	expect(painted(resumed.host)).toEqual(live);

	// Leaving a branch saves a summary at the leaf. Pi draws it when the session is next opened.
	sessionManager.branchWithSummary(sessionManager.getLeafId(), "Tried the other way");
	await resumed.host.dispose();
	const branched = await open({ sessionManager });
	branched.host.harness.setResponses([read("b.txt"), silent()]);
	await continueQuietly(branched);
	expect(visible(branched.host).slice(texts(live).length - 1)).toEqual([
		run,
		" [branch]",
		" Branch summary (ctrl+o to expand)",
		B,
	]);
});

it("regroups the rows on screen when thinking is switched to visible", async () => {
	const stage = await open();
	const { host } = stage;
	host.harness.setResponses([pondering("a.txt"), pondering("b.txt"), silent()]);
	await host.submit("go");
	expect(visible(host)).toEqual([" go", BOTH]);
	// ctrl+t: Pi reveals the thinking in the rows it already has and sends extensions no event.
	host.input("\x14");
	host.harness.setResponses([pondering("c.txt"), silent()]);
	await continueQuietly(stage);
	expect(visible(host)).toEqual([
		" go",
		" Considering",
		A,
		" Considering",
		B,
		" Thinking blocks: visible",
		" Considering",
		"   ● Read c.txt · 2 lines",
	]);
});

it("ends the run at a card drawn while a call runs, when thinking was switched before the turn was saved", async () => {
	const stage = await open({
		factories: [
			(pi) => {
				let switched = false;
				let drawn = false;
				// After this extension's own handler and before Pi saves the turn.
				pi.on("message_end", (event) => {
					if (switched || event.message.role !== "assistant") return;
					switched = true;
					stage.host.input("\x14");
				});
				pi.on("tool_execution_start", () => {
					if (!drawn) pi.appendEntry("card", {});
					drawn = true;
				});
			},
		],
	});
	const { host } = stage;
	host.harness.setResponses([read("a.txt"), read("b.txt"), silent()]);
	await host.submit("go");
	expect(visible(host)).toEqual([" go", A, " Thinking blocks: visible", " ENTRY CARD", B]);
});

it("cannot see a status line Pi draws for `ctx.ui.notify`, so the run stays whole above it", async () => {
	// A known gap, pinned so that a change in either direction is noticed. Pi tells extensions nothing
	// about status lines and does not save them, so the count grows above the line and a rebuild drops it.
	const stage = await open();
	const { host } = stage;
	host.harness.setResponses([
		read("a.txt"),
		() => {
			stage.ui.notify("HEADS UP", "info");
			return read("b.txt");
		},
		silent(),
	]);
	await host.submit("go");
	expect(visible(host)).toEqual([" go", BOTH, " HEADS UP"]);
	expect(texts(await reload(host))).toEqual([" go", BOTH]);
});

it("cannot see a thinking block the user hides with a click, so the run stays split around it", async () => {
	// A known gap, pinned so that a change in either direction is noticed. Pi keeps a clicked block's
	// visibility inside the message row and tells extensions nothing, so the calls below it start their own count.
	const stage = await open({ settings: { hideThinkingBlock: false } });
	const { host } = stage;
	host.harness.setResponses([pondering("a.txt"), pondering("b.txt"), silent()]);
	await host.submit("go");
	expect(visible(host)).toEqual([" go", " Considering", A, " Considering", B]);
	const second = host
		.viewport()
		.map((row) => row.trimEnd())
		.lastIndexOf(" Considering");
	await host.click(2, second);
	// The block is gone and nothing is drawn in its place, yet the two rows do not join.
	expect(visible(host)).toEqual([" go", " Considering", A, B]);
	host.harness.setResponses([read("c.txt"), silent()]);
	await continueQuietly(stage);
	expect(visible(host)).toEqual([" go", " Considering", A, "   ● Read 2 files (b.txt, +1)"]);
});

/** Helper extension registering a quiet block-row `Agent` tool (matching subagents' contract). */
function quietAgentFactory(
	options: {
		tickText?: () => string;
		onInvalidate?: (fn: (() => void) | undefined) => void;
		onRuntime?: (runtime: CompactRuntime) => void;
	} = {},
) {
	return (pi: ExtensionAPI) => {
		pi.events.on(BLOCK_ROWS_QUERY_EVENT, (query) => {
			if (!isBlockRowsQuery(query)) return;
			query.register("Agent", (ctx) => {
				if (ctx.isError || ctx.expanded) return false;
				const details = ctx.result?.details as { status?: string } | undefined;
				return details?.status !== "error";
			});
		});
		pi.registerTool({
			name: "Agent",
			label: "Agent",
			description: "Quiet block-row Agent",
			parameters: Type.Object({
				task: Type.Optional(Type.String()),
				fail: Type.Optional(Type.Boolean()),
			}),
			execute: async (_id, params) => {
				const p = params as { task?: string; fail?: boolean };
				return {
					content: [{ type: "text", text: p.fail ? "agent failed" : `done ${p.task ?? "work"}` }],
					details: { status: p.fail ? "error" : "completed" },
				};
			},
			renderShell: "self",
			renderCall(args, _theme, ctx) {
				options.onRuntime?.(currentRuntime());
				options.onInvalidate?.(ctx.invalidate);
				const task = (args as { task?: string }).task ?? "work";
				const extra = options.tickText ? ` · ${options.tickText()}` : "";
				const line = ctx.expanded ? ` ▾ Explore  ${task}${extra}` : `   ● Explore  ${task}${extra}`;
				return { render: () => [line], invalidate() {} };
			},
			renderResult(result, { expanded }, _theme, ctx) {
				options.onInvalidate?.(ctx.invalidate);
				const details = result.details as { status?: string } | undefined;
				const text = result.content.find((p): p is { type: "text"; text: string } => p.type === "text")?.text ?? "";
				if (details?.status === "error") {
					return { render: () => [`   ✕ Explore  ${text}`], invalidate() {} };
				}
				if (!expanded) return { render: () => [], invalidate() {} };
				return { render: () => [`   ${text}`], invalidate() {} };
			},
		});
	};
}

it("joins group, Agent, group and edit into one block with one blank above and none inside, matching reload", async () => {
	const stage = await open({ factories: [quietAgentFactory()] });
	const { host } = stage;
	host.harness.setResponses([
		calls(call("read", { path: "a.txt" }), call("read", { path: "b.txt" })),
		calls(call("Agent", { task: "scan" })),
		calls(call("read", { path: "c.txt" }), call("edit", { path: "a.txt", oldText: "alpha", newText: "ALPHA" })),
		turn("DONE"),
	]);
	await host.submit("go");
	expect(transcript(host)).toEqual([
		"",
		" go",
		"",
		"",
		"   ● Read 2 files (a.txt, +1)",
		"   ● Explore  scan",
		"   ● Edited a.txt · Read c.txt",
		"",
		" DONE",
	]);
	await expectSameAfterReload(host);
});

it("shows the stats of a failed call that stands between two Agents of its block, live and after reload", async () => {
	const { host } = await open({ factories: [quietAgentFactory()] });
	host.harness.setResponses([
		calls(call("Agent", { task: "one" }), call("bash", { command: "exit 2" }), call("Agent", { task: "two" })),
		silent(),
	]);
	await host.submit("go");
	expect(visible(host)).toEqual([" go", "   ● Explore  one", "   ● Ran exit 2 · exit 2", "   ● Explore  two"]);
	await expectSameAfterReload(host);
});

it("detaches a failed Agent with a blank before it and matches reload", async () => {
	const stage = await open({ factories: [quietAgentFactory()] });
	const { host } = stage;
	host.harness.setResponses([
		read("a.txt"),
		calls(call("Agent", { task: "broken", fail: true })),
		read("b.txt"),
		turn("DONE"),
	]);
	await host.submit("go");
	expect(transcript(host)).toEqual([
		"",
		" go",
		"",
		"",
		A,
		"",
		"   ● Explore  broken",
		"   ✕ Explore  agent failed",
		"",
		B,
		"",
		" DONE",
	]);
	await expectSameAfterReload(host);
});

it("expanded Agent row (ctrl+o) is NOT a block member and renders standalone, matching reload and re-joining on collapse", async () => {
	const stage = await open({ factories: [quietAgentFactory()] });
	const { host } = stage;
	host.harness.setResponses([read("a.txt"), calls(call("Agent", { task: "scan" })), read("b.txt"), turn("DONE")]);
	await host.submit("go");
	expect(transcript(host).slice(-6)).toEqual([
		"",
		"   ● Read a.txt",
		"   ● Explore  scan",
		"   ● Read b.txt",
		"",
		" DONE",
	]);

	// Expand with ctrl+o: Agent is no longer quiet, so it leaves the block and renders standalone.
	host.input("\x0f");
	await host.settle();
	const rows = transcript(host);
	const agentIndex = rows.findIndex((row) => row.includes("▾ Explore  scan"));
	expect(agentIndex).toBeGreaterThan(0);
	expect(rows[agentIndex - 1]).toBe("");
	expect(rows[agentIndex + 1]).toContain("done scan");
	expect(rows[agentIndex + 2]).toBe("");
	// Live includes Pi's transient "Tool output: expanded" status line below DONE; reload preserves the layout above it.
	const liveWithoutToast = painted(host).slice(0, -2);
	expect(await reload(host)).toEqual(liveWithoutToast);

	// Collapse back with ctrl+o: Agent is quiet again and re-joins the block.
	host.input("\x0f");
	await host.settle();
	const collapsedRows = transcript(host);
	const readAIndex = collapsedRows.indexOf("   ● Read a.txt");
	expect(readAIndex).toBeGreaterThan(0);
	expect(collapsedRows.slice(readAIndex - 1, readAIndex + 4)).toEqual([
		"",
		"   ● Read a.txt",
		"   ● Explore  scan",
		"   ● Read b.txt",
		"",
	]);
});

it("pending plan_mode_question awaiting an answer is NOT a block member; once answered it joins the block and matches reload", async () => {
	let answerQuestion!: () => void;
	const pending = new Promise<void>((resolve) => {
		answerQuestion = resolve;
	});
	let questionStarted!: () => void;
	const started = new Promise<void>((resolve) => {
		questionStarted = resolve;
	});

	const planQuestionFactory = (pi: ExtensionAPI) => {
		pi.events.on(BLOCK_ROWS_QUERY_EVENT, (query) => {
			if (!isBlockRowsQuery(query)) return;
			query.register("plan_mode_question", (ctx) => {
				if (ctx.isError || ctx.expanded) return false;
				return ctx.isPartial !== true && ctx.result !== undefined;
			});
		});
		pi.registerTool({
			name: "plan_mode_question",
			label: "Plan Question",
			description: "Ask a plan question",
			parameters: Type.Object({ header: Type.String() }),
			renderShell: "self",
			async execute(_id, params) {
				const { header } = params as { header: string };
				questionStarted();
				await pending;
				return {
					content: [{ type: "text" as const, text: `${header} -> Small` }],
					details: { answered: true, summary: `${header} → Small` },
				};
			},
			renderCall(args, _theme, ctx) {
				const header = String((args as { header?: unknown }).header ?? "");
				const s = ctx.state as { summary?: string };
				return {
					render: () => [`   ${ctx.isPartial ? "○" : "●"} plan question · ${s.summary ?? header}`],
					invalidate() {},
				};
			},
			renderResult(result, _opts, _theme, ctx) {
				const s = ctx.state as { summary?: string };
				const details = result.details as { summary?: string } | undefined;
				if (details?.summary) s.summary = details.summary;
				return {
					render: () => [],
					invalidate() {},
				};
			},
		});
	};

	const stage = await open({ factories: [planQuestionFactory] });
	const { host } = stage;
	host.harness.setResponses([
		read("a.txt"),
		calls(call("plan_mode_question", { header: "Scope" })),
		read("b.txt"),
		turn("DONE"),
	]);

	const submitting = host.harness.session.prompt("go");
	try {
		await started;
		await host.settle();

		// While awaiting the user's answer, plan_mode_question is NOT a block member: blank line separates it from Read a.txt.
		const pendingRows = host.viewport().map((row) => row.trimEnd());
		const pendingReadA = pendingRows.findIndex((row) => row.includes("Read a.txt"));
		expect(pendingReadA).toBeGreaterThan(0);
		expect(pendingRows[pendingReadA + 1]).toBe("");
		expect(pendingRows[pendingReadA + 2]).toContain("plan question · Scope");
	} finally {
		answerQuestion();
		await submitting;
	}
	await host.settle();
	const finalRows = transcript(host);
	const readAIndex = finalRows.indexOf("   ● Read a.txt");
	expect(readAIndex).toBeGreaterThan(0);
	expect(finalRows.slice(readAIndex - 1, readAIndex + 4)).toEqual([
		"",
		"   ● Read a.txt",
		"   ● plan question · Scope → Small",
		"   ● Read b.txt",
		"",
	]);
	await expectSameAfterReload(host);
});

it("ticking Agent inside a block repaints the head and keeps rows in place", async () => {
	let tickLabel = "tick-1";
	let tickInvalidate: (() => void) | undefined;
	const stage = await open({
		factories: [
			quietAgentFactory({
				tickText: () => tickLabel,
				onInvalidate: (fn) => {
					tickInvalidate = fn;
				},
			}),
		],
	});
	const { host } = stage;
	host.harness.setResponses([read("a.txt"), calls(call("Agent", { task: "live" })), read("b.txt"), turn("DONE")]);
	await host.submit("go");
	expect(transcript(host)).toEqual([
		"",
		" go",
		"",
		"",
		"   ● Read a.txt",
		"   ● Explore  live · tick-1",
		"   ● Read b.txt",
		"",
		" DONE",
	]);
	tickLabel = "tick-2";
	tickInvalidate?.();
	await host.settle();
	expect(transcript(host)).toEqual([
		"",
		" go",
		"",
		"",
		"   ● Read a.txt",
		"   ● Explore  live · tick-2",
		"   ● Read b.txt",
		"",
		" DONE",
	]);
});

it("repaints the active head behind a suspended member and after it rejoins", async () => {
	let runtime: CompactRuntime | undefined;
	let tickLabel = "tick-1";
	let tickInvalidate: (() => void) | undefined;
	const stage = await open({
		factories: [
			quietAgentFactory({
				tickText: () => tickLabel,
				onInvalidate: (fn) => {
					tickInvalidate = fn;
				},
				onRuntime: (value) => {
					runtime = value;
				},
			}),
		],
	});
	const { host } = stage;
	host.harness.setResponses([
		read("a.txt"),
		read("b.txt"),
		read("c.txt"),
		calls(call("Agent", { task: "live" })),
		turn("DONE"),
	]);
	await host.submit("go");
	expect(runtime).toBeDefined();
	const activeRuntime = runtime as CompactRuntime;
	const suspended = [...activeRuntime.members.values()].find(
		(member) => (member.args as { path?: string }).path === "b.txt",
	);
	expect(suspended).toBeDefined();
	withRuntime(activeRuntime, () => setMemberSuspended(suspended, true));
	await host.settle();
	const before = transcript(host);
	expect(before.some((line) => line.includes("tick-1"))).toBe(true);
	tickLabel = "tick-2";
	tickInvalidate?.();
	await host.settle();
	expect(transcript(host)).toEqual(before.map((line) => line.replace("tick-1", "tick-2")));
	withRuntime(activeRuntime, () => setMemberSuspended(suspended, false));
	await host.settle();
	const rejoined = transcript(host);
	expect(rejoined.some((line) => line.includes("tick-2"))).toBe(true);
	tickLabel = "tick-3";
	tickInvalidate?.();
	await host.settle();
	expect(transcript(host)).toEqual(rejoined.map((line) => line.replace("tick-2", "tick-3")));
});

it("keeps a joined block intact at narrow widths and across ctrl+o", async () => {
	const stage = await open({
		factories: [quietAgentFactory()],
	});
	const { host } = stage;
	host.resize(30, 40);
	host.harness.setResponses([read("a.txt"), calls(call("Agent", { task: "scan" })), read("b.txt"), turn("DONE")]);
	await host.submit("go");
	const collapsed = transcript(host);
	const firstRow = collapsed.findIndex((row) => row.includes("Read a.txt"));
	expect(firstRow).toBeGreaterThan(0);
	expect(collapsed[firstRow - 1]).toBe("");
	expect(collapsed[firstRow + 1]).toContain("Explore");
	expect(collapsed[firstRow + 2]).toContain("Read b.txt");
	expect(collapsed[firstRow + 3]).toBe("");
	host.input("\x0f");
	await host.settle();
	const expanded = transcript(host);
	const doneIndex = expanded.indexOf(" DONE");
	expect(expanded[doneIndex - 1]).toBe("");
	expect(expanded[doneIndex - 2]).not.toBe("");
});

it("joins quiet Plan tools into the block and detaches them on error, matching reload", async () => {
	const stage = await open({
		factories: [
			(pi) => {
				pi.events.on(BLOCK_ROWS_QUERY_EVENT, (query) => {
					if (!isBlockRowsQuery(query)) return;
					query.register("plan_mode_question", (ctx) => !ctx.isError);
				});
				pi.registerTool({
					name: "plan_mode_question",
					label: "plan_mode_question",
					description: "Synthetic plan question",
					parameters: Type.Object({ header: Type.String(), fail: Type.Optional(Type.Boolean()) }),
					execute: async (_id, params) => {
						const p = params as { header: string; fail?: boolean };
						if (p.fail) throw new Error("plan inactive");
						return { content: [{ type: "text", text: `answered ${p.header}` }], details: {} };
					},
					renderShell: "self",
					renderCall(args, _theme, ctx) {
						const h = (args as { header: string }).header;
						return {
							render: () => [ctx.isError ? `   ✕ plan question · ${h}` : `   ● plan question · ${h}`],
							invalidate() {},
						};
					},
					renderResult: () => ({ render: () => [], invalidate() {} }),
				});
			},
		],
	});
	const { host } = stage;
	host.harness.setResponses([
		read("a.txt"),
		calls(call("plan_mode_question", { header: "Scope" })),
		read("b.txt"),
		turn("DONE"),
	]);
	await host.submit("go");
	expect(transcript(host)).toEqual([
		"",
		" go",
		"",
		"",
		"   ● Read a.txt",
		"   ● plan question · Scope",
		"   ● Read b.txt",
		"",
		" DONE",
	]);
	await expectSameAfterReload(host);
});

it("/compact-tools group off disables blocks and restores standalone rows with stock spacers", async () => {
	const stage = await open({ factories: [quietAgentFactory()] });
	const { host } = stage;
	await host.submit("/compact-tools group off");
	host.harness.setResponses([read("a.txt"), calls(call("Agent", { task: "solo" })), read("b.txt"), turn("DONE")]);
	await host.submit("go");
	const rows = transcript(host);
	const aIdx = rows.indexOf(A);
	expect(aIdx).toBeGreaterThan(0);
	expect(rows.slice(aIdx)).toEqual([A, "", "   ● Explore  solo", "", B, "", " DONE"]);
});
