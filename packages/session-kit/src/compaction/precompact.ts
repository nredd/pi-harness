/**
 * Zero-stall background pre-compaction cache.
 *
 * When context usage crosses 75% of `contextWindow - reserveTokens` on `turn_end`, starts an
 * asynchronous compaction keyed by `(sessionId, firstKeptEntryId)`. When `session_before_compact`
 * fires, returns the ready result immediately if its key matches, or falls back cleanly.
 */

import {
	buildSessionProjection,
	type CompactionResult,
	type ContextUsage,
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	type ExtensionContext,
	estimateTokens,
	type FileOperations,
	findCutPoint,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";

type AgentMessage = Parameters<typeof estimateTokens>[0];

/** Context utilization threshold (fraction of `contextWindow - reserveTokens`) to start pre-compaction. */
export const PRECOMPACT_RATIO = 0.75;

/** Fully resolved compaction settings required by Pi's `compact()`. */
export interface ResolvedCompactionSettings {
	enabled: boolean;
	reserveTokens: number;
	keepRecentTokens: number;
}

/** Structural preparation compatible with Pi's `compact()`. */
export interface LocalCompactionPreparation {
	firstKeptEntryId: string;
	messagesToSummarize: AgentMessage[];
	turnPrefixMessages: AgentMessage[];
	isSplitTurn: boolean;
	tokensBefore: number;
	previousSummary?: string;
	fileOps: FileOperations;
	settings: ResolvedCompactionSettings;
}

/** Injectable compaction runner matching Pi's `compact()`. */
export type CompactRunner = (
	preparation: LocalCompactionPreparation,
	ctx: ExtensionContext,
	signal: AbortSignal,
	customInstructions?: string,
) => Promise<CompactionResult | undefined>;

/** Whether current context usage has crossed the background pre-compaction threshold. */
export function shouldPrecompact(
	usage: ContextUsage | undefined,
	reserveTokens = DEFAULT_COMPACTION_SETTINGS.reserveTokens,
): boolean {
	if (!usage || usage.tokens === null || usage.contextWindow <= reserveTokens) return false;
	const budget = usage.contextWindow - reserveTokens;
	return usage.tokens >= Math.floor(budget * PRECOMPACT_RATIO);
}

/** Extract read, written, and edited file paths from assistant tool calls in `messages`. */
export function extractFileOpsFromMessages(messages: readonly AgentMessage[], fileOps: FileOperations): void {
	for (const msg of messages) {
		const m = msg as { role?: string; content?: unknown };
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const block of m.content) {
			const b = block as { type?: unknown; name?: unknown; arguments?: unknown };
			if (b.type !== "toolCall" || typeof b.name !== "string") continue;
			const args = b.arguments as { path?: unknown } | undefined;
			if (typeof args?.path !== "string" || !args.path) continue;
			if (b.name === "read") fileOps.read.add(args.path);
			else if (b.name === "write") fileOps.written.add(args.path);
			else if (b.name === "edit") fileOps.edited.add(args.path);
		}
	}
}

/**
 * Compute a `CompactionPreparation` from branch entries using Pi's exported projection and cut-point
 * primitives, yielding the same `firstKeptEntryId` as stock Pi compaction.
 */
export function prepareLocalCompaction(
	pathEntries: readonly SessionEntry[],
	settings: ResolvedCompactionSettings = DEFAULT_COMPACTION_SETTINGS,
): LocalCompactionPreparation | undefined {
	if (pathEntries.length === 0 || pathEntries[pathEntries.length - 1]?.type === "compaction") {
		return undefined;
	}
	const projection = buildSessionProjection([...pathEntries]);
	const projectedEntries = projection.entries;
	const sourceEntries = projectedEntries.map((entry) => entry.sourceEntry);
	const prevCompactionIndex = projectedEntries.findIndex(
		(entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
	);
	let previousSummary: string | undefined;
	let boundaryStart = 0;
	if (prevCompactionIndex >= 0) {
		const prev = projectedEntries[prevCompactionIndex] as (typeof projectedEntries)[number];
		previousSummary = (prev.sourceEntry as { summary: string }).summary;
		boundaryStart = prevCompactionIndex + 1;
	}
	const boundaryEnd = projectedEntries.length;
	const cutPoint = findCutPoint(sourceEntries, boundaryStart, boundaryEnd, settings.keepRecentTokens);
	const historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptEntryIndex;
	const messagesToSummarize = projectedEntries.slice(boundaryStart, historyEnd).flatMap((entry) => entry.messages);
	const turnPrefixMessages = cutPoint.isSplitTurn
		? projectedEntries.slice(cutPoint.turnStartIndex, cutPoint.firstKeptEntryIndex).flatMap((entry) => entry.messages)
		: [];
	if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) return undefined;
	const firstKeptEntry = projectedEntries[cutPoint.firstKeptEntryIndex] as (typeof projectedEntries)[number];

	const tokensBefore = projectedEntries
		.slice(boundaryStart)
		.flatMap((entry) => entry.messages)
		.reduce((sum, msg) => sum + estimateTokens(msg), 0);

	const fileOps: FileOperations = { read: new Set(), written: new Set(), edited: new Set() };
	extractFileOpsFromMessages(messagesToSummarize, fileOps);
	extractFileOpsFromMessages(turnPrefixMessages, fileOps);

	return {
		firstKeptEntryId: firstKeptEntry.sourceEntry.id,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn: cutPoint.isSplitTurn,
		tokensBefore,
		previousSummary,
		fileOps,
		settings,
	};
}

