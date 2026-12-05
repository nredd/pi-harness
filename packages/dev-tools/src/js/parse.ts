/** Parse Vitest's JSON reporter (Jest-compatible) output into counts and failures. */

import { relative } from "node:path";

export interface JsFailure {
	file: string;
	name: string;
	message: string;
}

export interface VitestSummary {
	counts: { total: number; passed: number; failed: number; skipped: number };
	failures: JsFailure[];
	/** Test files the report lists, run or not. */
	files: number;
}

/** Longest failure message kept per failure; a stack in a snapshot diff can run to megabytes. */
const MAX_MESSAGE_CHARS = 2000;

interface RawAssertion {
	fullName: string;
	status: string;
	failureMessages: string[];
}
interface RawFile {
	name: string;
	status: string;
	message?: string;
	assertionResults: RawAssertion[];
}
interface RawReport {
	numTotalTests: number;
	numPassedTests: number;
	numFailedTests: number;
	numPendingTests: number;
	numTodoTests: number;
	testResults: RawFile[];
}

/**
 * Summarise a Vitest JSON report. A failed test is one failure; a file that failed without any
 * failed test (collection or import error) is one failure named `(file)`. Passing tests are dropped.
 * Returns undefined when `text` is not a report, e.g. a run killed mid-write.
 */
export function parseVitestReport(text: string, root: string): VitestSummary | undefined {
	let raw: RawReport;
	try {
		raw = JSON.parse(text);
		if (!Array.isArray(raw.testResults)) return undefined;
	} catch {
		return undefined;
	}
	const failures: JsFailure[] = [];
	for (const file of raw.testResults) {
		const path = relative(root, file.name);
		const bad = file.assertionResults.filter((a) => a.status === "failed");
		for (const a of bad)
			failures.push({
				file: path,
				name: a.fullName,
				message: a.failureMessages.join("\n").slice(0, MAX_MESSAGE_CHARS),
			});
		if (bad.length === 0 && file.status === "failed")
			failures.push({ file: path, name: "(file)", message: (file.message ?? "").slice(0, MAX_MESSAGE_CHARS) });
	}
	return {
		counts: {
			total: raw.numTotalTests,
			passed: raw.numPassedTests,
			failed: raw.numFailedTests,
			skipped: raw.numPendingTests + raw.numTodoTests,
		},
		failures,
		files: raw.testResults.length,
	};
}
