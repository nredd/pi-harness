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
	type UsageRecord,
} from "@earendil-works/pi-coding-agent";
import { type Clock, realClock, type TimerHandle } from "../clock.ts";
import { DEFAULT_COMPACTION_CONFIG } from "../config.ts";
import { emitRouterOutcome, queryRouterAdmit, type RouterEventBus } from "../router-admit.ts";
import { parseTierOrModelRef } from "../titles/logic.ts";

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

/** Options for {@link defaultCompactRunner}. */
export interface DefaultCompactRunnerOptions {
	/** Optional configured compaction model (`provider/id` or `@<tier>`). */
	compactionModel?: string;
	/** Optional event bus for emitting `router:outcome` on physical compaction calls. */
	events?: RouterEventBus;
}

/** Options for constructing {@link PrecompactManager}. */
export interface PrecompactManagerOptions {
	/** Optional configured compaction model (`provider/id` or `@<tier>`). */
	compactionModel?: string;
	/** Optional event bus for router admission preflight. */
	events?: RouterEventBus;
	/** Clock used for pre-TTL idle pre-compaction timers. Defaults to {@link realClock}. */
	clock?: Clock;
	/** Minimum net token savings required before running background or idle pre-compaction. */
	minNetSavingsTokens?: number;
	/** Callback invoked when a completed pre-compaction result with usage is discarded unconsumed. */
	onDiscardedUsage?: (record: UsageRecord) => void;
}

/** Options for {@link PrecompactManager.maybeStart}. */
export interface MaybeStartOptions {
	/** Context usage percent threshold override (used by idle pre-compaction). */
	thresholdPercent?: number;
}

/** Resolve the compaction target model from `compactionModel` (if available & authorized), falling back to `ctx.model`. */
export function resolveCompactionModel(ctx: ExtensionContext, compactionModel?: string): ExtensionContext["model"] {
	if (compactionModel) {
		const ref = parseTierOrModelRef(compactionModel);
		if (ref) {
			const found = ctx.modelRegistry.find(ref.provider, ref.id);
			if (found && (found.api === "pi-virtual" || ctx.modelRegistry.hasConfiguredAuth(found))) {
				return found;
			}
		}
	}
	return ctx.model;
}

/** Whether compacting `tokensBefore` down to `keepRecentTokens` yields enough net savings. */
export function hasSufficientNetSavings(
	tokensBefore: number,
	keepRecentTokens: number,
	minNetSavingsTokens: number,
): boolean {
	if (tokensBefore <= 0 || minNetSavingsTokens <= 0) return true;
	return tokensBefore - keepRecentTokens >= minNetSavingsTokens + Math.ceil(keepRecentTokens * 0.15);
}

