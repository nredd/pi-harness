/** Coverage for SharedStore guards: non-string delta keys, restore, and delta entries whose history is gone. */

import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { SharedStore } from "../src/shared-store.js";

/** Drop a key's write history while its delta entry survives, the state the loops guard against. */
function orphanHistory(store: SharedStore, key: string): void {
	(store as unknown as { keyHistories: Map<string, unknown> }).keyHistories.delete(key);
}

describe("SharedStore guards", () => {
	it("refuses a non-string delta key on trackPut and ignores it on discardDelta", () => {
		const store = new SharedStore();
		assert.throws(() => store.trackPut("k", 1, undefined as unknown as string), /requires a string deltaKey/);
		store.put("k", "permanent");
		store.discardDelta(undefined as unknown as string);
		assert.equal(store.get("k"), "permanent");
	});

	it("restore replaces everything with cloned permanent entries", () => {
		const store = new SharedStore();
		store.trackPut("old", 1, "d");
		const snapshot = { fresh: { nested: [1] } };
		store.restore(snapshot);
		assert.equal(store.has("old"), false);
		const restored = store.get("fresh") as { nested: number[] };
		assert.deepEqual(restored, snapshot.fresh);
		assert.notEqual(restored, snapshot.fresh);
		// A restored entry is permanent: discarding a window never removes it.
		store.discardDelta("d");
		assert.deepEqual(store.snapshot(), snapshot);
	});

	it("commitDelta and discardDelta skip delta keys with no history", () => {
		const committed = new SharedStore();
		committed.trackPut("a", 1, "w");
		orphanHistory(committed, "a");
		assert.deepEqual(committed.commitDelta("w"), { a: 1 });

		const discarded = new SharedStore();
		discarded.trackPut("a", 1, "w");
		orphanHistory(discarded, "a");
		discarded.discardDelta("w");
		assert.deepEqual(discarded.commitDelta("w"), {});
	});
});
