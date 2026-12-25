import assert from "node:assert/strict";
import { type Component, Container, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { test } from "vitest";
import { EmptyFallback, Guarded } from "../src/render/guard.ts";
import { clickAt } from "./test-helpers.ts";

const component = (lines: string[]): Component => ({ render: () => lines, invalidate() {} });

test("falls back when the host renders only blank rows", () => {
	let built = 0;
	const fallback = new EmptyFallback(component([""]), () => {
		built += 1;
		return component(["edited demo.md", "- 0hr|a"]);
	});
	assert.deepEqual(fallback.render(80), ["edited demo.md", "- 0hr|a"]);
	assert.equal(built, 1);
});

test("passes host rows through and never builds the fallback", () => {
	let built = 0;
	const fallback = new EmptyFallback(component(["edit demo.md", "  +1 -1"]), () => {
		built += 1;
		return component(["unused"]);
	});
	assert.deepEqual(fallback.render(80), ["edit demo.md", "  +1 -1"]);
	assert.equal(built, 0);
});

test("treats an empty row list as no content", () => {
	const fallback = new EmptyFallback(component([]), () => component(["text"]));
	assert.deepEqual(fallback.render(80), ["text"]);
});

test("ignores rows that only carry terminal escapes", () => {
	const fallback = new EmptyFallback(component(["\u001b[7m   \u001b[27m"]), () => component(["text"]));
	assert.deepEqual(fallback.render(80), ["text"]);
});

test("routes mouse events and invalidation to a visible host component", () => {
	let invalidated = false;
	const inner: Component = {
		render: () => ["visible"],
		invalidate: () => {
			invalidated = true;
		},
		handleMouse: () => ({ handled: true }),
	};
	const fallback = new EmptyFallback(inner, () => component(["text"]));
	fallback.render(80);
	assert.deepEqual(fallback.handleMouse(clickAt(0)), { handled: true });
	fallback.invalidate();
	assert.equal(invalidated, true);
});

test("stops routing mouse events to a component that is no longer drawn", () => {
	const events: TuiMouseEvent[] = [];
	const inner: Component = {
		render: () => [""],
		invalidate() {},
		handleMouse: (event: TuiMouseEvent) => {
			events.push(event);
			return { handled: true };
		},
	};
	const fallback = new EmptyFallback(inner, () => component(["text"]));
	fallback.render(80);
	assert.equal(fallback.handleMouse(clickAt(0)), undefined);
	assert.equal(events.length, 0);
});

test("passes mouse focus and invalidation through a guarded component", () => {
	let invalidated = false;
	const inner: Component = {
		render: () => ["visible"],
		invalidate: () => {
			invalidated = true;
		},
		handleMouse: () => ({ handled: true, focus: true }),
	};
	const guarded = new Guarded(inner, {}, () => assert.fail("nothing threw"));
	// Pi holds a row's component in containers, which route the mouse and focus to it.
	const row = new Container();
	row.addChild(guarded);
	assert.deepEqual(row.render(80), ["visible"]);
	const clicked = row.handleMouse({ ...clickAt(0), width: 80, height: 1 });
	// Focus stays with the tool's component, which is the one that takes keys.
	assert.equal(clicked && "focusTarget" in clicked ? clicked.focusTarget : undefined, inner);
	guarded.invalidate();
	assert.equal(invalidated, true);
});
