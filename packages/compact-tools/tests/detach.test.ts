import assert from "node:assert/strict";
import { test } from "vitest";
import { planImageDetach } from "../src/detach.ts";

test("image detachment refuses invalid positions and sparse entries", () => {
	assert.equal(planImageDetach(["a"], -1), undefined);
	assert.equal(planImageDetach(["a"], 1), undefined);
	assert.equal(planImageDetach([undefined], 0), undefined);
});

test("image detachment groups valid runs on either side", () => {
	assert.deepEqual(planImageDetach(["a", "b", "image", "c", "d"], 2), {
		prefix: ["a", "b"],
		image: "image",
		rest: ["c", "d"],
	});
	// One call on either side keeps its own row.
	assert.deepEqual(planImageDetach(["a", "image", "c"], 1), { prefix: ["a"], image: "image", rest: ["c"] });
	assert.deepEqual(planImageDetach(["image"], 0), { prefix: [], image: "image", rest: [] });
});
