import assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";
import { test } from "vitest";
import { chooseReadyPlanAction } from "../src/ready-plan-chooser.ts";
import { createCustomSelectorHarness, createPlanContext } from "./fixtures/support.ts";

test("the ready chooser aligns actions, keeps one selection and reflows its hit targets", async () => {
	const context = createPlanContext({
		mode: "tui",
		hasUI: true,
		custom: async (factory: unknown) => {
			const harness = createCustomSelectorHarness(factory, 140);
			assert.deepEqual(harness.render(0), []);
			for (let width = 1; width <= 160; width++) {
				const lines = harness.render(width);
				assert.ok(
					lines.every((line) => visibleWidth(line) <= width),
					`overflow at ${width}`,
				);
				assert.equal(lines.join("").split("›").length, 2);
			}
			const wide = harness.render();
			assert.equal(wide.length, 3);
			assert.match(wide[0] ?? "", /^Plan ready +←→ move · enter select · esc stay · ctrl\+g edit$/u);
			assert.match(
				wide[1] ?? "",
				/^› Show latest proposed plan +Implement here +Start fresh and implement +Export plan…$/u,
			);
			assert.equal((wide[1] ?? "").indexOf("Implement here"), (wide[2] ?? "").indexOf("Save for later"));
			assert.match(harness.handleInput("\t")[1] ?? "", /› Implement here/u);
			const medium = harness.render(68);
			assert.equal(medium.length, 5);
			assert.match(medium[0] ?? "", /←→ move · enter select · esc stay/u);
			assert.equal((medium[1] ?? "").indexOf("Implement here"), (medium[2] ?? "").indexOf("Export plan…"));
			assert.match(medium[4] ?? "", /^ {2}Stay in Plan mode +Discard plan and exit/u);
			const click = (x: number, y: number) => harness.handleMouse({ type: "click", button: "left", x, y });
			assert.equal(click(30, 1), undefined);
			assert.equal(click(67, 2), undefined);
			assert.deepEqual(harness.render(29).slice(0, 2), ["Plan ready", "←→  enter  esc"]);
			const small = harness.render(20);
			const y = small.findIndex((line) => line.includes("proposed plan"));
			assert.ok(y > 1);
			assert.equal(click(19, y), undefined);
			click((small[y] ?? "").indexOf("proposed"), y);
			return harness.resultPromise;
		},
	});
	assert.equal(await chooseReadyPlanAction(context.ctx), "show");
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
			assert.match(harness.render()[0] ?? "", /f2 select · f3 stay/u);
			keys["tui.select.confirm"] = [];
			keys["tui.select.cancel"] = ["ctrl+c"];
			const header = harness.render()[0] ?? "";
			assert.match(header, /space select/u);
			assert.doesNotMatch(header, /stay/u);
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

test("ready plan chooser navigates with every supported cursor key", async () => {
	const context = createPlanContext({
		mode: "tui",
		hasUI: true,
		custom: async (factory: unknown) => {
			const harness = createCustomSelectorHarness(factory);
			harness.handleInput("\u001b[C");
			harness.handleInput("\t");
			harness.handleInput("\u001b[D");
			harness.handleInput("\u001b[A");
			harness.handleInput("tui.select.confirm");
			return harness.resultPromise;
		},
	});

	assert.equal(await chooseReadyPlanAction(context.ctx), "show");
});

test("ready plan chooser selects and activates a mouse cell", async () => {
	const context = createPlanContext({
		mode: "tui",
		hasUI: true,
		custom: async (factory: unknown) => {
			const harness = createCustomSelectorHarness(factory, 120);
			const lines = harness.render();
			const implementHereX = (lines[1]?.indexOf("Implement here") ?? -1) + 3;
			assert.ok(implementHereX > 2);
			assert.equal(harness.handleMouse({ type: "move", button: "left", x: 0, y: 0 }), undefined);
			assert.deepEqual(harness.handleMouse({ type: "press", button: "left", x: implementHereX, y: 1 }), {
				handled: true,
				capture: true,
			});
			assert.deepEqual(harness.handleMouse({ type: "click", button: "left", x: implementHereX, y: 1 }), {
				handled: true,
				capture: false,
			});
			return harness.resultPromise;
		},
	});

	assert.equal(await chooseReadyPlanAction(context.ctx), "implement-here");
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
				assert.match(harness.render().join("\n"), /Show latest proposed plan.*\n {2}Edit plan…/u);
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
