import assert from "node:assert/strict";
import { test } from "vitest";
import { deInvert, NoInverse } from "../src/render/no-inverse.ts";

test("deInvert replaces reverse video with bold", () => {
	assert.equal(deInvert("\x1b[7mchanged\x1b[27m"), "\x1b[1mchanged\x1b[22m");
	assert.equal(deInvert("\x1b[31m-a \x1b[7mold\x1b[27m tail\x1b[39m"), "\x1b[31m-a \x1b[1mold\x1b[22m tail\x1b[39m");
	assert.equal(deInvert("plain"), "plain");
});

test("NoInverse rewrites rendered lines and forwards invalidation", () => {
	let invalidated = 0;
	let mouse;
	const inner = {
		render(width) {
			assert.equal(width, 40);
			return ["\x1b[32m+a \x1b[7mnew\x1b[27m\x1b[39m", "plain"];
		},
		invalidate() {
			invalidated++;
		},
		handleMouse(event) {
			mouse = event;
			return "handled";
		},
	};
	const component = new NoInverse(inner);
	assert.deepEqual(component.render(40), ["\x1b[32m+a \x1b[1mnew\x1b[22m\x1b[39m", "plain"]);
	component.invalidate();
	assert.equal(invalidated, 1);
	assert.equal(component.handleMouse({ y: 2 }), "handled");
	assert.deepEqual(mouse, { y: 2 });
});
