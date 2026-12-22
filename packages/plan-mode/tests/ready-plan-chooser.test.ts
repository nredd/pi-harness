import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { test } from "vitest";
import { chooseReadyPlanAction } from "../src/ready-plan-chooser.ts";
import { createCustomSelectorHarness, createPlanContext } from "./fixtures/support.ts";

const HINT = "↑↓ move · 1-8 pick · enter select · esc stay · ctrl+g edit";
const DESCRIBED = [
	"› 1  Show latest proposed plan   Read the plan in a viewer",
	"",
	"  2  Implement here              Build in this session, keeping the conversation",
	"  3  Start fresh and implement   Build in a new session with only the plan",
	"",
	"  4  Export plan…                Write the plan to a Markdown file",
	"  5  Edit plan…                  Revise the plan in your editor",
	"  6  Save for later              Keep the plan and leave Plan mode",
	"",
	"  7  Stay in Plan mode           Keep the plan and continue planning",
	"",
	"  8  Discard plan and exit       Drop the plan and leave Plan mode",
];
const NUMBERED = DESCRIBED.map((line) => line.slice(0, 30).trimEnd());
const ACTIONS = ["show", "implement-here", "implement-fresh", "export", "edit", "save", "stay", "exit"] as const;

/** Run one chooser session through `drive` and return the action it resolves to. */
function choose(
	drive: (harness: ReturnType<typeof createCustomSelectorHarness>) => void,
	width = 140,
	rows = 24,
	wrap: (factory: unknown) => unknown = (factory) => factory,
) {
	const context = createPlanContext({
		mode: "tui",
		hasUI: true,
		custom: async (factory: unknown) => {
			const harness = createCustomSelectorHarness(wrap(factory), width, undefined, rows);
			drive(harness);
			return harness.resultPromise;
		},
	});
	return chooseReadyPlanAction(context.ctx);
}

test("an aborted presentation closes its chooser and ignores subsequent input", async () => {
	const controller = new AbortController();
	let harness: ReturnType<typeof createCustomSelectorHarness> | undefined;
	const context = createPlanContext({
		mode: "tui",
		hasUI: true,
		custom: async (factory: unknown) => {
			harness = createCustomSelectorHarness(factory, 80);
			return harness.resultPromise;
		},
	});
	const result = chooseReadyPlanAction(context.ctx, controller.signal);
	assert.ok(harness);
	harness.render();
	controller.abort();
	harness.handleInput("2");
	assert.equal(harness.handleMouse({ type: "move", button: "left", x: 1, y: 4 }), undefined);
	harness.dispose();
	assert.equal(await result, undefined);
	assert.equal(await chooseReadyPlanAction(context.ctx, controller.signal), undefined);
});

test("the ready chooser lists one grouped action per row at every width", async () => {
	const result = choose((harness) => {
		harness.setTerminalRows(400);
		assert.deepEqual(harness.render(0), []);
		for (let width = 1; width <= 160; width++) {
			const lines = harness.render(width);
			assert.ok(
				lines.every((line) => visibleWidth(line) <= width),
				`overflow at ${width}`,
			);
			assert.equal(lines.join("").split("›").length, 2, `one cursor at ${width}`);
			// No row ever carries two actions, whatever the width.
			const starts = lines.filter((line) => /^[› ] (?:\d {2})?[A-Z]/u.test(line));
			if (width >= 27) assert.equal(starts.length, ACTIONS.length, `one action per row at ${width}`);
			assert.equal(lines.filter((line) => line === "").length, 4, `four group gaps at ${width}`);
		}
		assert.deepEqual(harness.render(140), [`Plan ready${" ".repeat(130 - HINT.length)}${HINT}`, ...DESCRIBED]);
		assert.deepEqual(harness.render(80), [`Plan ready${" ".repeat(70 - HINT.length)}${HINT}`, ...DESCRIBED]);
		// One column short of the widest description, every description goes, never a clipped one.
		assert.deepEqual(harness.render(79), [`Plan ready${" ".repeat(69 - HINT.length)}${HINT}`, ...NUMBERED]);
		assert.deepEqual(harness.render(69), [
			"Plan ready               ↑↓ move · 1-8 pick · enter select · esc stay",
			...NUMBERED,
		]);
		assert.deepEqual(harness.render(54), ["Plan ready           ↑↓ move · enter select · esc stay", ...NUMBERED]);
		assert.deepEqual(harness.render(46), ["Plan ready", "↑↓ move · 1-8 pick · enter select · esc stay", ...NUMBERED]);
		assert.deepEqual(harness.render(30), ["Plan ready", "↑↓  enter  esc", ...NUMBERED]);
		// Too narrow for the digits: labels wrap between words under a hanging indent.
		assert.deepEqual(harness.render(20), [
			"Plan ready",
			"↑↓  enter  esc",
			"› Show latest",
			"  proposed plan",
			"",
			"  Implement here",
			"  Start fresh and",
			"  implement",
			"",
			"  Export plan…",
			"  Edit plan…",
			"  Save for later",
			"",
			"  Stay in Plan mode",
			"",
			"  Discard plan and",
			"  exit",
		]);
		harness.handleInput("tui.select.down");
		assert.deepEqual(harness.render(20).slice(2, 6), ["  Show latest", "  proposed plan", "", "› Implement here"]);
		harness.handleInput("tui.select.down");
		assert.deepEqual(harness.render(20).slice(6, 8), ["› Start fresh and", "  implement"]);
		assert.deepEqual(harness.render(11).slice(-3), ["  Discard", "  plan and", "  exit"]);
		// Narrower than a word, the word breaks, still under the indent and inside the width.
		assert.deepEqual(harness.render(8).slice(-4), ["  Discar", "  d plan", "  and", "  exit"]);
		assert.deepEqual(harness.render(2).slice(-2).map(stripVTControlCharacters), ["  ", "  "]);
		harness.handleInput("tui.select.confirm");
	}, 140);
	assert.equal(await result, "implement-fresh");
});

