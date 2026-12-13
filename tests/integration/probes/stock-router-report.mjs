// Turns the raw observations of `fixture.mjs` into one verdict per source-reading hypothesis about
// stock Pi 1.9.0 (#1720). Plain Node, no stock imports. A hypothesis is only ever `confirmed` or
// `refuted` by recorded counts and transcript rows; a scenario that errored or lacks the data is
// `inconclusive`. The statements are inferences from reading the upstream source, NOT measurements,
// until a report produced by a real stock run says otherwise.

import { readFileSync } from "node:fs";

const IDENTITY_KEYS = ["session", "sessionId", "sessionManager", "requester", "appendEntry", "owner"];

/** Thrown when a scenario has no data to judge, so the verdict becomes `inconclusive`. */
class Missing extends Error {}

const need = (value, what) => {
	if (value === undefined || value === null) throw new Missing(what);
	return value;
};

const stepNamed = (data, name) =>
	need(
		data.steps.find((entry) => entry.name === name),
		`step ${name}`,
	);
const lastAssistant = (data) => need(data.branch.filter((row) => row.role === "assistant").at(-1), "assistant row");
/** Abort verdicts compare against the no-abort run: without a continuation there, "suppressed" proves nothing. */
const requireControl = (report) => {
	const control = report.scenarios["settle-control"];
	if (!control?.ok || control.data.afterRun?.dispatchCount !== 2)
		throw new Missing("settle-control did not dispatch one continuation");
};
const reasons = (data) => data.routes.map((route) => route.reason);

