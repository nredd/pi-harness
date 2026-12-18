import assert from "node:assert/strict";
import type { Component } from "@earendil-works/pi-tui";
import { test } from "vitest";
import { beginTool, resetGrouping } from "../src/grouping.ts";
import { Frame } from "../src/render/frame.ts";
import { GroupCard } from "../src/render/group.ts";
import { CompactLines } from "../src/render/line.ts";
import { clickAt, mockTheme } from "./test-helpers.ts";

const paint = (text: string) => text;
const inner: Component = { render: () => ["row"], invalidate() {} };

test("frames preserve optional padding and translate mouse positions", () => {
	const plain = new Frame(inner, paint, false, () => false, 0);
	assert.deepEqual(plain.render(10), ["row       "]);
	assert.equal(plain.handleMouse(clickAt(0)), undefined);
	const framed = new Frame(inner, paint, true, () => true, 0);
	assert.equal(framed.render(10).length, 3);
	assert.equal(framed.handleMouse(clickAt(0)), undefined);
	assert.equal(framed.handleMouse(clickAt(1)), undefined);
});

test("group rendering tolerates an image while detachment is pending", () => {
	resetGrouping();
	const first = beginTool("one", "read", { path: "a" });
	beginTool("two", "read", { path: "b" });
	assert.ok(first?.group);
	first.state.hasResult = true;
	first.state.result = { content: [{ type: "image", data: "x", mimeType: "image/png" }], details: {} };
	const lines = new GroupCard(first.group, mockTheme, true).render(80);
	assert.ok(lines.some((line) => line.includes("image")));
});

test("compact lines honor default and explicit padding", () => {
	assert.deepEqual(new CompactLines(() => ["abc"], paint).render(5), ["abc  "]);
	assert.deepEqual(new CompactLines(() => ["abc"], paint, 1).render(5), [" abc "]);
});
