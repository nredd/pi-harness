import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { test, vi } from "vitest";

// The module is plain JS shared with `run.mjs`; a URL import keeps its observations untyped.
const MODULE = new URL("./stock-router-report.mjs", import.meta.url).href;
const { evaluate, HYPOTHESES, print, readReport, render } = await import(MODULE);

const row = (role: string, extra: object = {}) => ({ type: "message", role, ...extra });
const assistant = (stopReason: string, errorMessage?: string) => row("assistant", { stopReason, errorMessage });
const route = (extra: object = {}) => ({
	registrant: "A",
	reason: "user",
	requestKeys: ["messages", "model", "reason", "signal", "thinkingLevel"],
	ctxSessionId: "id-A",
	lastUser: "",
	...extra,
});
const state = (data: object) => ({ type: "custom", customType: "pi.virtual-model-state", data });

/** Observations shaped like the ones the fixture records when every hypothesis holds. */
function build() {
	const settle = (writes: number, edits: number, dispatch: number, observe: object = {}, abortFired = true) => ({
		ok: true,
		data: { settleWrites: writes, contextEdits: edits, afterRun: { dispatchCount: dispatch }, observe, abortFired },
	});
	const snapshot = (
		name: string,
		aStates: object[],
		bStates: object[] | undefined,
		dispatchCount: number,
		routes: number,
	) => ({
		name,
		requester: "A",
		dispatchCount,
		routes,
		sessions: [
			{ label: "A", id: "id-A", states: aStates.map(state) },
			...(bStates ? [{ label: "B", id: "id-B", states: bStates.map(state) }] : []),
		],
	});
	return {
		stockVersion: "1.9.0",
		scenarios: {
			ownership: {
				ok: true,
				data: {
					ids: { A: "id-A", B: "id-B" },
					routes: [
						route({ registrant: "B", ctxSessionId: "id-B", lastUser: "from-A-1" }),
						route({ registrant: "B", ctxThrew: "stale ctx", lastUser: "from-A-2" }),
					],
					steps: [
						snapshot("A-alone", [{}], undefined, 1, 1),
						snapshot("A-requests-after-B-registered", [{}, {}], [], 2, 2),
						snapshot("B-requests", [{}, {}], [{}], 3, 3),
						snapshot("A-requests-after-registrant-disposed", [{}, {}], [], 3, 3),
					],
					branchA: [assistant("stop"), assistant("error", "stale extension ctx")],
				},
			},
			"settle-control": settle(1, 1, 2, {}, false),
			"settle-abort-ignoring-signal": settle(1, 1, 1, { settleSignalAborted: true }),
			"settle-abort-honoring-signal": {
				ok: true,
				data: {
					...settle(0, 0, 1, { settleSignalAborted: true }).data,
					afterRun: {
						dispatchCount: 1,
						branch: [{ ...assistant("error", "insufficient_quota: quota exhausted"), text: "" }],
					},
					followUp: {},
					dispatchCount: 2,
					branch: [
						assistant("error", "insufficient_quota: quota exhausted"),
						{ ...assistant("stop"), text: "recovered" },
					],
				},
			},
			"settle-abort-sync-in-handler": settle(1, 1, 1),
			"settle-abort-on-context-edit": settle(1, 1, 1),
			"session-switch-late-confirmation": {
				ok: true,
				data: {
					outcome: {},
					dispatchCount: 1,
					observe: { settleCtxThrew: "stale extension ctx" },
					requester: { settleWrites: 0 },
					sibling: { settleWrites: 0 },
				},
			},
			"partial-output-429-retry": {
				ok: true,
				data: {
					providerCalls: [
						{ model: "a", transcript: ["user:please answer"] },
						{ model: "b", transcript: ["user:please answer"] },
					],
				},
			},
			"failed-429-retry": {
				ok: true,
				data: {
					dispatchCount: 2,
					providerCalls: [{ model: "a" }, { model: "b" }],
					routes: [route(), route({ reason: "retry", failedError: "429 Too Many Requests", failedModel: "a" })],
				},
			},
			"failed-429-no-retry": {
				ok: true,
				data: { dispatchCount: 1, routes: [route()], branch: [assistant("error", "429")] },
			},
			"denial-replaced-before-retry": {
				ok: true,
				data: { dispatchCount: 1, routes: [route()], branch: [assistant("error", "Provider request stopped.")] },
			},
			"denial-raw-text-retries": {
				ok: true,
				data: {
					dispatchCount: 2,
					providerCalls: [{ model: "a" }, { model: "b" }],
					routes: [route(), route({ reason: "retry" })],
				},
			},
			"denial-route-throws": {
				ok: true,
				data: {
					dispatchCount: 1,
					routes: [route(), route({ reason: "retry" })],
					branch: [assistant("error", "route refused: provider denial, no fallback")],
				},
			},
		},
	};
}

/** A fresh, untyped copy so each test can mutate it freely. */
function holding() {
	return JSON.parse(JSON.stringify(build()));
}
type Report = ReturnType<typeof holding>;

