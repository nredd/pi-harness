/**
 * The background summary of a session: at most one, written while the task goes on.
 *
 * It stays usable while the entry it keeps from (its anchor) is on the branch and no newer compaction
 * came, however far the session has moved on: everything from the anchor on stays word for word.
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
	getLatestCompactionEntry,
	type SessionEntry,
	type UsageRecord,
} from "@earendil-works/pi-coding-agent";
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
	// The system prompt is not conversation: the compaction carries it over, and Pi's preparation leaves it out too.
	const conversation = (from: number, to: number) =>
		projectedEntries
			.slice(from, to)
			.flatMap((entry) => entry.messages)
			.filter((message) => (message as { role: string }).role !== "system");
	const messagesToSummarize = conversation(boundaryStart, historyEnd);
	const turnPrefixMessages = cutPoint.isSplitTurn
		? conversation(cutPoint.turnStartIndex, cutPoint.firstKeptEntryIndex)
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
	/** How often to ask again after a dropped stream or an overloaded provider. Omitted, never. */
	retry?: Parameters<typeof compact>[9];
}

/** Options for constructing {@link PrecompactManager}. */
export interface PrecompactManagerOptions {
	/** Optional configured compaction model (`provider/id` or `@<tier>`). */
	compactionModel?: string;
	/** Optional event bus for router admission preflight. */
	events?: RouterEventBus;
	/** How many tokens a compaction has to remove before a background summary is paid for. */
	minNetSavingsTokens?: number;
	/** Callback invoked when a completed pre-compaction result with usage is discarded unconsumed. */
	onDiscardedUsage?: (record: UsageRecord) => void;
	/** Called for the first of a row of failed background summaries. */
	onFirstFailure?: (ctx: ExtensionContext, reason: string) => void;
}

/** When a background summary is due, and what it is for. */
export interface StartOptions {
	/** Context tokens that make it due. Default: 75% of Pi's own budget. */
	thresholdTokens?: number;
	/** The limit of the model that answered, kept with the summary. */
	limit?: number;
}

/** A finished background summary and the files it covers. */
export interface ReadySummary {
	result: CompactionResult;
	fileOps: FileOperations;
	/** The model limit it was written for, where there was one. */
	limit?: number;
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
			options?.retry,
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
		options?.retry,
		undefined,
		ctx.sessionManager.getSessionId(),
	);
}

interface CachedSummary extends ReadySummary {
	sessionId: string;
	firstKeptEntryId: string;
	/** The newest compaction the summary was written on top of. */
	baseCompactionId: string | undefined;
	provider?: string;
	model?: string;
}

/** Per-session cache of one background summary. */
export class PrecompactManager {
	private ready: CachedSummary | undefined;
	private inFlightSessionId: string | undefined;
	private inFlightAbort: AbortController | undefined;
	private inFlightPromise: Promise<void> | undefined;
	/** Context size when the last summary failed, and how many failed in a row. */
	private failedAt: number | undefined;
	private failures = 0;
	private readonly onFirstFailure: PrecompactManagerOptions["onFirstFailure"];
	private readonly compactionModel: string | undefined;
	private readonly events: RouterEventBus | undefined;
	private readonly minNetSavingsTokens: number;
	private readonly onDiscardedUsage: ((record: UsageRecord) => void) | undefined;

