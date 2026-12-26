/** A row may be redrawn on every frame for hours, so it must not hold what it drew before. */
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { ToolExecutionComponent, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { DRAWS, reachable, STRAYS } from "@nredd/pi-test-lib/retention";
import { beforeEach, test } from "vitest";
import { createDefaultConfig, setConfig } from "../src/config.ts";
import { memberOf, resetGrouping } from "../src/grouping.ts";
import { compactToolsResolver } from "../src/render/compact.ts";
import { GroupCard } from "../src/render/group.ts";
import { setBlockRows } from "../src/runtime.ts";
import { keeper, stockTheme, textResult } from "./test-helpers.ts";

const theme = stockTheme();
const ui = { requestRender() {} } as unknown as TUI;

beforeEach(() => {
	setConfig(createDefaultConfig());
	setBlockRows(new Map());
	resetGrouping({ repaint: false });
});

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

async function assertFlat({ records }: ReturnType<typeof keeper>) {
	for (const { drawn, handed } of records) {
		assert.ok(drawn.length >= DRAWS, `drawn ${drawn.length} times`);
		const held = await reachable(drawn);
		assert.ok(held <= STRAYS, `${held} of ${drawn.length} components are still held`);
		assert.ok(!handed.includes(false), "a draw did not get the component before it");
	}
}

test("a collapsed row lets go of the results it showed before", async () => {
	const component = row("probe", "alone", keeper().renderers);
	const results: WeakRef<object>[] = [];
	for (let n = 0; n < DRAWS; n++) {
		const result = textResult(`line ${n}`);
		results.push(new WeakRef(result.content));
		component.updateResult({ ...result, isError: false }, true);
		component.render(80);
	}
	const held = await reachable(results);
	assert.ok(held <= STRAYS, `${held} of ${DRAWS} results are still held`);
	assert.ok(component.render(80).length > 0);
});

test("a failed call in a run lets go of the results it showed before, collapsed and opened", async () => {
	const head = row("probe", "head", keeper().renderers);
	const failed = row("probe", "failed", keeper().renderers);
	const member = memberOf("head");
	assert.ok(member?.group);
	const cards = [false, true].map((open) => new GroupCard(member.group as never, theme, open, 0, undefined, member));
	const results: WeakRef<object>[] = [];
	for (let n = 0; n < DRAWS; n++) {
		const result = textResult(`line ${n}`);
		results.push(new WeakRef(result.content));
		failed.updateResult({ ...result, isError: true }, false);
		for (const card of cards) card.render(80);
	}
	const held = await reachable(results);
	assert.ok(held <= STRAYS, `${held} of ${DRAWS} results are still held`);
	assert.equal(memberOf("failed")?.group, member.group);
	assert.ok(head.render(80).length > 0);
});

test("an expanded row lets go of what its tool drew before, and still hands it over", async () => {
	const tool = keeper();
	const component = row("probe", "expanded", tool.renderers);
	component.setExpanded(true);
	for (let n = 0; n < DRAWS; n++) component.invalidate();
	await assertFlat(tool);
	assert.ok(component.render(80).length > 0);
});

test("a block row of its own lets go of what its tool drew before, and still hands it over", async () => {
	setBlockRows(new Map([["Agent", () => true]]));
	const tool = keeper();
	const component = row("Agent", "own", tool.renderers);
	for (let n = 0; n < DRAWS; n++) component.invalidate();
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
	for (let n = 0; n < DRAWS; n++) card.render(80);
	await assertFlat(tool);
	assert.equal(rows.length, 2);
});