test("the ready chooser accents the selection and reserves the error color for Discard", async () => {
	const theme = {
		fg: (color: string, text: string) => `<${color}>${text}</>`,
		bold: (text: string) => `*${text}*`,
	};
	const themed = (factory: unknown) => (tui: unknown, _theme: unknown, keybindings: unknown, done: unknown) =>
		(factory as (...args: unknown[]) => unknown)(tui, theme, keybindings, done);
	const result = choose(
		(harness) => {
			const first = harness.render();
			assert.equal(first[0], `*Plan ready*${" ".repeat(128 - HINT.length)}<dim>${HINT}</>`);
			assert.equal(first[1], "<accent>*› 1  Show latest proposed plan*</>   <muted>Read the plan in a viewer</>");
			assert.equal(first[12], "  <dim>8  </>Discard plan and exit       <dim>Drop the plan and leave Plan mode</>");
			const last = harness.handleInput("tui.select.up");
			assert.equal(last[1], "  <dim>1  </>Show latest proposed plan   <dim>Read the plan in a viewer</>");
			assert.equal(
				last[12],
				"<error>*› 8  Discard plan and exit*</>       <muted>Drop the plan and leave Plan mode</>",
			);
			assert.deepEqual(harness.render(20).slice(-2), ["<error>*› Discard plan and*</>", "<error>*  exit*</>"]);
			assert.deepEqual(harness.render(8).slice(-2), ["<error>*  and*</>", "<error>*  exit*</>"]);
			harness.setTerminalRows(10);
			assert.match(harness.render()[0] ?? "", /^\*Plan ready\*<dim> 8\/8<\/> +<dim>/u);
			harness.handleInput("tui.select.cancel");
		},
		140,
		24,
		themed,
	);
	assert.equal(await result, "stay");
});

