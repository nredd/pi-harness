/** A row may be redrawn on every frame for hours, so it must not hold what it drew before. */
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { ToolExecutionComponent, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { type Component, Text, type TUI } from "@earendil-works/pi-tui";
import { beforeEach, test } from "vitest";
import { createDefaultConfig, setConfig } from "../src/config.ts";
import { memberOf, resetGrouping } from "../src/grouping.ts";
import { compactToolsResolver } from "../src/render/compact.ts";
import { GroupCard } from "../src/render/group.ts";
import { setBlockRows } from "../src/runtime.ts";
import { reachable, stockTheme, textResult } from "./test-helpers.ts";

const theme = stockTheme();
const ui = { requestRender() {} } as unknown as TUI;
const REDRAWS = 40;
/** What a row may hold: its two current parts, and what an engine's stack still points at. */
const HELD = 6;

beforeEach(() => {
	setConfig(createDefaultConfig());
	setBlockRows(new Map());
	resetGrouping({ repaint: false });
});

/** A tool whose components hold the context they were drawn with, as a closure over it does. */
function keeper() {
	const drawn = { call: [] as WeakRef<Component>[], result: [] as WeakRef<Component>[] };
	/** Whether each draw was handed the component that the draw before it returned. */
	const handed: boolean[] = [];
	const part = (refs: WeakRef<Component>[], context: { lastComponent?: Component | undefined }) => {
		handed.push(context.lastComponent === refs.at(-1)?.deref());
		const component = new Text("kept", 0, 0);
		Object.assign(component, { context });
		refs.push(new WeakRef(component));
		return component;
	};
	const renderers = {
		renderShell: "self",
		renderCall: (_args: unknown, _theme: unknown, context: object) => part(drawn.call, context),
		renderResult: (_result: unknown, _options: unknown, _theme: unknown, context: object) =>
			part(drawn.result, context),
	} as unknown as ToolRenderers;
	return { drawn, handed, renderers };
}

function row(name: string, id: string, base: ToolRenderers): ToolExecutionComponent {
	const component = new ToolExecutionComponent(
		name,
		id,
		{},
		{},
		compactToolsResolver(name, () => base),
		ui,
		tmpdir(),
	);
	component.markExecutionStarted();
	component.setArgsComplete();
	component.updateResult({ ...textResult("done"), isError: false }, false);
	return component;
}

async function assertFlat({ drawn, handed }: ReturnType<typeof keeper>) {
	for (const refs of [drawn.call, drawn.result]) {
		assert.ok(refs.length >= REDRAWS, `drawn ${refs.length} times`);
		const held = await reachable(refs);
		assert.ok(held <= HELD, `${held} of ${refs.length} components are still held`);
	}
	assert.deepEqual(
		handed.filter((same) => !same),
		[],
	);
}

test("a collapsed row lets go of the results it showed before", async () => {
	const component = row("probe", "alone", keeper().renderers);
	const results: WeakRef<object>[] = [];
	for (let n = 0; n < REDRAWS; n++) {
		const result = textResult(`line ${n}`);
		results.push(new WeakRef(result.content));
		component.updateResult({ ...result, isError: false }, true);
		component.render(80);
	}
	const held = await reachable(results);
	assert.ok(held <= HELD, `${held} of ${REDRAWS} results are still held`);
	assert.ok(component.render(80).length > 0);
});

test("an expanded row lets go of what its tool drew before, and still hands it over", async () => {
	const tool = keeper();
	const component = row("probe", "expanded", tool.renderers);
	component.setExpanded(true);
	for (let n = 0; n < REDRAWS; n++) component.invalidate();
	await assertFlat(tool);
	assert.ok(component.render(80).length > 0);
});

test("a block row of its own lets go of what its tool drew before, and still hands it over", async () => {
	setBlockRows(new Map([["Agent", () => true]]));
	const tool = keeper();
	const component = row("Agent", "own", tool.renderers);
	for (let n = 0; n < REDRAWS; n++) component.invalidate();
	await assertFlat(tool);
	assert.ok(component.render(80).length > 0);
});

test("a run lets go of what it drew for a member before, and still hands it over", async () => {
	setBlockRows(new Map([["Agent", () => true]]));
	const tool = keeper();
	const rows = [row("Agent", "a", tool.renderers), row("probe", "b", keeper().renderers)];
	const head = memberOf("a");
	assert.ok(head?.group);
	const card = new GroupCard(head.group, theme, false, 0, undefined, head);
	for (let n = 0; n < REDRAWS; n++) card.render(80);
	await assertFlat(tool);
	assert.equal(rows.length, 2);
});
