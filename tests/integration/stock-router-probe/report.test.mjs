import assert from "node:assert/strict";
import test from "node:test";
import { counts, evaluate, HYPOTHESES, render } from "./report.mjs";
import { print, readReport } from "./run.mjs";

const row = (role, extra = {}) => ({ type: "message", role, ...extra });
const assistant = (stopReason, errorMessage) => row("assistant", { stopReason, errorMessage });
const route = (extra = {}) => ({
	registrant: "A",
	reason: "user",
	requestKeys: ["messages", "model", "reason", "signal", "thinkingLevel"],
	ctxSessionId: "id-A",
	lastUser: "",
	...extra,
});
const state = (data) => ({ type: "custom", customType: "pi.virtual-model-state", data });

/** Observations shaped like the ones the fixture records when every hypothesis holds. */
function holding() {
	const settle = (writes, edits, dispatch, observe = {}, abortFired = true) => ({
		ok: true,
		data: { settleWrites: writes, contextEdits: edits, afterRun: { dispatchCount: dispatch }, observe, abortFired },
	});
	const snapshot = (name, aStates, bStates, dispatchCount, routes) => ({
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
			"settle-abort-honoring-signal": settle(0, 0, 1, { settleSignalAborted: true }),
			"settle-abort-sync-in-handler": settle(1, 1, 1),
			"settle-abort-on-context-edit": settle(1, 1, 1),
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

const statuses = (report) => Object.fromEntries(evaluate(report).map((verdict) => [verdict.id, verdict.status]));

test("every hypothesis is confirmed by observations that satisfy it", () => {
	const result = statuses(holding());
	assert.equal(Object.keys(result).length, HYPOTHESES.length);
	for (const [id, status] of Object.entries(result)) assert.equal(status, "confirmed", id);
});

test("each hypothesis is refuted by contrary observations", () => {
	const mutations = {
		"H1-route-ctx-is-registrant": (r) => {
			r.scenarios.ownership.data.routes[0].ctxSessionId = "id-A";
		},
		"H2-request-carries-no-requester-identity": (r) => {
			r.scenarios.ownership.data.routes[0].requestKeys.push("session");
		},
		"H3-core-writes-state-to-requester-branch": (r) => {
			r.scenarios.ownership.data.steps[1].sessions[1].states.push(state({}));
		},
		"H4-disposed-registrant-stale-ctx-fails-closed": (r) => {
			r.scenarios.ownership.data.steps[3].dispatchCount = 4;
		},
		"H5-ignoring-handler-commits-after-abort": (r) => {
			r.scenarios["settle-abort-ignoring-signal"].data.settleWrites = 0;
		},
		"H6-honoring-handler-writes-nothing-after-abort": (r) => {
			r.scenarios["settle-abort-honoring-signal"].data.observe.settleSignalAborted = false;
		},
		"H7-sync-abort-in-handler-still-commits": (r) => {
			r.scenarios["settle-abort-sync-in-handler"].data.afterRun.dispatchCount = 2;
		},
		"H8-abort-while-context-edit-commits-suppresses-continuation": (r) => {
			r.scenarios["settle-abort-on-context-edit"].data.contextEdits = 0;
		},
		"H9-control-settle-recovers-once": (r) => {
			r.scenarios["settle-control"].data.afterRun.dispatchCount = 1;
		},
		"H10-429-retry-reaches-route-with-failed": (r) => {
			r.scenarios["failed-429-retry"].data.routes[1].failedModel = "b";
		},
		"H11-429-without-retry-needs-settle": (r) => {
			r.scenarios["failed-429-no-retry"].data.dispatchCount = 2;
		},
		"H12-replaced-denial-is-not-retried": (r) => {
			r.scenarios["denial-replaced-before-retry"].data.branch[0].errorMessage = "403";
		},
		"H13-raw-denial-text-can-trigger-retry": (r) => {
			r.scenarios["denial-raw-text-retries"].data.dispatchCount = 1;
		},
		"H14-route-throw-on-denial-blocks-fallback": (r) => {
			r.scenarios["denial-route-throws"].data.dispatchCount = 2;
		},
	};
	assert.deepEqual(Object.keys(mutations).sort(), HYPOTHESES.map((h) => h.id).sort());
	for (const [id, mutate] of Object.entries(mutations)) {
		const report = holding();
		mutate(report);
		const result = statuses(report);
		assert.equal(result[id], "refuted", id);
		for (const [other, status] of Object.entries(result)) {
			// The abort verdicts depend on the control run, so refuting it makes them inconclusive.
			const dependent = id.startsWith("H9") && /^H[5-8]-/.test(other);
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
	const byId = Object.fromEntries(result.map((verdict) => [verdict.id, verdict]));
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

test("render and counts summarize without hiding refutations", () => {
	const report = holding();
	report.scenarios["settle-control"].data.afterRun.dispatchCount = 1;
	const text = render(report);
	assert.match(text, /^stock version: 1\.9\.0/);
	assert.match(text, /REFUTED\s+H9-control-settle-recovers-once/);
	assert.match(text, /CONFIRMED\s+H1-route-ctx-is-registrant/);
	assert.match(render({ scenarios: {} }, []), /stock version: unknown/);
	const summary = counts(report);
	assert.deepEqual(summary["failed-429-retry"], { dispatches: 2, routeReasons: ["user", "retry"] });
	assert.deepEqual(summary.ownership.dispatches, 3);
	report.scenarios["settle-control"] = { ok: false, error: "boom" };
	assert.deepEqual(counts(report)["settle-control"], { error: "boom" });
});

test("readReport tolerates a missing file and print emits verdicts, counts and the raw record", () => {
	assert.equal(readReport("/nonexistent/router-probe.json"), undefined);
	const lines = [];
	print(holding(), (line) => lines.push(line));
	assert.equal(lines.length, 3);
	assert.match(lines[1], /^counts \{/);
	assert.match(lines[2], /^raw \{"stockVersion":"1\.9\.0"/);
});
