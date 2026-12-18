/**
 * KV-cache-aligned stale tool-output micro-compaction.
 *
 * Advances a stepped checkpoint turn boundary only every `CHECKPOINT_TURN_STEP` turns or once
 * eligible bulky tool outputs cross `CHECKPOINT_BYTE_THRESHOLD` bytes. Between checkpoint advances,
 * the boundary is frozen so the compacted prefix remains byte-identical across turns.
 */

import type { estimateTokens } from "@earendil-works/pi-coding-agent";

type AgentMessage = Parameters<typeof estimateTokens>[0];

/** Number of most recent turns whose tool results are never compacted. */
export const RECENT_TURNS_KEPT = 8;

/** Minimum total character length for a stale tool result to be replaced with a stub. */
export const STALE_CHAR_THRESHOLD = 2_000;

/** Minimum turn delta before advancing the stepped compaction checkpoint. */
export const CHECKPOINT_TURN_STEP = 4;

/** Byte threshold of eligible bulky tool results that triggers an earlier checkpoint advance. */
export const CHECKPOINT_BYTE_THRESHOLD = 32_768;

/** Minimum total net character savings required before committing a micro-compaction checkpoint advance. */
export const MIN_MICRO_SAVINGS_CHARS = 4_000;

/** Construction options for {@link MicroCompactor}. */
export interface MicroCompactorOptions {
	/** Minimum net character savings across newly aged candidates before advancing the checkpoint. */
	minSavingsChars?: number;
}

interface ToolResultLike {
	role?: string;
	toolName?: string;
	content?: unknown;
}

function textStats(content: unknown): { chars: number; lines: number; hasText: boolean } {
	if (typeof content === "string") {
		return { chars: content.length, lines: content.split("\n").length, hasText: true };
	}
	if (!Array.isArray(content)) return { chars: 0, lines: 0, hasText: false };
	let chars = 0;
	let lines = 0;
	let hasText = false;
	for (const block of content) {
		if (typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text") {
			const text = (block as { text?: unknown }).text;
			if (typeof text === "string") {
				hasText = true;
				chars += text.length;
				lines += text.split("\n").length;
			}
		}
	}
	return { chars, lines, hasText };
}

interface CompactedToolResult {
	message: AgentMessage;
	originalChars: number;
	savings: number;
}

function compactToolResultMessage(message: AgentMessage): CompactedToolResult | undefined {
	const msg = message as ToolResultLike;
	if (msg.role !== "toolResult") return undefined;
	const stats = textStats(msg.content);
	if (!stats.hasText || stats.chars <= STALE_CHAR_THRESHOLD) return undefined;
	const toolName = typeof msg.toolName === "string" && msg.toolName ? msg.toolName : "tool";
	const stub = `[compacted tool output: ${toolName} (${stats.chars} chars, ${stats.lines} lines)]`;
	const savings = stats.chars - stub.length;
	if (typeof msg.content === "string") {
		return { message: { ...message, content: stub } as AgentMessage, originalChars: stats.chars, savings };
	}
	const blocks = msg.content as readonly unknown[];
	const nonText = blocks.filter(
		(block) => !(typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text"),
	);
	return {
		message: {
			...message,
			content: [{ type: "text", text: stub }, ...nonText],
		} as AgentMessage,
		originalChars: stats.chars,
		savings,
	};
}

/** Per-session stepped checkpoint tracker for stale tool-output micro-compaction. */
export class MicroCompactor {
	private checkpointTurn = 0;
	private lastAdvanceTurn = 0;
	private readonly minSavingsChars: number;

	constructor(options: MicroCompactorOptions = {}) {
		this.minSavingsChars = options.minSavingsChars ?? MIN_MICRO_SAVINGS_CHARS;
	}

	/** Current frozen checkpoint turn boundary. */
	get boundary(): number {
		return this.checkpointTurn;
	}

	/** Reset the checkpoint (called on `session_start`, `session_compact`, `session_tree`). */
	reset(): void {
		this.checkpointTurn = 0;
		this.lastAdvanceTurn = 0;
	}

	/**
	 * Apply deterministic micro-compaction to `messages`.
	 * Returns a new message array when at least one message was compacted, or `undefined` if unchanged.
	 */
	apply(messages: readonly AgentMessage[]): AgentMessage[] | undefined {
		if (messages.length === 0) return undefined;
		const turns: number[] = [];
		let currentTurn = 0;
		for (const msg of messages) {
			const role = (msg as { role?: string }).role;
			if (role === "user" || role === "assistant") currentTurn += 1;
			turns.push(currentTurn);
		}
		const eligibleEndTurn = Math.max(0, currentTurn - RECENT_TURNS_KEPT);
		if (eligibleEndTurn > this.checkpointTurn) {
			let eligibleBytes = 0;
			let netSavings = 0;
			for (let i = 0; i < messages.length; i++) {
				const turn = turns[i] as number;
				if (turn < this.checkpointTurn || turn >= eligibleEndTurn) continue;
				const compacted = compactToolResultMessage(messages[i] as AgentMessage);
				if (!compacted) continue;
				eligibleBytes += compacted.originalChars;
				netSavings += compacted.savings;
			}
			if (
				netSavings >= this.minSavingsChars &&
				(eligibleEndTurn - this.lastAdvanceTurn >= CHECKPOINT_TURN_STEP || eligibleBytes >= CHECKPOINT_BYTE_THRESHOLD)
			) {
				this.checkpointTurn = eligibleEndTurn;
				this.lastAdvanceTurn = eligibleEndTurn;
			}
		}

		if (this.checkpointTurn === 0) return undefined;

		let changed = false;
		const next: AgentMessage[] = new Array(messages.length);
		for (let i = 0; i < messages.length; i++) {
			const msg = messages[i] as AgentMessage;
			if ((turns[i] as number) < this.checkpointTurn) {
				const compacted = compactToolResultMessage(msg);
				if (compacted) {
					next[i] = compacted.message;
					changed = true;
					continue;
				}
			}
			next[i] = msg;
		}
		return changed ? next : undefined;
	}
}