/** Default compaction runner backed by Pi's `compact()` and `ctx.modelRegistry`. */
export async function defaultCompactRunner(
	preparation: LocalCompactionPreparation,
	ctx: ExtensionContext,
	signal: AbortSignal,
	customInstructions?: string,
	compactImpl: typeof compact = compact,
	options?: DefaultCompactRunnerOptions,
): Promise<CompactionResult | undefined> {
	const model = resolveCompactionModel(ctx, options?.compactionModel);
	if (!model) return undefined;
	const events = options?.events;
	const makeStreamFn = (): Parameters<typeof compact>[7] => (m, context, streamOpts) => {
		const stream = ctx.modelRegistry.streamSimple(m, context, streamOpts);
		if (events) {
			void stream.result().then(
				(msg) => emitRouterOutcome(events, msg),
				() => {},
			);
		}
		return stream;
	};
	if (model.api === "pi-virtual") {
		return compactImpl(
			preparation,
			model,
			undefined,
			undefined,
			customInstructions,
			signal,
			ctx.thinkingLevel,
			makeStreamFn(),
			undefined,
			undefined,
			undefined,
			ctx.sessionManager.getSessionId(),
		);
	}
	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	if (!auth.ok) return undefined;
	const headers = auth.headers
		? Object.fromEntries(
				Object.entries(auth.headers).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
			)
		: undefined;
	const streamFn = events && typeof ctx.modelRegistry.streamSimple === "function" ? makeStreamFn() : undefined;
	return compactImpl(
		preparation,
		model,
		auth.apiKey,
		headers,
		customInstructions,
		signal,
		ctx.thinkingLevel,
		streamFn,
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

interface CachedReadyResult {
	sessionId: string;
	firstKeptEntryId: string;
	result: CompactionResult;
	provider?: string;
	model?: string;
}

/** Per-session cache managing background pre-compaction keyed by `(sessionId, firstKeptEntryId)`. */
export class PrecompactManager {
	private ready: CachedReadyResult | undefined;
	private inFlightSessionId: string | undefined;
	private inFlightAbort: AbortController | undefined;
	private inFlightPromise: Promise<void> | undefined;
	private idleTimer: TimerHandle | undefined;
	private readonly clock: Clock;
	private readonly compactionModel: string | undefined;
	private readonly events: RouterEventBus | undefined;
	private readonly minNetSavingsTokens: number;
	private readonly onDiscardedUsage: ((record: UsageRecord) => void) | undefined;

	constructor(
		private readonly runCompact: CompactRunner = defaultCompactRunner,
		options: PrecompactManagerOptions = {},
	) {
		this.clock = options.clock ?? realClock;
		this.compactionModel = options.compactionModel;
		this.events = options.events;
		this.minNetSavingsTokens = options.minNetSavingsTokens ?? DEFAULT_COMPACTION_CONFIG.minNetSavingsTokens;
		this.onDiscardedUsage = options.onDiscardedUsage;
	}

	private discardReady(): void {
		const prev = this.ready;
		this.ready = undefined;
		if (!prev?.result.usage || !prev.provider || !prev.model || !this.onDiscardedUsage) return;
		this.onDiscardedUsage({
			kind: "precompact_discarded",
			provider: prev.provider,
			model: prev.model,
			usage: prev.result.usage,
			note: "evicted unconsumed pre-compaction",
		});
	}

	/** Trigger background pre-compaction if usage crossed threshold and this session has no fresh/in-flight pass. */
	maybeStart(
		ctx: ExtensionContext,
		settings: ResolvedCompactionSettings = DEFAULT_COMPACTION_SETTINGS,
		options?: MaybeStartOptions,
	): boolean {
		const usage = ctx.getContextUsage();
		const meetsThreshold =
			options?.thresholdPercent !== undefined
				? usage !== undefined && usage.percent !== null && usage.percent >= options.thresholdPercent
				: shouldPrecompact(usage, settings.reserveTokens);
		if (!meetsThreshold) return false;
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
		if (!hasSufficientNetSavings(preparation.tokensBefore, settings.keepRecentTokens, this.minNetSavingsTokens)) {
			return false;
		}
		this.inFlightAbort?.abort();
		const controller = new AbortController();
		this.inFlightSessionId = sessionId;
		this.inFlightAbort = controller;
		this.inFlightPromise = (async () => {
			const targetModel = resolveCompactionModel(ctx, this.compactionModel);
			if (this.events && targetModel) {
				const admit = await queryRouterAdmit(this.events, `${targetModel.provider}/${targetModel.id}`);
				if (!admit.ok || controller.signal.aborted || this.inFlightAbort !== controller) return;
			}
			const result = await this.runCompact(preparation, ctx, controller.signal);
			if (controller.signal.aborted || this.inFlightAbort !== controller) return;
			if (result) {
				this.discardReady();
				this.ready = {
					sessionId,
					firstKeptEntryId: preparation.firstKeptEntryId,
					result,
					provider: targetModel?.provider,
					model: targetModel?.id,
				};
			}
		})()
			.catch(() => {
				// Background pre-compaction is best-effort; stock compaction remains the fallback.
			})
			.finally(() => {
				if (this.inFlightAbort === controller) {
					this.inFlightSessionId = undefined;
					this.inFlightAbort = undefined;
					this.inFlightPromise = undefined;
				}
			});
		return true;
	}

	/** Schedule a pre-TTL idle pre-compaction pass if idle delay is enabled and context usage meets threshold. */
	scheduleIdle(
		ctx: ExtensionContext,
		settings: ResolvedCompactionSettings,
		idlePrecompactMs: number,
		idleThresholdPercent: number,
	): boolean {
		this.cancelIdle();
		if (idlePrecompactMs <= 0) return false;
		const usage = ctx.getContextUsage();
		if (!usage || usage.percent === null || usage.percent < idleThresholdPercent) return false;
		this.idleTimer = this.clock.setTimeout(() => {
			this.idleTimer = undefined;
			this.maybeStart(ctx, settings, { thresholdPercent: idleThresholdPercent });
		}, idlePrecompactMs);
		return true;
	}

	/** Cancel any armed pre-TTL idle pre-compaction timer. */
	cancelIdle(): void {
		this.idleTimer?.cancel();
		this.idleTimer = undefined;
	}

	/** Wait for any active background pre-compaction to settle (for deterministic tests). */
	async waitForIdle(): Promise<void> {
		await this.inFlightPromise;
	}

	/**
	 * Consume and return a fresh pre-compacted result for `(sessionId, firstKeptEntryId)`,
	 * or an anchored cached result whose `firstKeptEntryId` remains within `1.5 * keepRecentTokens`
	 * of the branch tip. Stale cached results for the same session are evicted and reported as discarded.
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
		this.discardReady();
		return undefined;
	}

	/** Abort any in-flight pre-compaction, cancel idle timers, and discard cached results. */
	reset(): void {
		this.cancelIdle();
		this.inFlightAbort?.abort();
		this.inFlightAbort = undefined;
		this.inFlightSessionId = undefined;
		this.inFlightPromise = undefined;
		this.discardReady();
	}
}
