/**
 * A run draws a block-row member itself, outside the `try` Pi has around a row's renderers, and Pi
 * has none around a component's `invalidate` on any row. So these drive stock `InteractiveMode`: a
 * throw that reaches one of its frames or one of our repaints ends the process.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionManager, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Component, stripTerminalSequences, Text } from "@earendil-works/pi-tui";
import { fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { chatOf, createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { Type } from "@sinclair/typebox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import registerCompactTools from "../../src/index.ts";
import { BLOCK_ROWS_QUERY_EVENT, isBlockRowsQuery, isExportCall } from "../../src/row.ts";
import { calls, click, WIDTH } from "./helpers.ts";

const cleanups: (() => unknown)[] = [];
/** Exit statuses the host asked for. A frame that throws ends Pi with 1. */
let exits: unknown[] = [];

beforeEach(() => {
	exits = [];
	// Recorded instead of made, so that the case fails and the ones after it still run.
	vi.spyOn(process, "exit").mockImplementation(((status?: unknown) => void exits.push(status)) as never);
	// An inherited config path would change the grouping rules under test.
	vi.stubEnv("PI_COMPACT_TOOLS_CONFIG", "");
});

afterEach(async () => {
	// Soft, and first: disposing a host that already stopped fails too, and would hide this.
	expect.soft(exits, "the host ended the process").toEqual([]);
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

/** Where a tool can throw while Pi draws: its two renderers, and the `render` of what each returns. */
const FAULTS = ["renderCall", "renderResult", "callRender", "resultRender"] as const;
/** And when Pi invalidates what each returned. */
const INVALIDATE_FAULTS = ["callInvalidate", "resultInvalidate"] as const;
type Fault = (typeof FAULTS)[number] | (typeof INVALIDATE_FAULTS)[number];
type Method = "renderCall" | "renderResult";

const parameters = Type.Object({ tag: Type.String() });
type Flaky = ToolDefinition<typeof parameters>;

/** Register `flaky` as a block-row tool that draws with `drawing`. */
function registerFlaky(pi: ExtensionAPI, drawing: Pick<Flaky, "execute" | "renderCall" | "renderResult">): void {
	pi.events.on(BLOCK_ROWS_QUERY_EVENT, (query) => {
		if (isBlockRowsQuery(query)) query.register("flaky", () => true);
	});
	pi.registerTool({ name: "flaky", label: "flaky", description: "flaky", parameters, ...drawing });
}

/**
 * The block-row tool `flaky`. Its renderers reuse `lastComponent` as Pi's own do, so a component
 * that is not theirs makes them throw. The call tagged `bad` throws wherever {@link arm} says.
 */
function flaky({ renderers = ["renderCall", "renderResult"] as readonly Method[], failing = false } = {}) {
	let fault: Fault | undefined;
	let left = 0;
	/** Draws of the `bad` call, to tell a repaint loop. */
	let draws = 0;
	/** Components a renderer was handed that it did not return for this call before. */
	const foreign: unknown[] = [];
	/** Live draws a renderer would have taken for `/export`, which plan-mode and subagents ask. */
	const exportLike: string[] = [];
	const boom = (at: Fault) => {
		if (fault !== at || left === 0) return;
		left--;
		throw new Error(`${at} boom`);
	};
	class Line extends Text {
		owner = "";
		part: "call" | "result" = "call";
		override render(width: number): readonly string[] {
			if (this.owner.endsWith(" bad")) boom(`${this.part}Render`);
			return super.render(width);
		}
		override invalidate(): void {
			if (this.owner.endsWith(" bad")) boom(`${this.part}Invalidate`);
			super.invalidate();
		}
	}
	const draw = (method: Method, tag: string, lastComponent: Component | undefined): Component => {
		const owner = `${method} ${tag}`;
		if (tag === "bad") {
			draws++;
			boom(method);
		}
		if (lastComponent && (lastComponent as Line).owner !== owner) foreign.push(lastComponent);
		const line = (lastComponent ?? new Line("", 0, 0)) as Line;
		line.owner = owner;
		line.part = method === "renderCall" ? "call" : "result";
		line.setText(`own ${owner}`);
		return line;
	};
	const extension = (pi: ExtensionAPI) => {
		registerFlaky(pi, {
			execute: async (_id, { tag }) => {
				if (tag === "fail" || (failing && tag === "bad")) throw new Error(`output ${tag}`);
				return { content: [{ type: "text", text: `output ${tag}` }], details: {} };
			},
			...(renderers.includes("renderCall") && {
				renderCall: (args, _theme, context) => {
					const { tag } = args as { tag: string };
					if (isExportCall(context)) exportLike.push(tag);
					return draw("renderCall", tag, context.lastComponent);
				},
			}),
			...(renderers.includes("renderResult") && {
				renderResult: (_result, _options, _theme, context) =>
					draw("renderResult", (context.args as { tag: string }).tag, context.lastComponent),
			}),
		});
	};
	const arm = (at: Fault, times: number) => {
		fault = at;
		left = times;
	};
	return { extension, arm, foreign, exportLike, draws: () => draws };
}

async function open(tool: (pi: ExtensionAPI) => void, sessionManager?: SessionManager) {
	const scratch = makeOwnedTempDir("block-row-");
	cleanups.push(scratch.remove);
	const cwd = sessionManager?.getCwd() ?? join(scratch.dir, "repo");
	if (!sessionManager) {
		mkdirSync(cwd);
		for (const name of ["a.txt", "b.txt", "c.txt", "d.txt"]) writeFileSync(join(cwd, name), "alpha\nbeta\n");
	}
	let ui: ExtensionContext["ui"] | undefined;
	const host = await createInteractiveHarness({
		cwd,
		columns: WIDTH,
		rows: 50,
		sessionManager,
		initialActiveToolNames: ["read", "flaky"],
		settings: { hideThinkingBlock: true, terminal: { showImages: false } },
		extensionFactories: [
			registerCompactTools,
			(pi) => {
				pi.on("session_start", (_event, ctx) => {
					ui = ctx.ui;
				});
			},
			tool,
		],
	});
	cleanups.push(() => host.dispose());
	let chat: Component | undefined;
	const transcript = () => {
		chat ??= chatOf(host.tui);
		return chat;
	};
	/** A frame of the transcript without blanks, durations or what stands above the calls. */
	const clean = (frame: readonly string[]): string[] => {
		const lines = frame
			.map((line) =>
				stripTerminalSequences(line)
					.replace(/ · [\d.]+m?s\b/, "")
					.trim(),
			)
			.filter((line) => line && !line.startsWith("Tool output: "));
		return lines.slice(lines.indexOf("go") + 1);
	};
	const rows = () => clean(transcript().render(WIDTH));
	/** Lets Pi draw frames of its own, on its timer, where a throw ends the process. */
	const paint = async () => {
		await host.settle();
		await new Promise((resolve) => setTimeout(resolve, 50));
		await host.settle();
	};
	/** The frames Pi draws of the transcript while `action` runs. */
	const frames = async (action: () => unknown): Promise<string[][]> => {
		const target = transcript();
		const render = target.render.bind(target);
		const seen: string[][] = [];
		const spy = vi.spyOn(target, "render").mockImplementation((width) => {
			const frame = render(width);
			seen.push(clean(frame));
			return frame;
		});
		try {
			await action();
			await paint();
		} finally {
			spy.mockRestore();
		}
		return seen;
	};
	const expand = async (expanded: boolean) => {
		(ui as ExtensionContext["ui"]).setToolsExpanded(expanded);
		await paint();
	};
	const run = async (...turns: ReturnType<typeof calls>[]) => {
		host.harness.setResponses([...turns, fauxAssistantMessage("Done")]);
		await host.submit("go");
		await paint();
	};
	return { host, rows, expand, run, paint, frames };
}

const read = (path: string) => fauxToolCall("read", { path });
const call = (tag: string) => fauxToolCall("flaky", { tag });

/** Where the `bad` call stands in its run, with the rows before and after it when collapsed. */
const POSITIONS = {
	head: { calls: [call("bad"), read("a.txt"), read("b.txt")], before: [], after: ["● Read 2 files (a.txt, +1)"] },
	middle: {
		calls: [read("a.txt"), read("b.txt"), call("bad"), read("c.txt"), read("d.txt")],
		before: ["● Read 2 files (a.txt, +1)"],
		after: ["● Read 2 files (c.txt, +1)"],
	},
	last: { calls: [read("a.txt"), read("b.txt"), call("bad")], before: ["● Read 2 files (a.txt, +1)"], after: [] },
	alone: { calls: [call("bad")], before: [], after: [] },
};
type Position = keyof typeof POSITIONS;

/** The collapsed rows of the `bad` call: Pi's fallback for what threw, else the tool's own. */
function badRows(fault: Fault | undefined, expanded = false): string[] {
	const callFailed = fault === "renderCall" || fault?.startsWith("call");
	const resultFailed = fault === "renderResult" || fault?.startsWith("result");
	const fallback = expanded ? ["flaky", "tag: bad"] : ['flaky tag="bad"'];
	return [...(callFailed ? fallback : ["own renderCall bad"]), resultFailed ? "output bad" : "own renderResult bad"];
}

/** Both painted forms, then collapsed again: the failed row stands between its neighbours. */
async function expectRows(scene: Awaited<ReturnType<typeof open>>, position: Position, fault: Fault | undefined) {
	const { before, after } = POSITIONS[position];
	const collapsed = [...before, ...badRows(fault), ...after, "Done"];
	expect(scene.rows()).toEqual(collapsed);
	await scene.expand(true);
	const expanded = scene.rows();
	const from = expanded.indexOf(badRows(fault, true)[0] as string);
	const shown = badRows(fault, true);
	expect(expanded.slice(from, from + shown.length)).toEqual(shown);
	const names = (lines: string[]) => lines.flatMap((line) => line.match(/[a-d]\.txt(?= ·)/g) ?? []);
	const paths = POSITIONS[position].calls.map((part) => (part.arguments as { path?: string }).path);
	const at = paths.indexOf(undefined);
	expect(names(expanded.slice(0, from))).toEqual(paths.slice(0, at));
	expect(names(expanded.slice(from))).toEqual(paths.slice(at + 1));
	await scene.expand(false);
	expect(scene.rows()).toEqual(collapsed);
}

it.each(
	(Object.keys(POSITIONS) as Position[]).flatMap((position) =>
		FAULTS.flatMap((fault) => [1, Number.POSITIVE_INFINITY].map((times) => [position, fault, times] as const)),
	),
)("draws a %s call that throws from its start in %s %s times", async (position, fault, times) => {
	const tool = flaky();
	const scene = await open(tool.extension);
	tool.arm(fault, times);
	await scene.run(calls(...POSITIONS[position].calls));
	// Pi calls a renderer again at the next update, so one failure there is soon forgotten. A
	// component that throws while rendering is not tried again.
	const retried = times === 1 && (fault === "renderCall" || fault === "renderResult");
	await expectRows(scene, position, retried ? undefined : fault);
	expect(tool.foreign.length).toBe(0);
	expect(tool.exportLike).toEqual([]);
});

// A failed call has left its run before anything draws it, and must still stand where it was made.
it.each(
	(Object.keys(POSITIONS) as Position[]).flatMap((position) => FAULTS.map((fault) => [position, fault] as const)),
)("draws a failed %s call whose %s always throws", async (position, fault) => {
	const tool = flaky({ failing: true });
	const scene = await open(tool.extension);
	tool.arm(fault, Number.POSITIVE_INFINITY);
	await scene.run(calls(...POSITIONS[position].calls));
	await expectRows(scene, position, fault);
});

it.each(
	[false, true].flatMap((expanded) =>
		(["head", "middle", "last"] as const).flatMap((position) =>
			FAULTS.flatMap((fault) =>
				[1, Number.POSITIVE_INFINITY].map((times) => [expanded, position, fault, times] as const),
			),
		),
	),
)(
	"leaves out of the frame it throws in (expanded: %s) a %s call, %s %s times",
	async (expanded, position, fault, times) => {
		const tool = flaky();
		const scene = await open(tool.extension);
		await scene.run(calls(...POSITIONS[position].calls));
		const { before, after } = POSITIONS[position];
		// The run draws every member's components anew in each frame.
		if (expanded) await scene.expand(true);
		expect(scene.rows().join("\n")).toContain("own renderResult bad");

		const [during = [], next = []] = await scene.frames(() => {
			tool.arm(fault, times);
			scene.host.tui.requestRender(true);
		});
		// The frame in which the tool throws is drawn without the call, its neighbours in place.
		expect(during.join("\n")).not.toContain("bad");
		expect(during.filter((line) => line.includes("Read"))).not.toEqual([]);

		// The next one has it, with Pi's fallback for what threw.
		const shown = times === 1 && (fault === "renderCall" || fault === "renderResult") ? undefined : fault;
		const from = next.indexOf(badRows(shown, expanded)[0] as string);
		expect(next.slice(from, from + badRows(shown, expanded).length)).toEqual(badRows(shown, expanded));
		if (expanded) await scene.expand(false);
		expect(scene.rows()).toEqual([...before, ...badRows(shown), ...after, "Done"]);
		// A settled row asks its renderers for nothing more, however often the screen paints.
		const draws = tool.draws();
		for (let frame = 0; frame < 3; frame++) await scene.paint();
		expect(tool.draws()).toBe(draws);
		await expectRows(scene, position, shown);
	},
);

it.each(
	(Object.keys(POSITIONS) as Position[]).flatMap((position) =>
		(["renderCall", "renderResult"] as const).map((method) => [position, method] as const),
	),
)("keeps the arguments of a failed %s call of a tool with only a throwing %s", async (position, method) => {
	const tool = flaky({ renderers: [method], failing: true });
	const scene = await open(tool.extension);
	tool.arm(method, Number.POSITIVE_INFINITY);
	await scene.run(calls(...POSITIONS[position].calls));

	const { before, after } = POSITIONS[position];
	expect(scene.rows()).toEqual([...before, 'flaky tag="bad"', "output bad", ...after, "Done"]);
});

// A failed call is in no run by the time it is expanded, so nothing but the throw repaints its row.
it("repaints a row in no run when the only renderer of its tool first throws", async () => {
	const tool = flaky({ renderers: ["renderResult"], failing: true });
	const scene = await open(tool.extension);
	await scene.run(calls(read("a.txt"), call("bad")));
	expect(scene.rows()).toEqual(["● Read a.txt · 2 lines", "own renderResult bad", "Done"]);

	tool.arm("renderResult", Number.POSITIVE_INFINITY);
	await scene.expand(true);

	const rows = scene.rows();
	expect(rows.slice(rows.indexOf("flaky"), -1)).toEqual(["flaky", "tag: bad", "output bad"]);
});

it.each(["head", "middle", "last"] as const)("hands a %s call only its own earlier components", async (position) => {
	const tool = flaky();
	const scene = await open(tool.extension);
	await scene.run(calls(...POSITIONS[position].calls));
	await expectRows(scene, position, undefined);
	expect(tool.foreign.length).toBe(0);
	expect(tool.exportLike).toEqual([]);
});

it("hands a call that leaves its run for a failed result only its own components", async () => {
	const tool = flaky();
	const scene = await open(tool.extension);
	await scene.run(calls(read("a.txt"), read("b.txt"), call("fail")));

	expect(scene.rows()).toEqual(["● Read 2 files (a.txt, +1)", "own renderCall fail", "own renderResult fail", "Done"]);
	expect(tool.foreign.length).toBe(0);
	expect(tool.exportLike).toEqual([]);
});

it.each(
	(["last", "alone"] as const).flatMap((position) =>
		(["renderCall", "renderResult"] as const).map((method) => [position, method] as const),
	),
)("draws both of Pi's fallbacks for a %s tool with only a throwing %s", async (position, method) => {
	const tool = flaky({ renderers: [method] });
	const scene = await open(tool.extension);
	tool.arm(method, Number.POSITIVE_INFINITY);
	await scene.run(calls(...POSITIONS[position].calls));

	expect(scene.rows()).toEqual([...POSITIONS[position].before, 'flaky tag="bad"', "output bad", "Done"]);
});

it.each(FAULTS)("stays drawn and stops repainting when thinking is switched after a throwing %s", async (fault) => {
	const tool = flaky();
	const scene = await open(tool.extension);
	tool.arm(fault, Number.POSITIVE_INFINITY);
	await scene.run(calls(...POSITIONS.middle.calls));

	// ctrl+t, then a turn: Pi sends extensions no event for the switch, so the next call regroups.
	scene.host.input("\x14");
	await scene.paint();
	await scene.run(calls(read("a.txt")));
	const { before, after } = POSITIONS.middle;
	const turn = [...before, ...badRows(fault), ...after, "Done"];
	expect(scene.rows().slice(0, turn.length)).toEqual(turn);
	const draws = tool.draws();
	for (let frame = 0; frame < 3; frame++) await scene.paint();
	expect(tool.draws()).toBe(draws);
});

it("draws each of two calls that throw in one run where it was made", async () => {
	const tool = flaky();
	const scene = await open(tool.extension);
	tool.arm("callRender", Number.POSITIVE_INFINITY);
	await scene.run(
		calls(read("a.txt"), call("bad"), read("b.txt"), read("c.txt"), call("bad"), call("good"), read("d.txt")),
	);

	const bad = badRows("callRender");
	const rows = scene.rows();
	expect(rows.slice(0, 6)).toEqual(["● Read a.txt · 2 lines", ...bad, "● Read 2 files (b.txt, +1)", ...bad]);
	expect(rows.slice(6).join("\n")).toContain("own renderCall good");
	expect(rows.slice(6).join("\n")).toContain("d.txt");
});

it.each(
	(Object.keys(POSITIONS) as Position[]).flatMap((position) =>
		(["the theme changes", "its tool asks"] as const).map((when) => [position, when] as const),
	),
)("redraws the cached component of a %s call when %s", async (position, when) => {
	let shade = "old";
	let ask = () => {};
	const scene = await open((pi) => {
		registerFlaky(pi, {
			execute: async () => ({ content: [{ type: "text", text: "output" }], details: {} }),
			// Keeps what it drew until it is invalidated, as a component that caches colors does.
			renderCall: (_args, _theme, context) => {
				ask = context.invalidate;
				if (context.lastComponent) return context.lastComponent;
				let cached: string | undefined;
				return {
					invalidate() {
						cached = undefined;
					},
					render: () => {
						cached ??= `own ${shade}`;
						return [cached];
					},
				};
			},
		});
	});
	await scene.run(calls(...POSITIONS[position].calls));
	expect(scene.rows()).toContain("own old");

	shade = "new";
	const change = { "the theme changes": () => scene.host.tui.invalidate(), "its tool asks": () => ask() };
	change[when]();
	await scene.paint();

	expect(scene.rows()).toContain("own new");
});

it.each(
	(Object.keys(POSITIONS) as Position[]).flatMap((position) =>
		INVALIDATE_FAULTS.flatMap((fault) =>
			(["from its start", "once it is drawn"] as const).map((when) => [position, fault, when] as const),
		),
	),
)("draws a %s call whose %s throws %s", async (position, fault, when) => {
	const tool = flaky();
	const scene = await open(tool.extension);
	// A call has a row of its own until the next one joins it, so from its start is before its group.
	if (when === "from its start") tool.arm(fault, Number.POSITIVE_INFINITY);
	await scene.run(calls(...POSITIONS[position].calls));
	tool.arm(fault, Number.POSITIVE_INFINITY);
	scene.host.tui.invalidate();
	await scene.paint();

	await expectRows(scene, position, fault);
});

it.each(["head", "middle", "last"] as const)(
	"settles when a %s component asks for a repaint each time it is invalidated",
	async (position) => {
		let asked = 0;
		let ask = () => {};
		let asking = false;
		const component: Component = {
			invalidate() {
				// Asking comes straight back here, as on a row of its own. Capped, since an endless loop would block the test.
				if (asking || asked === 50) return;
				asked++;
				asking = true;
				ask();
				asking = false;
			},
			render: () => ["own"],
		};
		const scene = await open((pi) => {
			registerFlaky(pi, {
				execute: async () => ({ content: [{ type: "text", text: "output" }], details: {} }),
				renderCall: (_args, _theme, context) => {
					ask = context.invalidate;
					return component;
				},
			});
		});
		await scene.run(calls(...POSITIONS[position].calls));
		asked = 0;
		scene.host.tui.invalidate();
		await scene.paint();

		expect(asked).toBeGreaterThan(0);
		expect(asked).toBeLessThan(5);
	},
);

it("leaves Pi idle when a component a run draws asks for a frame each time it is invalidated", async () => {
	const scene = await open((pi) => {
		registerFlaky(pi, {
			execute: async () => ({ content: [{ type: "text", text: "output" }], details: {} }),
			renderCall: (_args, _theme, context) =>
				context.lastComponent ?? { invalidate: () => scene.host.tui.requestRender(), render: () => ["own"] },
		});
	});
	await scene.run(calls(...POSITIONS.middle.calls));
	expect(scene.rows()).toContain("own");

	// Not `paint`, which forces frames.
	const render = vi.spyOn(chatOf(scene.host.tui), "render");
	await new Promise((resolve) => setTimeout(resolve, 100));
	expect(render).not.toHaveBeenCalled();
});

it.each(FAULTS)("replays a call whose %s throws after a reload and a resume", async (fault) => {
	const tool = flaky();
	const scene = await open(tool.extension);
	tool.arm(fault, Number.POSITIVE_INFINITY);
	await scene.run(calls(...POSITIONS.middle.calls));
	const { before, after } = POSITIONS.middle;
	const expected = [...before, ...badRows(fault), ...after, "Done"];
	expect(scene.rows()).toEqual(expected);

	const { host } = scene;
	host.input("/reload");
	host.input("\r");
	await scene.paint();
	expect(scene.rows().filter((line) => !line.startsWith("Reloaded"))).toEqual(expected);

	const { sessionManager } = host.harness;
	await host.dispose();
	const resumed = await open(tool.extension, sessionManager);
	await resumed.paint();
	await expectRows(resumed, "middle", fault);
});

/**
 * The tool `flaky` with no block rows. Each component says which call it draws, and caches nothing.
 * Those of the call tagged `bad` throw in `invalidate`, the `part` one only, `times` times. With
 * `reenters` both of them repaint their row from there, up to a bound that stands in for the stack's,
 * so that a recursion fails a test rather than hanging it.
 */
function ordinary(shell: "default" | "self", part: "call" | "result", times: number, reenters = false) {
	let left = times;
	let thrown = 0;
	let draws = 0;
	/** `invalidate` calls that reached each component, by the method that made it and its tag. */
	const invalidated: Record<string, number> = {};
	const foreign: unknown[] = [];
	const clicks: number[] = [];
	let repaints = 0;
	class Line extends Text {
		owner = "";
		repaint: (() => void) | undefined;
		override invalidate(): void {
			if (reenters && this.owner.endsWith(" bad") && repaints < 100) {
				repaints++;
				this.repaint?.();
			}
			invalidated[this.owner] = (invalidated[this.owner] ?? 0) + 1;
			if (this.owner === `${part} bad` && left > 0) {
				left--;
				thrown++;
				throw new Error("invalidate boom");
			}
			super.invalidate();
		}
		handleMouse(event: { type: string; y: number }) {
			if (event.type !== "click") return undefined;
			clicks.push(event.y);
			return { handled: true };
		}
	}
	const draw = (owner: string, context: { lastComponent: Component | undefined; invalidate(): void }): Component => {
		const { lastComponent } = context;
		draws++;
		if (lastComponent && (lastComponent as Line).owner !== owner) foreign.push(lastComponent);
		const line = (lastComponent ?? new Line("", 0, 0)) as Line;
		line.owner = owner;
		line.repaint = context.invalidate;
		line.setText(`own ${owner}`);
		return line;
	};
	const extension = (pi: ExtensionAPI) => {
		pi.registerTool({
			name: "flaky",
			label: "flaky",
			description: "flaky",
			parameters,
			renderShell: shell,
			execute: async (_id, { tag }) => ({ content: [{ type: "text", text: `output ${tag}` }], details: {} }),
			renderCall: (args, _theme, context) => draw(`call ${(args as { tag: string }).tag}`, context),
			renderResult: (_result, _options, _theme, context) =>
				draw(`result ${(context.args as { tag: string }).tag}`, context),
		});
	};
	return {
		extension,
		invalidated,
		foreign,
		clicks,
		draws: () => draws,
		thrown: () => thrown,
		repaints: () => repaints,
	};
}

const SHELLS = ["default", "self"] as const;
const PARTS = ["call", "result"] as const;

/** The rows of a `bad` call that further calls join, expanded and then collapsed. */
async function joined(tool: ReturnType<typeof ordinary>, part: "call" | "result", size: number) {
	const scene = await open(tool.extension);
	await scene.expand(true);
	const rest = ["a.txt", "b.txt"].slice(0, size - 1).map((path) => read(path));
	// A result is only there to invalidate once its turn has run, so those calls join from later turns.
	await scene.run(...(part === "call" ? [calls(call("bad"), ...rest)] : [call("bad"), ...rest].map((c) => calls(c))));
	const expanded = scene.rows();
	// Nothing left to repaint while the rows still hold the tool's components: Pi draws no frame.
	const draws = tool.draws();
	const render = vi.spyOn(chatOf(scene.host.tui), "render");
	await new Promise((resolve) => setTimeout(resolve, 50));
	expect(render).not.toHaveBeenCalled();
	expect(tool.draws()).toBe(draws);
	await scene.expand(false);
	const collapsed = scene.rows();
	// The next case opens a host of its own.
	await scene.host.dispose();
	return { expanded, collapsed };
}

it.each(
	SHELLS.flatMap((shell) =>
		PARTS.flatMap((part) =>
			[1, Number.POSITIVE_INFINITY].flatMap((times) => [2, 3].map((size) => [shell, part, times, size] as const)),
		),
	),
)("groups an expanded %s shell row whose %s component throws %s times in a run of %s", async (...args) => {
	const [shell, part, times, size] = args;
	const sound = await joined(ordinary(shell, part, 0), part, size);
	const tool = ordinary(shell, part, times);

	expect(await joined(tool, part, size)).toEqual(sound);
	expect(tool.thrown()).toBeGreaterThan(0);
	expect(tool.foreign.length).toBe(0);
});

it.each(SHELLS.flatMap((shell) => PARTS.map((part) => [shell, part] as const)))(
	"never invalidates a collapsed %s shell row's %s component through a run",
	async (shell, part) => {
		const tool = ordinary(shell, part, Number.POSITIVE_INFINITY);
		const scene = await open(tool.extension);
		await scene.run(calls(call("bad")), calls(read("a.txt")));
		expect(tool.thrown()).toBe(0);
	},
);

it.each(SHELLS.flatMap((shell) => PARTS.map((part) => [shell, part] as const)))(
	"redraws a %s shell row and its neighbour on /compact-tools when the %s component throws",
	async (shell, part) => {
		const tool = ordinary(shell, part, Number.POSITIVE_INFINITY);
		const scene = await open(tool.extension);
		await scene.expand(true);
		const { host } = scene;
		const command = async (line: string) => {
			await host.submit(line);
			await scene.paint();
		};
		await command("/compact-tools group off");
		await scene.run(calls(call("bad"), call("good")));
		const rows = () => scene.rows().filter((line) => line.startsWith("own "));
		const before = rows();
		expect(before).toEqual(["own call bad", "own result bad", "own call good", "own result good"]);
		const draws = tool.draws();
		for (const owner of Object.keys(tool.invalidated)) delete tool.invalidated[owner];

		await command("/compact-tools group off");

		expect(tool.thrown()).toBeGreaterThan(0);
		// Both rows were redrawn, and the throw kept nothing on either from being invalidated.
		expect(tool.draws()).toBeGreaterThanOrEqual(draws + 4);
		expect(Object.keys(tool.invalidated).sort()).toEqual(["call bad", "call good", "result bad", "result good"]);
		expect(rows()).toEqual(before);
		expect(tool.foreign.length).toBe(0);
	},
);

it.each(SHELLS)("survives %s shell components that repaint their own row from invalidate", async (shell) => {
	// Both re-enter: without a stop, every frame of the first one's recursion starts the second's.
	const tool = ordinary(shell, "call", 0, true);
	const scene = await open(tool.extension);
	await scene.expand(true);
	const command = async () => {
		await scene.host.submit("/compact-tools group off");
		await scene.paint();
	};
	// A row that stays alone holds both components again after the repaint.
	await command();
	await scene.run(calls(call("bad")));

	await command();

	expect(tool.repaints()).toBeGreaterThan(0);
	expect(tool.repaints()).toBeLessThan(20);
	expect(Object.keys(tool.invalidated).sort()).toEqual(["call bad", "result bad"]);
	expect(scene.rows()).toEqual(expect.arrayContaining(["own call bad", "own result bad"]));
});

it.each(SHELLS.flatMap((shell) => PARTS.map((part) => [shell, part] as const)))(
	"hands a click on an expanded %s shell row to the tool's %s component",
	async (shell, part) => {
		const tool = ordinary(shell, part, 0);
		const scene = await open(tool.extension);
		await scene.expand(true);
		await scene.run(calls(call("bad")));

		click(chatOf(scene.host.tui), new RegExp(`own ${part} bad`));

		// The component's own first row.
		expect(tool.clicks).toEqual([0]);
	},
);
