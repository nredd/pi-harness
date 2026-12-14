import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { judgeOffTopic } from "../src/offtopic-judge.ts";

const model = "cloudflare-workers-ai/@cf/cloudflare/clef";
const response = { answer: "", results: [] };
type Registry = Parameters<typeof judgeOffTopic>[3];

/** The fake intentionally accepts malformed responses, as a remote classifier can return them. */
function registry(classify: () => unknown): Registry {
	return {
		findOfType: (() => ({ id: "classifier" })) as Registry["findOfType"],
		classify: (async () => classify()) as Registry["classify"],
	};
}

test("an older registry reports that classifiers are unavailable", async () => {
	const judge = await judgeOffTopic(model, "q", response, { findOfType: registry(() => null).findOfType } as Registry);
	assert.deepEqual(judge, { error: "this Pi version cannot run classifier models; update Pi" });
});

test("classifies missing answers, invalid probabilities and malformed failures", async () => {
	const cases: [() => unknown, RegExp][] = [
		[() => ({ stopReason: "length" }), /stopped with length/],
		[() => ({ stopReason: "stop" }), /not one of its labels/],
		[() => ({ stopReason: "stop", answers: { relevance: { choice: "addresses" } } }), /not one of its labels/],
		[
			() => ({
				stopReason: "stop",
				answers: { relevance: { choice: "addresses", probabilities: { addresses: 2, off_topic: -1 } } },
			}),
			/probabilities do not match the labels/,
		],
		[() => Promise.reject("classifier offline"), /classifier offline/],
	];
	for (const [classify, pattern] of cases) {
		const result = await judgeOffTopic(model, "q", response, registry(classify));
		assert.ok("error" in result);
		assert.match(result.error, pattern);
	}
});

test("reports the deadline whether the classifier throws or returns", async () => {
	const controller = new AbortController();
	vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
	controller.abort();
	for (const classify of [() => ({ stopReason: "stop" }), () => Promise.reject(new Error("deadline"))]) {
		assert.deepEqual(await judgeOffTopic(model, "q", response, registry(classify)), { error: "timed out after 10 s" });
	}
});
