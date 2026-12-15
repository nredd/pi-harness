import assert from "node:assert/strict";
import { test } from "vitest";
import { buildSearchErrorPlan } from "../src/render-search-error.ts";

const query = (extra: Record<string, unknown> = {}) => ({
	query: "topic",
	provider: "exa",
	error: null,
	resultCount: 2,
	...extra,
});

test("details without an error or cancellation fall through to the normal renderer", () => {
	assert.equal(buildSearchErrorPlan(null), null);
	assert.equal(buildSearchErrorPlan(undefined), null);
	assert.equal(buildSearchErrorPlan({}), null);
});

test("a bare error stays a single line", () => {
	assert.deepEqual(buildSearchErrorPlan({ error: "No URL provided" }), {
		expanded: ["No URL provided"],
		collapsed: [],
		expandHint: null,
	});
});

test("a cancelled search lists diagnostics and per-query results", () => {
	const plan = buildSearchErrorPlan({
		cancelled: true,
		cancelReason: "user",
		browserConnected: true,
		lastHeartbeatAgeMs: 4200,
		queryCount: 3,
		cancelledQueries: [
			query(),
			query({ query: "x".repeat(80), provider: null, error: "e".repeat(90), resultCount: 0 }),
			query({ resultCount: 1 }),
		],
	});
	assert.ok(plan);
	const text = plan.expanded.join("\n");
	assert.match(text, /^Search cancelled\./);
	assert.match(text, /cancel reason {3}: user/);
	assert.match(text, /browser {9}: connected/);
	assert.match(text, /last heartbeat {2}: 4s ago/);
	assert.match(text, /queries started : 3/);
	assert.match(text, /queries errored : 1/);
	assert.match(text, /\[ok\] {2}"topic" \(exa\) \u2014 2 sources/);
	assert.match(text, /\[ok\] {2}"topic" \(exa\) \u2014 1 source$/m);
	assert.match(text, /\[err\] "x{51}\u2026"/);
	assert.deepEqual(plan.collapsed, ["3/3 queries completed; 1 errored; reason: user."]);
	assert.match(plan.expandHint ?? "", /more lines, \d+ total, ctrl\+o to expand/);
});

test("browser state and heartbeat wording follow the details", () => {
	const never = buildSearchErrorPlan({ cancelled: true, browserConnected: false });
	assert.ok(never);
	assert.match(never.expanded.join("\n"), /cancel reason {3}: unknown/);
	assert.match(never.expanded.join("\n"), /browser {9}: never connected/);
	assert.deepEqual(never.collapsed, ["browser never connected."]);
	const unknown = buildSearchErrorPlan({ cancelled: true, lastHeartbeatAgeMs: Number.NaN, queryCount: 0 });
	assert.ok(unknown);
	assert.match(unknown.expanded.join("\n"), /browser {9}: unknown/);
	assert.doesNotMatch(unknown.expanded.join("\n"), /heartbeat|queries started/);
	assert.deepEqual(unknown.collapsed, []);
	assert.equal(unknown.expandHint?.startsWith("..."), true);
	const queued = buildSearchErrorPlan({ error: "late", cancelledQueries: [query()], queryCount: -1 });
	assert.ok(queued);
	assert.match(queued.expanded.join("\n"), /queries started : 1/);
});

test("non-cancel errors with extra detail preview the first lines", () => {
	const plan = buildSearchErrorPlan({ error: "fetch failed", extraLines: ["urls: 0/2", "y".repeat(150), "third"] });
	assert.ok(plan);
	assert.deepEqual(plan.expanded.slice(0, 5), ["fetch failed", "", "", "Details:", "  urls: 0/2"]);
	assert.equal(plan.collapsed.length, 2);
	assert.equal(plan.collapsed[1].length, 100);
	assert.match(plan.expandHint ?? "", /more lines/);
	const single = buildSearchErrorPlan({ error: "boom", extraLines: ["only"] });
	assert.deepEqual(single?.collapsed, ["only"]);
	assert.equal(single?.expandHint, "... (3 more lines, 5 total, ctrl+o to expand)");
});