test("the ready chooser keeps the selected row visible in a short terminal", async () => {
	const result = choose(
		(harness) => {
			// Thirteen rows fit, so nothing is given up.
			assert.equal(harness.render().length, 13);
			// One row short: the group spacing goes first and every action still shows.
			harness.setTerminalRows(17);
			assert.deepEqual(harness.render(), [
				`Plan ready${" ".repeat(130 - HINT.length)}${HINT}`,
				...DESCRIBED.filter((line) => line !== ""),
			]);
			// Narrow and short: the hint row goes before any action scrolls away.
			harness.setTerminalRows(14);
			assert.deepEqual(harness.render(30), ["Plan ready 1/8", ...NUMBERED.filter(Boolean)]);
			// Too narrow for the position as well: the title alone, then as many rows as fit.
			assert.deepEqual(harness.render(8).map(stripVTControlCharacters), [
				"Plan rea",
				"› Show",
				"  latest",
				"  propos",
				"  ed",
				"  plan",
				"  Implem",
				"  ent",
				"  here",
			]);
			// Five usable rows: a heading with the position, then a window that follows the cursor.
			harness.setTerminalRows(10);
			const window = (lines: string[]) => lines.slice(1).map((line) => line.slice(0, 4));
			assert.match(harness.render()[0] ?? "", /^Plan ready 1\/8 +↑↓ move/u);
			assert.deepEqual(window(harness.render()), ["› 1 ", "  2 ", "  3 ", "  4 "]);
			for (let index = 1; index < ACTIONS.length; index++) {
				const lines = harness.handleInput("tui.select.down");
				assert.equal(lines.length, 5);
				assert.match(lines[0] ?? "", new RegExp(`^Plan ready ${index + 1}/8 `, "u"));
				assert.equal(lines.filter((line) => line.startsWith(`› ${index + 1}  `)).length, 1, `row ${index + 1} shown`);
			}
			assert.deepEqual(window(harness.render()), ["  5 ", "  6 ", "  7 ", "› 8 "]);
			// Moving up only scrolls once the cursor reaches the top of the window.
			harness.handleInput("tui.select.up");
			assert.deepEqual(window(harness.handleInput("tui.select.up")), ["  5 ", "› 6 ", "  7 ", "  8 "]);
			harness.handleInput("tui.select.up");
			assert.deepEqual(window(harness.handleInput("tui.select.up")), ["› 4 ", "  5 ", "  6 ", "  7 "]);
			// A wrapped selection stays whole when the terminal narrows too.
			assert.deepEqual(harness.render(20), [
				"Plan ready 4/8",
				"  Start fresh and",
				"  implement",
				"› Export plan…",
				"  Edit plan…",
			]);
			assert.deepEqual(harness.handleInput("tui.select.up").slice(1, 3), [
				"› 3  Start fresh and implement   Build in a new session with only the plan",
				"  4  Export plan…                Write the plan to a Markdown file",
			]);
			harness.handleInput("tui.select.up");
			assert.deepEqual(harness.render(20), [
				"Plan ready 2/8",
				"  proposed plan",
				"› Implement here",
				"  Start fresh and",
				"  implement",
			]);
			harness.handleInput("tui.select.down");
			assert.deepEqual(harness.render(20).slice(1), [
				"  proposed plan",
				"  Implement here",
				"› Start fresh and",
				"  implement",
			]);
			// A row that scrolled into view is the one a click runs.
			assert.deepEqual(window(harness.render()), ["  2 ", "› 3 ", "  4 ", "  5 "]);
			assert.equal(harness.handleMouse({ type: "click", button: "left", x: 0, y: 0 }), undefined);
			// One usable row leaves only the selection, and a taller terminal shows everything again.
			harness.setTerminalRows(6);
			assert.deepEqual(harness.render(30), ["› 3  Start fresh and implement"]);
			assert.deepEqual(harness.render(20), ["› Start fresh and"]);
			harness.setTerminalRows(1);
			assert.deepEqual(harness.render(30), ["› 3  Start fresh and implement"]);
			harness.setTerminalRows(Number.NaN);
			assert.equal(harness.render().length, 13);
			harness.setTerminalRows(10);
			harness.render();
			harness.handleMouse({ type: "click", button: "left", x: 139, y: 4 });
		},
		140,
		18,
	);
	assert.equal(await result, "export");
});

test("a digit runs its row, except Discard, which it only selects", async () => {
	for (const [index, action] of ACTIONS.slice(0, 7).entries()) {
		assert.equal(await choose((harness) => harness.handleInput(String(index + 1))), action);
	}
	// Digits also work when the row numbers are hidden.
	assert.equal(await choose((harness) => harness.handleInput("6"), 20), "save");
	const result = choose((harness) => {
		for (const ignored of ["0", "9", "12", "x"]) {
			assert.match(harness.handleInput(ignored)[1] ?? "", /^› 1 {2}Show/u);
		}
		const lines = harness.handleInput("8");
		assert.match(lines[12] ?? "", /^› 8 {2}Discard plan and exit/u);
		assert.equal(harness.result, undefined);
		harness.handleInput("tui.select.confirm");
	});
	assert.equal(await result, "exit");
});

test("the ready chooser treats each whole row as a mouse target", async () => {
	for (const [x, y, expected] of [
		[0, 1, "show"],
		[139, 3, "implement-here"],
		[70, 12, "exit"],
	] as const) {
		const result = choose((harness) => {
			harness.render();
			// The heading, the group gaps and the rows below the list select nothing.
			for (const blank of [0, 2, 5, 9, 11, 13, -1]) {
				assert.equal(harness.handleMouse({ type: "click", button: "left", x, y: blank }), undefined);
			}
			harness.handleMouse({ type: "click", button: "left", x, y });
		});
		assert.equal(await result, expected);
	}
	const wrapped = choose((harness) => {
		const lines = harness.render();
		const y = lines.indexOf("  implement");
		assert.deepEqual(harness.handleMouse({ type: "move", button: "left", x: 19, y }), {
			handled: true,
			capture: false,
		});
		assert.equal(harness.render()[y - 1], "› Start fresh and");
		assert.deepEqual(harness.handleMouse({ type: "press", button: "left", x: 19, y }), {
			handled: true,
			capture: true,
		});
		assert.equal(harness.result, undefined);
		harness.handleInput("tui.select.confirm");
	}, 20);
	assert.equal(await wrapped, "implement-fresh");
});