/** Hypotheses, each with the scenarios it needs and a judge returning `{ holds, evidence }`. */
export const HYPOTHESES = [
	{
		id: "H1-route-ctx-is-registrant",
		scenario: "ownership",
		statement: "route() receives the context of the LAST registrant, not of the session that made the request",
		judge(data) {
			const step = stepNamed(data, "A-requests-after-B-registered");
			const seen = need(
				data.routes.find((route) => route.lastUser === "from-A-1"),
				"route for from-A-1",
			);
			return {
				holds: seen.registrant === "B" && seen.ctxSessionId === data.ids.B && seen.ctxSessionId !== data.ids.A,
				evidence: `requester=${step.requester} registrant=${seen.registrant} ctxSession=${seen.ctxSessionId} A=${data.ids.A} B=${data.ids.B}`,
			};
		},
	},
	{
		id: "H2-request-carries-no-requester-identity",
		scenario: "ownership",
		statement: "the route request has no session or requester field, so ownership cannot be established inside route()",
		judge(data) {
			const keys = [...new Set(need(data.routes, "routes").flatMap((route) => route.requestKeys))];
			const leaked = keys.filter((key) => IDENTITY_KEYS.includes(key));
			return { holds: leaked.length === 0, evidence: `request keys: ${keys.join(",")}` };
		},
	},
	{
		id: "H3-core-writes-state-to-requester-branch",
		scenario: "ownership",
		statement: "the returned route `state` is stored on the REQUESTER's branch by core, never on the registrant's",
		judge(data) {
			const step = stepNamed(data, "A-requests-after-B-registered");
			const before = stepNamed(data, "A-alone");
			// A session that is not open yet has no state; an open one must have reported its states.
			const count = (snapshot, label, opened) => {
				const entry = snapshot.sessions.find((candidate) => candidate.label === label);
				return entry || opened ? need(entry?.states, `${label} states`).length : 0;
			};
			const aGain = count(step, "A", true) - count(before, "A", true);
			const bGain = count(step, "B", true) - count(before, "B", false);
			return { holds: aGain === 1 && bGain === 0, evidence: `state entries gained: A=${aGain} B=${bGain}` };
		},
	},
	{
		id: "H4-disposed-registrant-stale-ctx-fails-closed",
		scenario: "ownership",
		statement:
			"after the last registrant is disposed core still calls its route, whose ctx is stale; reading it throws, so the sibling's request errors before any provider dispatch",
		judge(data) {
			const step = stepNamed(data, "A-requests-after-registrant-disposed");
			const previous = stepNamed(data, "B-requests");
			const seen = need(
				data.routes.find((route) => route.lastUser === "from-A-2"),
				"route call for from-A-2",
			);
			const last = need(data.branchA.filter((row) => row.role === "assistant").at(-1), "assistant row");
			return {
				holds:
					seen.ctxThrew !== undefined && step.dispatchCount === previous.dispatchCount && last.stopReason === "error",
				evidence: `routeCalled=true ctxThrew=${seen.ctxThrew} dispatch ${previous.dispatchCount}->${step.dispatchCount} lastStop=${last.stopReason} error=${last.errorMessage}`,
			};
		},
	},
	{
		id: "H5-ignoring-handler-commits-after-abort",
		scenario: "settle-abort-ignoring-signal",
		statement:
			"abort during agent_before_settle: drafts from a handler that ignores ctx.signal are still committed, with no further dispatch",
		judge(data, report) {
			requireControl(report);
			const writes = need(data.settleWrites, "writes");
			return {
				holds: data.abortFired === true && writes === 1 && data.contextEdits === 1 && data.afterRun.dispatchCount === 1,
				evidence: `settleWrites=${writes} contextEdits=${data.contextEdits} dispatchAfterRun=${data.afterRun.dispatchCount} signalAborted=${data.observe.settleSignalAborted}`,
			};
		},
	},
	{
		id: "H6-honoring-handler-writes-nothing-after-abort",
		scenario: "settle-abort-honoring-signal",
		statement:
			"abort during agent_before_settle: a handler that checks ctx.signal writes nothing and nothing dispatches",
		judge(data, report) {
			requireControl(report);
			return {
				holds:
					data.abortFired === true &&
					need(data.settleWrites, "writes") === 0 &&
					data.contextEdits === 0 &&
					data.afterRun.dispatchCount === 1 &&
					data.observe.settleSignalAborted === true,
				evidence: `settleWrites=${data.settleWrites} contextEdits=${data.contextEdits} dispatchAfterRun=${data.afterRun.dispatchCount} signalAborted=${data.observe.settleSignalAborted}`,
			};
		},
	},
	{
		id: "H7-sync-abort-in-handler-still-commits",
		scenario: "settle-abort-sync-in-handler",
		statement:
			"abort() called inside the settle handler itself does not stop the returned drafts committing, but suppresses continuation",
		judge(data, report) {
			requireControl(report);
			return {
				holds:
					data.abortFired === true &&
					need(data.settleWrites, "writes") === 1 &&
					data.contextEdits === 1 &&
					data.afterRun.dispatchCount === 1,
				evidence: `settleWrites=${data.settleWrites} contextEdits=${data.contextEdits} dispatchAfterRun=${data.afterRun.dispatchCount}`,
			};
		},
	},
	{
		id: "H8-abort-while-context-edit-commits-suppresses-continuation",
		scenario: "settle-abort-on-context-edit",
		statement:
			"abort at the context_edit entry_appended event leaves the edit committed and suppresses the continuation request",
		judge(data, report) {
			requireControl(report);
			return {
				holds: data.abortFired === true && need(data.contextEdits, "edits") === 1 && data.afterRun.dispatchCount === 1,
				evidence: `contextEdits=${data.contextEdits} settleWrites=${data.settleWrites} dispatchAfterRun=${data.afterRun.dispatchCount}`,
			};
		},
	},
	{
		id: "H9-control-settle-recovers-once",
		scenario: "settle-control",
		statement: "without abort the settle drafts are committed and exactly one continuation dispatches",
		judge(data) {
			return {
				holds: need(data.settleWrites, "writes") === 1 && data.contextEdits === 1 && data.afterRun.dispatchCount === 2,
				evidence: `settleWrites=${data.settleWrites} contextEdits=${data.contextEdits} dispatchAfterRun=${data.afterRun.dispatchCount}`,
			};
		},
	},
	{
		id: "H10-429-retry-reaches-route-with-failed",
		scenario: "failed-429-retry",
		statement:
			"a synthetic 429 is auto-retried: route runs again with reason=retry and request.failed, and fails over to model b",
		judge(data) {
			const retry = need(
				data.routes.find((route) => route.reason === "retry"),
				"retry route",
			);
			const dispatched = data.providerCalls.map((call) => call.model);
			return {
				holds:
					/429/.test(retry.failedError ?? "") &&
					retry.failedModel === "a" &&
					dispatched.join() === "a,b" &&
					data.dispatchCount === 2,
				evidence: `reasons=${reasons(data)} failedModel=${retry.failedModel} dispatched=${dispatched} failedError=${retry.failedError}`,
			};
		},
	},
	{
		id: "H11-429-without-retry-needs-settle",
		scenario: "failed-429-no-retry",
		statement:
			"with auto-retry disabled a 429 never reaches route() again; one dispatch, an error row, and recovery would need agent_before_settle",
		judge(data) {
			const last = lastAssistant(data);
			return {
				holds: data.dispatchCount === 1 && reasons(data).join() === "user" && last.stopReason === "error",
				evidence: `reasons=${reasons(data)} dispatch=${data.dispatchCount} lastStop=${last.stopReason}`,
			};
		},
	},
	{
		id: "H12-replaced-denial-is-not-retried",
		scenario: "denial-replaced-before-retry",
		statement:
			"replacing a denial's errorMessage in message_end stops core retrying it: one dispatch, one route call, no fallback",
		judge(data) {
			const last = lastAssistant(data);
			return {
				holds:
					data.dispatchCount === 1 &&
					reasons(data).join() === "user" &&
					last.errorMessage === "Provider request stopped.",
				evidence: `reasons=${reasons(data)} dispatch=${data.dispatchCount} error=${last.errorMessage}`,
			};
		},
	},
	{
		id: "H13-raw-denial-text-can-trigger-retry",
		scenario: "denial-raw-text-retries",
		statement:
			"an unreplaced denial whose text matches core's retry pattern is retried and fails over, i.e. the replacement is load-bearing",
		judge(data) {
			return {
				holds: data.dispatchCount === 2 && reasons(data).includes("retry"),
				evidence: `reasons=${reasons(data)} dispatch=${data.dispatchCount} dispatched=${data.providerCalls.map((call) => call.model)}`,
			};
		},
	},
	{
		id: "H14-route-throw-on-denial-blocks-fallback",
		scenario: "denial-route-throws",
		statement:
			"route() throwing on a retry after denial ends the request with an error row and no second provider dispatch",
		judge(data) {
			const last = lastAssistant(data);
			return {
				holds:
					data.dispatchCount === 1 &&
					reasons(data).includes("retry") &&
					last.stopReason === "error" &&
					/route refused/.test(last.errorMessage ?? ""),
				evidence: `reasons=${reasons(data)} dispatch=${data.dispatchCount} lastStop=${last.stopReason} error=${last.errorMessage}`,
			};
		},
	},
	{
		id: "H15-aborted-settle-retains-error-and-needs-fresh-request",
		scenario: "settle-abort-honoring-signal",
		statement:
			"when an aborted settle leaves no recovery, the original error row is retained with no dispatch, and only a fresh user request dispatches again",
		judge(data, report) {
			requireControl(report);
			const kept = need(
				data.afterRun.branch.filter((row) => row.role === "assistant").at(-1),
				"assistant row after the aborted run",
			);
			const fresh = lastAssistant(data);
			return {
				holds:
					kept.stopReason === "error" &&
					/quota/.test(kept.errorMessage ?? "") &&
					data.afterRun.dispatchCount === 1 &&
					data.followUp.rejected === undefined &&
					data.dispatchCount === 2 &&
					fresh.stopReason !== "error" &&
					fresh.text === "recovered",
				evidence: `keptStop=${kept.stopReason} keptError=${kept.errorMessage} dispatch ${data.afterRun.dispatchCount}->${data.dispatchCount} freshText=${fresh.text}`,
			};
		},
	},
	{
		id: "H16-late-settle-confirmation-never-reaches-sibling",
		scenario: "session-switch-late-confirmation",
		statement:
			"after the requester is torn down and a sibling registered, drafts its settle handler returns late are never written to the sibling and dispatch nothing",
		judge(data) {
			const siblingWrites = need(data.sibling.settleWrites, "sibling writes");
			return {
				holds: siblingWrites === 0 && data.dispatchCount === 1,
				evidence: `siblingWrites=${siblingWrites} requesterWrites=${data.requester.settleWrites} dispatch=${data.dispatchCount} outcome=${data.outcome.rejected} ctxThrew=${data.observe.settleCtxThrew}`,
			};
		},
	},
	{
		id: "H17-partial-output-not-replayed-on-failover",
		scenario: "partial-output-429-retry",
		statement:
			"a failed response that streamed partial output is retried on the fail-over model without that partial text in the request transcript",
		judge(data) {
			const retried = need(data.providerCalls[1], "retry provider call");
			return {
				holds:
					data.providerCalls.map((call) => call.model).join() === "a,b" &&
					!retried.transcript.some((entry) => entry.startsWith("assistant:")),
				evidence: `dispatched=${data.providerCalls.map((call) => call.model)} retryTranscript=${retried.transcript.join("|")}`,
			};
		},
	},
];