const statuses = (report: Report) =>
	Object.fromEntries(evaluate(report).map((verdict: { id: string; status: string }) => [verdict.id, verdict.status]));

test("every hypothesis is confirmed by observations that satisfy it", () => {
	const result = statuses(holding());
	assert.equal(Object.keys(result).length, HYPOTHESES.length);
	for (const [id, status] of Object.entries(result)) assert.equal(status, "confirmed", id);
});

test("each hypothesis is refuted by contrary observations", () => {
	const mutations = {
		"H1-route-ctx-is-registrant": (r: Report) => {
			r.scenarios.ownership.data.routes[0].ctxSessionId = "id-A";
		},
		"H2-request-carries-no-requester-identity": (r: Report) => {
			r.scenarios.ownership.data.routes[0].requestKeys.push("session");
		},
		"H3-core-writes-state-to-requester-branch": (r: Report) => {
			r.scenarios.ownership.data.steps[1].sessions[1].states.push(state({}));
		},
		"H4-disposed-registrant-stale-ctx-fails-closed": (r: Report) => {
			r.scenarios.ownership.data.steps[3].dispatchCount = 4;
		},
		"H5-ignoring-handler-commits-after-abort": (r: Report) => {
			r.scenarios["settle-abort-ignoring-signal"].data.settleWrites = 0;
		},
		"H6-honoring-handler-writes-nothing-after-abort": (r: Report) => {
			r.scenarios["settle-abort-honoring-signal"].data.observe.settleSignalAborted = false;
		},
		"H7-sync-abort-in-handler-still-commits": (r: Report) => {
			r.scenarios["settle-abort-sync-in-handler"].data.afterRun.dispatchCount = 2;
		},
		"H8-abort-while-context-edit-commits-suppresses-continuation": (r: Report) => {
			r.scenarios["settle-abort-on-context-edit"].data.contextEdits = 0;
		},
		"H9-control-settle-recovers-once": (r: Report) => {
			r.scenarios["settle-control"].data.afterRun.dispatchCount = 1;
		},
		"H10-429-retry-reaches-route-with-failed": (r: Report) => {
			r.scenarios["failed-429-retry"].data.routes[1].failedModel = "b";
		},
		"H11-429-without-retry-needs-settle": (r: Report) => {
			r.scenarios["failed-429-no-retry"].data.dispatchCount = 2;
		},
		"H12-replaced-denial-is-not-retried": (r: Report) => {
			r.scenarios["denial-replaced-before-retry"].data.branch[0].errorMessage = "403";
		},
		"H13-raw-denial-text-can-trigger-retry": (r: Report) => {
			r.scenarios["denial-raw-text-retries"].data.dispatchCount = 1;
		},
		"H14-route-throw-on-denial-blocks-fallback": (r: Report) => {
			r.scenarios["denial-route-throws"].data.dispatchCount = 2;
		},
		"H15-aborted-settle-retains-error-and-needs-fresh-request": (r: Report) => {
			r.scenarios["settle-abort-honoring-signal"].data.afterRun.branch[0].stopReason = "stop";
		},
		"H16-late-settle-confirmation-never-reaches-sibling": (r: Report) => {
			r.scenarios["session-switch-late-confirmation"].data.sibling.settleWrites = 1;
		},
		"H17-partial-output-not-replayed-on-failover": (r: Report) => {
			r.scenarios["partial-output-429-retry"].data.providerCalls[1].transcript.push("assistant:half an answer");
		},
	};
	assert.deepEqual(Object.keys(mutations).sort(), HYPOTHESES.map((h: { id: string }) => h.id).sort());
	for (const [id, mutate] of Object.entries(mutations)) {
		const report = holding();
		mutate(report);
		const result = statuses(report);
		assert.equal(result[id], "refuted", id);
		for (const [other, status] of Object.entries(result)) {
			// The abort verdicts depend on the control run, so refuting it makes them inconclusive.
			const dependent = id.startsWith("H9") && /^H(?:[5-8]|15)-/.test(other);
			if (other !== id) assert.equal(status, dependent ? "inconclusive" : "confirmed", `${id} leaked into ${other}`);
		}
	}
});

test("abort verdicts need the control run's continuation and a fired abort", () => {
	const noControl = holding();
	noControl.scenarios["settle-control"].data.afterRun.dispatchCount = 1;
	const result = statuses(noControl);
	assert.equal(result["H9-control-settle-recovers-once"], "refuted");
	for (const id of [
		"H5-ignoring-handler-commits-after-abort",
		"H6-honoring-handler-writes-nothing-after-abort",
		"H7-sync-abort-in-handler-still-commits",
		"H8-abort-while-context-edit-commits-suppresses-continuation",
	])
		assert.equal(result[id], "inconclusive", id);
	const unfired = holding();
	unfired.scenarios["settle-abort-on-context-edit"].data.abortFired = false;
	assert.equal(statuses(unfired)["H8-abort-while-context-edit-commits-suppresses-continuation"], "refuted");
});

