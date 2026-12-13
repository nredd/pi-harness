import assert from "node:assert/strict";
import { test } from "vitest";
import { activityMonitor } from "../src/activity.ts";

test("completing or failing an unknown entry changes nothing and notifies nobody", () => {
	let notified = 0;
	const stop = activityMonitor.onUpdate(() => {
		notified++;
	});
	activityMonitor.logComplete("missing", 200);
	activityMonitor.logError("missing", "boom");
	assert.equal(notified, 0);
	stop();
});

test("a throwing listener does not stop the others", () => {
	const seen: string[] = [];
	const stopBad = activityMonitor.onUpdate(() => {
		throw new Error("listener failed");
	});
	const stopGood = activityMonitor.onUpdate(() => seen.push("good"));
	const id = activityMonitor.logStart({ type: "api", query: "q" });
	activityMonitor.logComplete(id, 200);
	assert.deepEqual(seen, ["good", "good"]);
	stopBad();
	stopGood();
});
