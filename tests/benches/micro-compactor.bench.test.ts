import { describe, expect, it } from "vitest";
import { MIN_MICRO_SAVINGS_CHARS, MicroCompactor } from "../../packages/session-kit/src/compaction/micro.ts";
import { recordBench } from "./bench-record.ts";

type TestMessage = Parameters<MicroCompactor["apply"]>[0][number];

function toolResult(id: string, toolName: string, body: string): TestMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName,
		content: [{ type: "text", text: body }],
		isError: false,
		timestamp: 1,
	} as unknown as TestMessage;
}

function userMsg(text: string): TestMessage {
	return {
		role: "user",
		content: [{ type: "text", text }],
		timestamp: 1,
	} as unknown as TestMessage;
}

function assistantMsg(text: string): TestMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		timestamp: 1,
	} as unknown as TestMessage;
}

function totalToolChars(messages: readonly TestMessage[]): number {
	let chars = 0;
	for (const msg of messages) {
		const m = msg as { role?: string; content?: Array<{ type?: string; text?: string }> };
		if (m.role !== "toolResult" || !Array.isArray(m.content)) continue;
		for (const block of m.content) {
			if (block.type === "text" && typeof block.text === "string") chars += block.text.length;
		}
	}
	return chars;
}

describe("micro-compactor deterministic benchmarks", () => {
	it("reduces stale tool-output footprint while preserving KV-cache prefix byte identity", () => {
		const start = performance.now();
		const compactor = new MicroCompactor();

		// 20 turns: first 12 turns carry 4_500-char tool outputs (54_000 stale chars); last 8 turns are recent.
		const messages: TestMessage[] = [];
		for (let turn = 0; turn < 20; turn++) {
			messages.push(userMsg(`Turn ${turn} request`));
			const body = turn < 12 ? `line ${turn}\n`.repeat(500) : `recent output ${turn}\n`.repeat(120);
			messages.push(toolResult(`call-${turn}`, turn % 2 === 0 ? "read" : "bash", body));
			messages.push(assistantMsg(`Turn ${turn} summary`));
		}

		// 20 user+assistant pairs = 40 turns; RECENT_TURNS_KEPT = 8 keeps the last 4 pairs (messages 48..59) untouched.
		const recentStart = 48;
		const staleBefore = totalToolChars(messages.slice(0, recentStart));
		const recentBefore = JSON.stringify(messages.slice(recentStart));

		const compacted1 = compactor.apply(messages);
		expect(compacted1).toBeDefined();
		const firstCompacted = compacted1 as TestMessage[];

		// Append 1 new turn inside the frozen checkpoint window (no checkpoint advance yet -> byte-identical prefix).
		const nextTurnMessages = [...messages, userMsg("Turn 20"), assistantMsg("Turn 20 reply")];
		const compacted2 = compactor.apply(nextTurnMessages);
		expect(compacted2).toBeDefined();
		const secondCompacted = compacted2 as TestMessage[];

		const prefixBefore = JSON.stringify(firstCompacted.slice(0, recentStart));
		const prefixAfter = JSON.stringify(secondCompacted.slice(0, recentStart));
		expect(prefixAfter).toBe(prefixBefore);

		const staleAfter = totalToolChars(firstCompacted.slice(0, recentStart));
		const netSavedChars = staleBefore - staleAfter;
		const savingsPct = Math.round((netSavedChars / staleBefore) * 1000) / 10;

		expect(netSavedChars).toBeGreaterThanOrEqual(MIN_MICRO_SAVINGS_CHARS);
		expect(savingsPct).toBeGreaterThanOrEqual(70);
		// Recent 8 turns must remain completely untouched.
		expect(JSON.stringify(firstCompacted.slice(recentStart))).toBe(recentBefore);

		recordBench({
			suite: "session-kit",
			case: "micro-compactor-kv-cache",
			metrics: {
				staleCharsBefore: staleBefore,
				staleCharsAfter: staleAfter,
				netSavedChars,
				savingsPct,
				prefixByteStable: prefixAfter === prefixBefore,
			},
			elapsedMs: performance.now() - start,
		});
	});

	it("suppresses sub-threshold folds below MIN_MICRO_SAVINGS_CHARS to avoid cache churn", () => {
		const start = performance.now();
		const compactor = new MicroCompactor();

		// 12 turns with only 1 stale tool output of 2_500 chars (< MIN_MICRO_SAVINGS_CHARS = 4_000).
		const messages: TestMessage[] = [];
		for (let turn = 0; turn < 12; turn++) {
			messages.push(userMsg(`Turn ${turn}`));
			if (turn === 0) messages.push(toolResult("small-stale", "read", "x".repeat(2_500)));
			messages.push(assistantMsg(`Reply ${turn}`));
		}

		const result = compactor.apply(messages);
		expect(result).toBeUndefined();
		expect(compactor.boundary).toBe(0);

		recordBench({
			suite: "session-kit",
			case: "micro-compactor-min-savings-guard",
			metrics: {
				minSavingsFloor: MIN_MICRO_SAVINGS_CHARS,
				noopVerified: result === undefined,
				boundaryAfter: compactor.boundary,
			},
			elapsedMs: performance.now() - start,
		});
	});
});