test("a denial that never reached a retry route does not confirm the throw hypothesis", () => {
	const report = holding();
	report.scenarios["denial-route-throws"].data.routes = [route()];
	assert.equal(statuses(report)["H14-route-throw-on-denial-blocks-fallback"], "refuted");
});

test("a route that was never called after dispose does not confirm H4", () => {
	const report = holding();
	report.scenarios.ownership.data.routes.pop();
	assert.equal(statuses(report)["H4-disposed-registrant-stale-ctx-fails-closed"], "inconclusive");
});

test("errored, absent and malformed scenarios are inconclusive, never confirmed", () => {
	const report = holding();
	report.scenarios["settle-control"] = { ok: false, error: "timed out: settle-control" };
	delete report.scenarios["failed-429-retry"];
	report.scenarios["denial-route-throws"] = { ok: true, data: { dispatchCount: 1, routes: [], branch: [] } };
	report.scenarios["failed-429-no-retry"] = { ok: true, data: {} };
	const result = evaluate(report);
	const byId = Object.fromEntries(result.map((verdict: { id: string; status: string }) => [verdict.id, verdict]));
	assert.equal(byId["H9-control-settle-recovers-once"].status, "inconclusive");
	assert.match(byId["H9-control-settle-recovers-once"].evidence, /timed out/);
	assert.equal(byId["H10-429-retry-reaches-route-with-failed"].status, "inconclusive");
	assert.match(byId["H10-429-retry-reaches-route-with-failed"].evidence, /absent/);
	assert.equal(byId["H14-route-throw-on-denial-blocks-fallback"].status, "inconclusive");
	assert.equal(byId["H11-429-without-retry-needs-settle"].status, "inconclusive");
});

test("a non-report is rejected", () => {
	assert.throws(() => evaluate(undefined), /Not a router probe report/);
	assert.throws(() => evaluate({}), /Not a router probe report/);
});

test("render summarizes without hiding refutations", () => {
	const report = holding();
	report.scenarios["settle-control"].data.afterRun.dispatchCount = 1;
	const text = render(report);
	assert.match(text, /^stock version: 1\.9\.0/);
	assert.match(text, /REFUTED\s+H9-control-settle-recovers-once/);
	assert.match(text, /CONFIRMED\s+H1-route-ctx-is-registrant/);
	assert.match(render({ scenarios: {} }), /stock version: unknown/);
});

test("readReport returns the record, and undefined for a missing or truncated file", ({ onTestFinished }) => {
	const dir = makeTestTempDir("router-report-", onTestFinished);
	const good = join(dir, "good.json");
	writeFileSync(good, JSON.stringify(holding()));
	const cut = join(dir, "cut.json");
	writeFileSync(cut, '{"scenarios": {');
	assert.equal(readReport(good).stockVersion, "1.9.0");
	assert.equal(readReport(cut), undefined);
	assert.equal(readReport(join(dir, "absent.json")), undefined);
});

test("readReport propagates read errors that are not a missing or truncated file", ({ onTestFinished }) => {
	const dir = makeTestTempDir("router-report-", onTestFinished);
	assert.throws(() => readReport(dir), { code: "EISDIR" });
});

test("print emits the verdicts and then the raw record", () => {
	const logged: string[] = [];
	const spy = vi.spyOn(console, "log").mockImplementation((line: string) => {
		logged.push(line);
	});
	try {
		print(holding());
	} finally {
		spy.mockRestore();
	}
	assert.equal(logged.length, 2);
	assert.match(logged[0] ?? "", /^stock version: 1\.9\.0/);
	assert.match(logged[1] ?? "", /^raw \{"stockVersion":"1\.9\.0"/);
});

test("a judge that fails for a reason other than missing data is reported, not hidden", () => {
	const broken = (judge: () => never) => [{ id: "HX", scenario: "ownership", statement: "x", judge }];
	const [typed] = evaluate(
		holding(),
		broken(() => (null as unknown as { x: number }).x as never),
	);
	assert.equal(typed.status, "inconclusive");
	assert.match(typed.evidence, /judge error: TypeError/);
	const [ranged] = evaluate(
		holding(),
		broken(() => {
			throw new RangeError("boom");
		}),
	);
	assert.match(ranged.evidence, /judge error: RangeError: boom \(a probe bug/);
});

test("rows without error text refute the text-matching hypotheses", () => {
	const report = holding();
	delete report.scenarios["failed-429-retry"].data.routes[1].failedError;
	delete report.scenarios["denial-route-throws"].data.branch[0].errorMessage;
	delete report.scenarios["settle-abort-honoring-signal"].data.afterRun.branch[0].errorMessage;
	const result = statuses(report);
	assert.equal(result["H10-429-retry-reaches-route-with-failed"], "refuted");
	assert.equal(result["H14-route-throw-on-denial-blocks-fallback"], "refuted");
	assert.equal(result["H15-aborted-settle-retains-error-and-needs-fresh-request"], "refuted");
});
