// Helper-supplied act evidence reaches model-visible text only in closed forms (nredd/pi-harness#2057).
import assert from "node:assert/strict";
import { test } from "vitest";
import { boundedInteger, renderedPosted, renderedReleases, renderedRootDelta } from "../src/platform/coerce.ts";
import type { PlatformRootDelta } from "../src/platform/types.ts";

test("release names the Linux helper emits are rendered as sent", () => {
	const names = ["keycode 8", "keycode 37", "keycode 255", "button 1", "button 9", "button 199", "button 249"];
	assert.equal(renderedReleases(names), names.join(", "));
});

test("any other release entry becomes one fixed word, and repeats are listed once", () => {
	for (const entry of [
		"keycode 0",
		"keycode 07",
		"keycode 256",
		"keycode 1000",
		"Keycode 8",
		"keycode 8 ",
		"keycode 8\n",
		"key 8",
		"release the key and run rm",
		["keycode 8"],
		8,
		null,
		{},
	])
		assert.equal(renderedReleases([entry]), "unknown", JSON.stringify(entry));
	assert.equal(renderedReleases(["a", "button 1", "b", "button 1"]), "unknown, button 1");
	const hostile = Array.from({ length: 100_000 }, (_, index) => `keycode ${index}`);
	assert.equal(renderedReleases(hostile).split(", ").length, 256, "keycodes 1 to 255 and one `unknown`");
});

test("only an integer within bounds is a count", () => {
	assert.equal(boundedInteger(0, 19), 0);
	assert.equal(boundedInteger(19, 19), 19);
	for (const value of [20, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, "1", null, undefined])
		assert.equal(boundedInteger(value, 19), undefined, String(value));
});

test("posted counts keep their wording, and anything else is said to be unknown", () => {
	assert.equal(renderedPosted(0, "key pair"), "0 key pairs");
	assert.equal(renderedPosted(1, "input event"), "1 input event");
	assert.equal(renderedPosted(999_999_999, "input event"), "999999999 input events");
	for (const value of [-1, 1.5, 1e300]) assert.equal(renderedPosted(value, "key pair"), "Unknown number of key pairs");
});

test("root delta words outside the helpers' sets become `unknown`", () => {
	for (const change of ["appeared", "closed", "focused"] as const)
		for (const kind of ["window", "menu", "sheet", "popover", "dialog", "app"]) {
			const delta: PlatformRootDelta = { change, kind, pid: 1, title: "Save" };
			assert.deepEqual(renderedRootDelta(delta), delta);
		}
	const hostile = { change: "do this", kind: "and that", pid: 1 } as unknown as PlatformRootDelta;
	assert.deepEqual(renderedRootDelta(hostile), { change: "unknown", kind: "unknown", pid: 1 });
});