test("the ready chooser shows active select and cancel keys", async () => {
	const context = createPlanContext({
		mode: "tui",
		hasUI: true,
		custom: async (factory: unknown) => {
			const keys: Record<string, string[]> = { "tui.select.confirm": ["f2"], "tui.select.cancel": ["ctrl+c", "f3"] };
			const harness = createCustomSelectorHarness(factory, 120, {
				getKeys: (key) => keys[key] ?? [],
				matches: (data, key) => keys[key]?.includes(data) ?? false,
			});
			harness.setTerminalRows(60);
			assert.match(harness.render()[0] ?? "", /↑↓ move · 1-8 pick · f2 select · f3 stay · ctrl\+g edit$/u);
			assert.deepEqual(harness.render(12).slice(0, 3), ["Plan ready", "↑↓  f2  f3", "› Show"]);
			keys["tui.select.up"] = ["ctrl+p", "up"];
			keys["tui.select.down"] = ["ctrl+n"];
			assert.match(harness.render()[0] ?? "", /ctrl\+p\/ctrl\+n move · 1-8 pick/u);
			assert.match(harness.handleInput("ctrl+n")[3] ?? "", /^› 2 /u);
			assert.match(harness.handleInput("ctrl+p")[1] ?? "", /^› 1 /u);
			keys["tui.select.confirm"] = [];
			keys["tui.select.cancel"] = ["ctrl+c"];
			const header = harness.render()[0] ?? "";
			assert.match(header, /space select/u);
			assert.doesNotMatch(header, /stay/u);
			assert.deepEqual(harness.render(20).slice(0, 2), ["Plan ready", "ctrl+p/ctrl+n  space"]);
			harness.handleInput(" ");
			return harness.resultPromise;
		},
	});
	assert.equal(await chooseReadyPlanAction(context.ctx), "show");
});

test("ready plan chooser keeps the plan when Escape closes a narrow layout", async () => {
	const context = createPlanContext({
		mode: "tui",
		hasUI: true,
		custom: async (factory: unknown) => {
			const harness = createCustomSelectorHarness(factory, 8);
			const lines = harness.render();
			assert.ok(lines.length > 2);
			harness.invalidate();
			harness.handleInput("tui.select.cancel");
			harness.handleInput("\u0003");
			return harness.resultPromise;
		},
	});

	assert.equal(await chooseReadyPlanAction(context.ctx), "stay");
});

test("ready plan chooser moves with up, down and Tab, wraps, and ignores left and right", async () => {
	const result = choose((harness) => {
		const selected = (lines: string[]) => lines.find((line) => line.startsWith("›"))?.slice(2, 3);
		assert.equal(selected(harness.handleInput("\u001b[C")), "1");
		assert.equal(selected(harness.handleInput("\u001b[D")), "1");
		assert.equal(selected(harness.handleInput("tui.select.down")), "2");
		assert.equal(selected(harness.handleInput("\t")), "3");
		assert.equal(selected(harness.handleInput("tui.select.up")), "2");
		harness.handleInput("tui.select.up");
		assert.equal(selected(harness.handleInput("tui.select.up")), "8");
		assert.equal(selected(harness.handleInput("tui.select.down")), "1");
		harness.handleInput("tui.select.confirm");
	});
	assert.equal(await result, "show");
});

test("ready plan chooser is unavailable outside the interactive TUI", async () => {
	const context = createPlanContext({ mode: "rpc", hasUI: true });
	assert.equal(await chooseReadyPlanAction(context.ctx), undefined);
});

test("ready plan chooser offers Edit plan and binds Ctrl+G to it", async () => {
	for (const keys of [["\u0007"], [...Array<string>(4).fill("tui.select.down"), "tui.select.confirm"]]) {
		const context = createPlanContext({
			mode: "tui",
			hasUI: true,
			custom: async (factory: unknown) => {
				const harness = createCustomSelectorHarness(factory, 120);
				assert.equal(harness.render()[7], DESCRIBED[6]);
				for (const key of keys) harness.handleInput(key);
				return harness.resultPromise;
			},
		});
		assert.equal(await chooseReadyPlanAction(context.ctx), "edit");
	}
});

test("ready plan chooser confirms the selected action with Space", async () => {
	const context = createPlanContext({
		mode: "tui",
		hasUI: true,
		custom: async (factory: unknown) => {
			const harness = createCustomSelectorHarness(factory);
			harness.handleInput("tui.select.down");
			harness.handleInput(" ");
			return harness.resultPromise;
		},
	});

	assert.equal(await chooseReadyPlanAction(context.ctx), "implement-here");
});

test("ready plan chooser ignores keys that are not bound to an action", async () => {
	const context = createPlanContext({
		mode: "tui",
		hasUI: true,
		custom: async (factory: unknown) => {
			const harness = createCustomSelectorHarness(factory);
			harness.handleInput("x");
			harness.handleInput("tui.select.confirm");
			return harness.resultPromise;
		},
	});

	assert.equal(await chooseReadyPlanAction(context.ctx), "show");
});
