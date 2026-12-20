import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import { indentedRow, rowBackground, rowBullet, rowIndent } from "../src/row.ts";

const tagged = { fg: (color: string, text: string) => `<${color}>${text}</>` };

test("the bullet says how a row stands in one shape and color per tone", () => {
	assert.equal(rowBullet(tagged, "live"), "<muted>○</>");
	assert.equal(rowBullet(tagged, "done"), "<success>●</>");
	assert.equal(rowBullet(tagged, "failed"), "<error>●</>");
	assert.equal(rowBullet(tagged, "idle"), "<dim>●</>");
});

test("a row is indented by two columns from 32 columns up", () => {
	assert.equal(rowIndent(32), "  ");
	assert.equal(rowIndent(31), "");
	let invalidated = 0;
	const row = indentedRow({ render: (width) => [`w${width}`, "next"], invalidate: () => invalidated++ });
	assert.deepEqual(row.render(32), ["  w30", "  next"]);
	assert.deepEqual(row.render(31), ["w31", "next"]);
	row.invalidate();
	assert.equal(invalidated, 1);
});

test("the background is restored after each reset of a clipped row", () => {
	const paint = rowBackground(
		{ bg: (token, text) => `[${token}]${text}[/]`, getBgAnsi: (token) => `[${token}]` },
		"toolErrorBg",
	);
	assert.equal(paint("a\u001b[0m…\u001b[0m b"), "[toolErrorBg]a\u001b[0m[toolErrorBg]…\u001b[0m[toolErrorBg] b[/]");
});

test("the shared entry is the only export and stands alone", () => {
	const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	assert.deepEqual(manifest.exports, { "./row": "./src/row.ts" });
	// Consumers bundle this one file, so it may import stock Pi and nothing of this package.
	const source = readFileSync(new URL("../src/row.ts", import.meta.url), "utf8");
	const imports = [...source.matchAll(/from "([^"]+)"/g)].map((match) => match[1]);
	assert.deepEqual(imports, ["@earendil-works/pi-tui"]);
});