	constructor(
		private readonly runCompact: CompactRunner = defaultCompactRunner,
		options: PrecompactManagerOptions = {},
	) {
		this.compactionModel = options.compactionModel;
		this.events = options.events;
		this.minNetSavingsTokens = options.minNetSavingsTokens ?? DEFAULT_COMPACTION_CONFIG.minNetSavingsTokens;
		this.onDiscardedUsage = options.onDiscardedUsage;
		this.onFirstFailure = options.onFirstFailure;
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

	/**
	 * Start a summary in the background, unless this session has one ready or in flight.
	 *
	 * After a failed one the context has to grow by `keepRecentTokens` first, twice as far after each further
	 * failure, so a summarizer that keeps failing isn't paid again and again.
	 */
	maybeStart(
		ctx: ExtensionContext,
		settings: ResolvedCompactionSettings = DEFAULT_COMPACTION_SETTINGS,
		{ thresholdTokens, limit }: StartOptions = {},
	): boolean {
		const usage = ctx.getContextUsage();
		if (!usage || usage.tokens === null) return false;
		const due =
			thresholdTokens === undefined ? shouldPrecompact(usage, settings.reserveTokens) : usage.tokens >= thresholdTokens;
		if (!due) return false;
		const wait = settings.keepRecentTokens * 2 ** (this.failures - 1);
		if (this.failedAt !== undefined && usage.tokens < this.failedAt + wait) return false;
		const sessionId = ctx.sessionManager.getSessionId();
		if (this.inFlightPromise && this.inFlightSessionId === sessionId) return false;
		const branch = ctx.sessionManager.getBranch();
		if (this.current(sessionId, branch)) return false;
		const preparation = prepareLocalCompaction(branch, settings);
		if (!preparation) return false;
		// Only what goes away counts. What is kept can be large by itself, and summarizing again won't shrink it.
		const removed = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages].reduce(
			(sum, message) => sum + estimateTokens(message),
			0,
		);
		if (removed < this.minNetSavingsTokens) return false;
		this.inFlightAbort?.abort();
		const controller = new AbortController();
		const tokens = usage.tokens;
		const fail = (error?: unknown) => {
			if (this.inFlightAbort !== controller) return;
			this.failedAt = tokens;
			this.failures++;
			if (this.failures > 1) return;
			const reason = error === undefined ? "it returned no summary" : String(error);
			this.onFirstFailure?.(ctx, reason);
		};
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
			if (!result) {
				fail();
				return;
			}
			this.forgetFailures();
			this.discardReady();
			this.ready = {
				sessionId,
				firstKeptEntryId: preparation.firstKeptEntryId,
				baseCompactionId: getLatestCompactionEntry([...branch])?.id,
				fileOps: preparation.fileOps,
				result,
				limit,
				provider: targetModel?.provider,
				model: targetModel?.id,
			};
		})()
			// Best-effort: Pi's own trigger still compacts.
			.catch(fail)
			.finally(() => {
				if (this.inFlightAbort === controller) {
					this.inFlightSessionId = undefined;
					this.inFlightAbort = undefined;
					this.inFlightPromise = undefined;
				}
			});
		return true;
	}

	/** Wait for any active background summary to settle (for deterministic tests). */
	async waitForIdle(): Promise<void> {
		await this.inFlightPromise;
	}

	/** Wait for the summary being written for `sessionId`, until `signal` aborts. */
	async wait(sessionId: string, signal: AbortSignal): Promise<void> {
		if (!this.inFlightPromise || this.inFlightSessionId !== sessionId || signal.aborted) return;
		let stop!: () => void;
		const aborted = new Promise<void>((resolve) => {
			stop = resolve;
			signal.addEventListener("abort", stop);
		});
		await Promise.race([this.inFlightPromise, aborted]);
		signal.removeEventListener("abort", stop);
	}

	/**
	 * The summary that can go into `branch` now. One whose entry is already there is dropped, and so is
	 * one the branch has left behind, which is reported as discarded.
	 */
	current(sessionId: string, branch: readonly SessionEntry[]): ReadySummary | undefined {
		const ready = this.ready;
		if (!ready || ready.sessionId !== sessionId) return undefined;
		const latest = getLatestCompactionEntry([...branch]);
		if (latest?.id === ready.baseCompactionId && branch.some((entry) => entry.id === ready.firstKeptEntryId)) {
			return {
				result: { ...ready.result, firstKeptEntryId: ready.firstKeptEntryId },
				fileOps: ready.fileOps,
				limit: ready.limit,
			};
		}
		if (latest?.firstKeptEntryId === ready.firstKeptEntryId) this.ready = undefined;
		else this.discardReady();
		return undefined;
	}

	/** {@link current}, and the summary is the caller's from here on. */
	take(sessionId: string, branch: readonly SessionEntry[]): ReadySummary | undefined {
		const summary = this.current(sessionId, branch);
		if (summary) this.ready = undefined;
		return summary;
	}

	/** Start counting failed summaries from none, as a new session does. */
	forgetFailures(): void {
		this.failedAt = undefined;
		this.failures = 0;
	}

	/** Abort any summary being written and discard the finished one. */
	reset(): void {
		this.inFlightAbort?.abort();
		this.inFlightAbort = undefined;
		this.inFlightSessionId = undefined;
		this.inFlightPromise = undefined;
		// The context is about to shrink or change. Only a summary that worked, or a new session, clears the count.
		this.failedAt = undefined;
		this.discardReady();
	}
}