/**
 * One verdict per hypothesis: `confirmed`, `refuted` or `inconclusive` (with the reason). A judge
 * that fails for any reason other than missing data is reported as a `judge error`, never hidden.
 */
export function evaluate(report, hypotheses = HYPOTHESES) {
	if (!report || typeof report !== "object" || typeof report.scenarios !== "object") {
		throw new Error("Not a router probe report: missing `scenarios`");
	}
	return hypotheses.map(({ id, scenario, statement, judge }) => {
		const result = report.scenarios[scenario];
		if (!result) return { id, statement, status: "inconclusive", evidence: `scenario ${scenario} absent` };
		if (!result.ok)
			return { id, statement, status: "inconclusive", evidence: `scenario ${scenario} errored: ${result.error}` };
		try {
			const { holds, evidence } = judge(result.data, report);
			return { id, statement, status: holds ? "confirmed" : "refuted", evidence };
		} catch (error) {
			const evidence =
				error instanceof Missing
					? `missing data: ${error.message}`
					: `judge error: ${error} (a probe bug, not a measurement)`;
			return { id, statement, status: "inconclusive", evidence };
		}
	});
}

/** Plain-text verdict table; the raw JSON stays the record of what was measured. */
export function render(report) {
	const lines = [`stock version: ${report.stockVersion ?? "unknown"}`];
	for (const verdict of evaluate(report)) {
		lines.push(
			`${verdict.status.toUpperCase().padEnd(12)} ${verdict.id}`,
			`  hypothesis: ${verdict.statement}`,
			`  evidence: ${verdict.evidence}`,
		);
	}
	return lines.join("\n");
}

/**
 * Parse the probe's report. A missing or truncated file (a killed run) gives `undefined`; any other
 * read error is a real failure and propagates.
 */
export function readReport(path) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		if (error instanceof SyntaxError || error?.code === "ENOENT") return undefined;
		throw error;
	}
}

/** Print the verdicts and then the raw record, the only evidence that leaves a disposable host. */
export function print(report) {
	console.log(render(report));
	console.log(`raw ${JSON.stringify(report)}`);
}