/** Default compaction runner backed by Pi's `compact()` and `ctx.modelRegistry`. */
export async function defaultCompactRunner(
	preparation: LocalCompactionPreparation,
	ctx: ExtensionContext,
	signal: AbortSignal,
	customInstructions?: string,
	compactImpl: typeof compact = compact,
): Promise<CompactionResult | undefined> {
	const model = ctx.model;
	if (!model) return undefined;
	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	if (!auth.ok) return undefined;
	const headers = auth.headers
		? Object.fromEntries(
				Object.entries(auth.headers).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
			)
		: undefined;
	return compactImpl(
		preparation,
		model,
		auth.apiKey,
		headers,
		customInstructions,
		signal,
		ctx.thinkingLevel,
		undefined,
		undefined,
		undefined,
		undefined,
		ctx.sessionManager.getSessionId(),
	);
}

function isAnchorWithinWindow(
	pathEntries: readonly SessionEntry[],
	firstKeptEntryId: string,
	keepRecentTokens: number,
): boolean {
	const projectedEntries = buildSessionProjection([...pathEntries]).entries;
	const prevCompactionIndex = projectedEntries.findIndex(
		(entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
	);
	const anchorIdx = projectedEntries.findIndex((entry) => entry.sourceEntry.id === firstKeptEntryId);
	if (anchorIdx <= prevCompactionIndex) return false;
	const tokensFromAnchor = projectedEntries
		.slice(anchorIdx)
		.flatMap((entry) => entry.messages)
		.reduce((sum, msg) => sum + estimateTokens(msg), 0);
	return tokensFromAnchor <= Math.floor(keepRecentTokens * 1.5);
}

/** Per-session cache managing background pre-compaction keyed by `(sessionId, firstKeptEntryId)`. */
export class PrecompactManager {
	private ready: { sessionId: string; firstKeptEntryId: string; result: CompactionResult } | undefined;
	private inFlightKey: string | undefined;
	private inFlightSessionId: string | undefined;
	private inFlightAbort: AbortController | undefined;
	private inFlightPromise: Promise<void> | undefined;

	constructor(private readonly runCompact: CompactRunner = defaultCompactRunner) {}

	/** Trigger background pre-compaction if usage crossed threshold and this session has no fresh/in-flight pass. */
	maybeStart(ctx: ExtensionContext, settings: ResolvedCompactionSettings = DEFAULT_COMPACTION_SETTINGS): boolean {
		if (!shouldPrecompact(ctx.getContextUsage(), settings.reserveTokens)) return false;
		const sessionId = ctx.sessionManager.getSessionId();
		if (this.inFlightPromise && this.inFlightSessionId === sessionId) return false;
		const branch = ctx.sessionManager.getBranch();
		if (
			this.ready &&
			this.ready.sessionId === sessionId &&
			isAnchorWithinWindow(branch, this.ready.firstKeptEntryId, settings.keepRecentTokens)
		) {
			return false;
		}
		const preparation = prepareLocalCompaction(branch, settings);
		if (!preparation) return false;
		const key = `${sessionId}:${preparation.firstKeptEntryId}`;

		this.inFlightAbort?.abort();
		const controller = new AbortController();
		this.inFlightKey = key;
		this.inFlightSessionId = sessionId;
		this.inFlightAbort = controller;
		this.inFlightPromise = this.runCompact(preparation, ctx, controller.signal)
			.then((result) => {
				if (controller.signal.aborted || this.inFlightKey !== key) return;
				if (result) {
					this.ready = { sessionId, firstKeptEntryId: preparation.firstKeptEntryId, result };
				}
			})
			.catch(() => {
				// Background pre-compaction is best-effort; stock compaction remains the fallback.
			})
			.finally(() => {
				if (this.inFlightKey === key) {
					this.inFlightKey = undefined;
					this.inFlightSessionId = undefined;
					this.inFlightAbort = undefined;
					this.inFlightPromise = undefined;
				}
			});
		return true;
	}

	/** Wait for any active background pre-compaction to settle (for deterministic tests). */
	async waitForIdle(): Promise<void> {
		await this.inFlightPromise;
	}

	/**
	 * Consume and return a fresh pre-compacted result for `(sessionId, firstKeptEntryId)`,
	 * or an anchored cached result whose `firstKeptEntryId` remains within `1.5 * keepRecentTokens`
	 * of the branch tip.
	 */
	takeReady(
		sessionId: string,
		firstKeptEntryId: string,
		pathEntries?: readonly SessionEntry[],
		keepRecentTokens = DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
	): CompactionResult | undefined {
		const ready = this.ready;
		if (!ready || ready.sessionId !== sessionId) return undefined;
		if (ready.firstKeptEntryId === firstKeptEntryId) {
			this.ready = undefined;
			return ready.result;
		}
		if (pathEntries && isAnchorWithinWindow(pathEntries, ready.firstKeptEntryId, keepRecentTokens)) {
			this.ready = undefined;
			return { ...ready.result, firstKeptEntryId: ready.firstKeptEntryId };
		}
		return undefined;
	}

	/** Abort any in-flight pre-compaction and clear cached results. */
	reset(): void {
		this.inFlightAbort?.abort();
		this.inFlightAbort = undefined;
		this.inFlightKey = undefined;
		this.inFlightSessionId = undefined;
		this.inFlightPromise = undefined;
		this.ready = undefined;
	}
}
