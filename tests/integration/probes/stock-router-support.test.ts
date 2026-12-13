import assert from "node:assert/strict";
import { test } from "vitest";

// Plain JS shared with the stock-only fixture; a URL import keeps its observations untyped.
const MODULE = new URL("./stock-router-support.mjs", import.meta.url).href;
const {
	attempt,
	bounded,
	countOf,
	deferred,
	PROBE_BUDGET_MS,
	runScenarios,
	SCENARIO_TIMEOUT_MS,
	STARTUP_MARGIN_MS,
	stateEntries,
	summarizeBranch,
	SUPERVISOR_DEADLINE_MS,
	textOf,
} = await import(MODULE);

test("the supervisor deadline covers the budget, the last scenario and startup", () => {
	assert.ok(SUPERVISOR_DEADLINE_MS >= PROBE_BUDGET_MS + SCENARIO_TIMEOUT_MS + STARTUP_MARGIN_MS);
	// Strictly more than the supervisor's 30 s default, which the scenario loop alone can exceed.
	assert.ok(SUPERVISOR_DEADLINE_MS > 30_000);
});

test("deferred resolves from outside", async () => {
	const gate = deferred();
	gate.resolve();
	await gate.promise;
});

test("bounded passes a result through and rejects a stuck promise with its label", async () => {
	assert.equal(await bounded(Promise.resolve(7), "fast"), 7);
	await assert.rejects(bounded(new Promise(() => {}), "stuck", 5), /timed out: stuck/);
});

test("attempt keeps a value or the (truncated) error", () => {
	assert.deepEqual(
		attempt(() => 3),
		{ value: 3 },
	);
	assert.equal(
		attempt(() => {
			throw new Error("x".repeat(300));
		}).threw?.length,
		200,
	);
	assert.equal(
		attempt(() => {
			throw "plain";
		}).threw,
		"plain",
	);
});

test("textOf joins text parts and ignores everything else", () => {
	assert.equal(textOf("plain"), "plain");
	assert.equal(
		textOf([{ type: "text", text: "a" }, { type: "image" }, undefined, { type: "text", text: "b" }]),
		"a\nb",
	);
	assert.equal(textOf(undefined), "");
});

test("summarizeBranch keeps one stable row per entry kind", () => {
	const branch = [
		{ id: "e0", type: "message", message: { role: "user", content: "hi" } },
		{
			id: "e1",
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "no" }],
				stopReason: "error",
				errorMessage: "429",
				provider: "faux",
				model: "a",
			},
		},
		{ id: "e2", type: "custom", customType: "pi.virtual-model-state", data: { n: 1 } },
		{ id: "e3", type: "context_edit", targetId: "e1", replacement: null },
		{ id: "e4", type: "label" },
	];
	const rows = summarizeBranch({ sessionManager: { getBranch: () => branch } });
	assert.deepEqual(rows, [
		{ type: "message", role: "user", text: "hi" },
		{
			type: "message",
			role: "assistant",
			text: "no",
			stopReason: "error",
			errorMessage: "429",
			dispatched: "faux/a",
		},
		{ type: "custom", customType: "pi.virtual-model-state", data: { n: 1 } },
		{ type: "context_edit", targetIndex: 1, replacement: null },
		{ type: "label" },
	]);
	assert.equal(stateEntries(rows).length, 1);
	assert.equal(
		countOf(rows, (row: { type: string }) => row.type === "message"),
		2,
	);
});

test("runScenarios records results, errors and timeouts, and reports progress after each", async () => {
	const seen: number[] = [];
	const results = await runScenarios(
		{
			fine: async (root: string) => ({ root }),
			throws: async () => {
				throw new Error("scenario broke");
			},
			stuck: () => new Promise(() => {}),
			rejectsPlain: () => Promise.reject("plain failure"),
		},
		"/root",
		(partial: object) => seen.push(Object.keys(partial).length),
		{ scenarioMs: 20 },
	);
	assert.deepEqual(results.fine, { ok: true, data: { root: "/root" } });
	assert.match(results.throws.error, /scenario broke/);
	assert.match(results.stuck.error, /timed out: stuck/);
	assert.equal(results.rejectsPlain.error, "plain failure");
	assert.deepEqual(seen, [1, 2, 3, 4]);
});

test("runScenarios skips scenarios once the budget is spent, with a reason", async () => {
	let clock = 0;
	const ran: string[] = [];
	const scenario = (id: string) => async () => {
		ran.push(id);
		clock += 60;
		return id;
	};
	const results = await runScenarios({ first: scenario("first"), second: scenario("second") }, "/root", () => {}, {
		budgetMs: 50,
		now: () => clock,
	});
	assert.deepEqual(ran, ["first"]);
	assert.equal(results.first.ok, true);
	assert.deepEqual(results.second, { ok: false, error: "skipped: probe budget of 50 ms exhausted" });
});

test("runScenarios defaults to the probe's own budget", async () => {
	assert.deepEqual(await runScenarios({ one: async () => 1 }, "/root", () => {}), { one: { ok: true, data: 1 } });
});
