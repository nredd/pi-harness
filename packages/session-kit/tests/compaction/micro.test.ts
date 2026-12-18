import type { estimateTokens } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

type AgentMessage = Parameters<typeof estimateTokens>[0];

import {
	CHECKPOINT_BYTE_THRESHOLD,
	CHECKPOINT_TURN_STEP,
	MIN_MICRO_SAVINGS_CHARS,
	MicroCompactor,
	RECENT_TURNS_KEPT,
	STALE_CHAR_THRESHOLD,
} from "../../src/compaction/micro.ts";

function buildTurns(count: number, toolPayloadSize: number, stringContent = false): AgentMessage[] {
	const messages: AgentMessage[] = [];
	for (let i = 0; i < count; i++) {
		messages.push({ role: "user", content: `turn ${i}`, timestamp: i } as unknown as AgentMessage);
		const text = "x".repeat(toolPayloadSize);
		messages.push({
			role: "toolResult",
			toolName: "read",
			content: stringContent
				? text
				: [
						{ type: "text", text },
						{ type: "image", data: "abc", mimeType: "image/png" },
					],
			timestamp: i,
		} as unknown as AgentMessage);
	}
	return messages;
}

describe("MicroCompactor", () => {
	it("keeps recent turns untouched and advances checkpoint in KV-cache-aligned steps", () => {
		const micro = new MicroCompactor();
		expect(micro.apply([])).toBeUndefined();

		// 10 turns -> eligibleEndTurn = 2 (< CHECKPOINT_TURN_STEP=4) with small payload -> no advance yet
		const small = buildTurns(10, STALE_CHAR_THRESHOLD + 50);
		expect(micro.apply(small)).toBeUndefined();
		expect(micro.boundary).toBe(0);

		// 12 turns -> eligibleEndTurn = 4 (>= CHECKPOINT_TURN_STEP) -> advances to 4
		const twelve = buildTurns(RECENT_TURNS_KEPT + CHECKPOINT_TURN_STEP, STALE_CHAR_THRESHOLD + 50);
		const compacted1 = micro.apply(twelve);
		expect(micro.boundary).toBe(4);
		expect(compacted1).toBeDefined();
		// Same turn count again: eligibleEndTurn === checkpointTurn
		expect(micro.apply(twelve)).toEqual(compacted1);

		// Turn 1..3 tool results compacted (preserves non-text image block); turn 4+ untouched
		const firstTool = compacted1?.[1] as { content: { type: string; text?: string }[] };
		const stubText = firstTool.content[0]?.text ?? "";
		expect(stubText).toContain("[compacted tool output: read (");
		expect((STALE_CHAR_THRESHOLD + 50 - stubText.length) / (STALE_CHAR_THRESHOLD + 50)).toBeGreaterThanOrEqual(0.7);
		expect(firstTool.content[1]?.type).toBe("image");
		const fifthTool = compacted1?.[9] as { content: { type: string; text?: string }[] };
		expect(fifthTool.content[0]?.text).not.toContain("[compacted tool output:");

		// 14 turns -> eligibleEndTurn = 6 (delta 2 < step 4, bytes < threshold) -> boundary stays 4 (KV prefix byte-identical!)
		const fourteen = buildTurns(RECENT_TURNS_KEPT + CHECKPOINT_TURN_STEP + 2, STALE_CHAR_THRESHOLD + 50);
		const compacted2 = micro.apply(fourteen);
		expect(micro.boundary).toBe(4);
		expect(compacted2?.slice(0, twelve.length)).toEqual(compacted1);

		// Reset clears checkpoint
		micro.reset();
		expect(micro.boundary).toBe(0);
	});

	it("advances early when eligible bulky bytes cross CHECKPOINT_BYTE_THRESHOLD and handles string content", () => {
		const micro = new MicroCompactor();
		const bulky = buildTurns(RECENT_TURNS_KEPT + 2, CHECKPOINT_BYTE_THRESHOLD + 100, true);
		const compacted = micro.apply(bulky);
		expect(micro.boundary).toBe(2);
		expect((compacted?.[1] as { content: string } | undefined)?.content).toContain("[compacted tool output: read");
	});

	it("skips advancing checkpoint when net savings are below MIN_MICRO_SAVINGS_CHARS and supports custom minSavingsChars", () => {
		const micro = new MicroCompactor();
		expect(MIN_MICRO_SAVINGS_CHARS).toBe(4_000);
		const tiny = buildTurns(RECENT_TURNS_KEPT + CHECKPOINT_TURN_STEP, 50);
		expect(micro.apply(tiny)).toBeUndefined();
		expect(micro.boundary).toBe(0);

		// A single 2500-char tool output saves ~2450 chars (< 4000) -> does not advance boundary
		const singleBulky: AgentMessage[] = [
			{ role: "user", content: "u0", timestamp: 0 } as unknown as AgentMessage,
			{ role: "toolResult", toolName: "read", content: "x".repeat(2_500), timestamp: 1 } as unknown as AgentMessage,
			...buildTurns(RECENT_TURNS_KEPT + CHECKPOINT_TURN_STEP, 10),
		];
		expect(micro.apply(singleBulky)).toBeUndefined();
		expect(micro.boundary).toBe(0);

		// With minSavingsChars: 0, checkpoint advances even with no bulky tool outputs and returns undefined
		const permissive = new MicroCompactor({ minSavingsChars: 0 });
		expect(permissive.apply(tiny)).toBeUndefined();
		expect(permissive.boundary).toBe(CHECKPOINT_TURN_STEP);
	});

	it("handles unnamed tools, non-array content, and non-string text blocks cleanly", () => {
		const micro = new MicroCompactor();
		const messages: AgentMessage[] = [
			{ role: "user", content: "u0", timestamp: 0 } as unknown as AgentMessage,
			{ role: "toolResult", content: 123, timestamp: 1 } as unknown as AgentMessage,
			{
				role: "toolResult",
				content: [
					{ type: "text", text: 42 },
					{ type: "text", text: "z".repeat(4_500) },
				],
				timestamp: 2,
			} as unknown as AgentMessage,
			...buildTurns(RECENT_TURNS_KEPT + CHECKPOINT_TURN_STEP, 10),
		];
		const out = micro.apply(messages);
		expect(out).toBeDefined();
		expect((out?.[2] as { content: { text: string }[] } | undefined)?.content[0]?.text).toContain(
			"[compacted tool output: tool (",
		);
	});

	it("advances turns on assistant messages in autonomous single-prompt tool loops", () => {
		const micro = new MicroCompactor();
		const loopCount = RECENT_TURNS_KEPT + CHECKPOINT_TURN_STEP;
		const messages: AgentMessage[] = [
			{ role: "user", content: "Run autonomous loop", timestamp: 0 } as unknown as AgentMessage,
		];
		for (let i = 0; i < loopCount; i++) {
			messages.push({
				role: "assistant",
				content: [{ type: "text", text: `step ${i}` }],
				timestamp: i * 2 + 1,
			} as unknown as AgentMessage);
			messages.push({
				role: "toolResult",
				toolName: "bash",
				content: [{ type: "text", text: "z".repeat(STALE_CHAR_THRESHOLD + 100) }],
				timestamp: i * 2 + 2,
			} as unknown as AgentMessage);
		}

		// 1 user + (RECENT_TURNS_KEPT + CHECKPOINT_TURN_STEP) assistant turns => eligibleEndTurn = CHECKPOINT_TURN_STEP + 1
		const compacted = micro.apply(messages);
		expect(compacted).toBeDefined();
		expect(micro.boundary).toBe(CHECKPOINT_TURN_STEP + 1);

		// Early assistant toolResult (turn 2 < boundary 5) is compacted
		const firstToolResult = compacted?.[2] as { content: { type: string; text?: string }[] };
		expect(firstToolResult.content[0]?.text).toContain("[compacted tool output: bash (");

		// Recent assistant toolResult (last turn) stays intact
		const lastToolResult = compacted?.[compacted.length - 1] as { content: { type: string; text?: string }[] };
		expect(lastToolResult.content[0]?.text).not.toContain("[compacted tool output:");
	});
});
