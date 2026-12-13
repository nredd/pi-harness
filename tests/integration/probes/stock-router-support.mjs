// Stock-independent helpers of the stock router probe (#1720): timing budget, bounded waits, branch
// summaries and the scenario loop. Plain Node with no Pi imports, so `check-probes` measures it;
// `../stock-router-probe/fixture.mjs` (which needs the upstream runtime) and `run.mjs` import it.

/** Limit for one awaited step (a prompt, a gate) inside a scenario. */
export const STEP_TIMEOUT_MS = 6000;
/** Limit for one whole scenario. */
export const SCENARIO_TIMEOUT_MS = 2 * STEP_TIMEOUT_MS;
/** No scenario starts after this much total time; later ones are recorded as skipped. */
export const PROBE_BUDGET_MS = 90_000;
/** Time for the upstream process to start and the command to begin, beyond the probe's own budget. */
export const STARTUP_MARGIN_MS = 30_000;
/** Supervisor deadline for the whole probe invocation: covers the budget, the last scenario and startup. */
export const SUPERVISOR_DEADLINE_MS = PROBE_BUDGET_MS + SCENARIO_TIMEOUT_MS + STARTUP_MARGIN_MS;

const STATE_ENTRY = "pi.virtual-model-state";

/** A promise with its resolver exposed, for gating a handler from the scenario body. */
export function deferred() {
	let resolve;
	const promise = new Promise((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

/** Reject after `ms` so one stuck scenario cannot hang the whole run. */
export function bounded(promise, label, ms = STEP_TIMEOUT_MS) {
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Read a value that may throw (a disposed session's context getters throw), keeping the error. */
export function attempt(read) {
	try {
		return { value: read() };
	} catch (error) {
		return { threw: String(error?.message ?? error).slice(0, 200) };
	}
}

/** The text of message content, whether a plain string or a list of parts. */
export function textOf(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => part?.type === "text")
		.map((part) => part.text)
		.join("\n");
}

/** Compact, stable view of a branch: one row per entry, `targetIndex` instead of raw ids. */
export function summarizeBranch(session) {
	const branch = session.sessionManager.getBranch();
	const index = new Map(branch.map((entry, position) => [entry.id, position]));
	return branch.map((entry) => {
		const row = { type: entry.type };
		if (entry.type === "message") {
			row.role = entry.message.role;
			row.text = textOf(entry.message.content).slice(0, 80);
			if (entry.message.role === "assistant") {
				row.stopReason = entry.message.stopReason;
				row.errorMessage = entry.message.errorMessage;
				row.dispatched = `${entry.message.provider}/${entry.message.model}`;
			}
		} else if (entry.type === "custom") {
			row.customType = entry.customType;
			row.data = entry.data;
		} else if (entry.type === "context_edit") {
			row.targetIndex = index.get(entry.targetId);
			row.replacement = entry.replacement;
		}
		return row;
	});
}

/** How many rows satisfy `predicate`. */
export const countOf = (rows, predicate) => rows.filter(predicate).length;

/** The router-state rows of a summarized branch. */
export const stateEntries = (rows) => rows.filter((row) => row.type === "custom" && row.customType === STATE_ENTRY);

/**
 * Run every scenario independently: a failing one records its error and the rest still run. Once
 * `budgetMs` has elapsed no further scenario starts; each is recorded as skipped (so its verdicts
 * are inconclusive with a reason) instead of being left to a supervisor kill. `onProgress` sees the
 * results after every scenario so a kill still leaves a partial record.
 */
export async function runScenarios(
	scenarios,
	root,
	onProgress,
	{ budgetMs = PROBE_BUDGET_MS, scenarioMs = SCENARIO_TIMEOUT_MS, now = Date.now } = {},
) {
	const started = now();
	const results = {};
	for (const [id, run] of Object.entries(scenarios)) {
		if (now() - started >= budgetMs) {
			results[id] = { ok: false, error: `skipped: probe budget of ${budgetMs} ms exhausted` };
		} else {
			try {
				results[id] = { ok: true, data: await bounded(run(root), id, scenarioMs) };
			} catch (error) {
				results[id] = { ok: false, error: String(error?.stack ?? error).slice(0, 600) };
			}
		}
		await onProgress(results);
	}
	return results;
}
