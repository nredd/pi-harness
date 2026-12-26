/**
 * Long-Running Compaction Engine:
 * - A limit for every model (`limit.ts`): once the context holds that much, a summary is written while the
 *   task goes on and put in at a later turn boundary (`turn_end`)
 * - Pi's own trigger stays as the safety net and takes that summary (`session_before_compact`)
 * - Deterministic Orchestration Spine prepended to `CompactionResult.summary` and stored in `details`
 *
 * No `context` hook: this feature only rewrites history by compaction. While the provider still has
 * the history cached, a change to an earlier message re-sends everything after it, which costs more
 * than a shorter history saves.
 */

import {
	type CompactionResult,
	DEFAULT_COMPACTION_SETTINGS,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { type CompactionConfig, DEFAULT_COMPACTION_CONFIG } from "../config.ts";
import { reportDiagnostic } from "../report.ts";
import { compactionLimit } from "./limit.ts";
import {
	type CompactRunner,
	defaultCompactRunner,
	PrecompactManager,
	type ResolvedCompactionSettings,
} from "./precompact.ts";
import { collectOrchestrationSpine, enrichCompactionResult, withoutRenderedState } from "./spine.ts";

/** Injectable options for the compaction extension module. */
export interface CompactionModuleOptions {
	/** What holds where Pi's settings files say nothing. */
	settings?: ResolvedCompactionSettings;
	compaction?: CompactionConfig;
	runCompact?: CompactRunner;
}

/**
 * Pi's compaction settings as they are now, resolved for the selected model as Pi does.
 *
 * `settings` keeps the built-in reserve, which the start ahead of Pi's trigger goes by. With the configured one,
 * a summary written early against a much lower trigger removes so little that Pi compacts twice.
 * `piReserveTokens` is the configured one, which says where Pi's trigger is.
 */
function liveSettings(pi: ExtensionAPI, ctx: ExtensionContext, defaults: ResolvedCompactionSettings) {
	const saved = pi.getSettings().compaction;
	const own = ctx.model && saved?.modelOverrides?.[`${ctx.model.provider}/${ctx.model.id}`];
	const settings: ResolvedCompactionSettings = {
		enabled: saved?.enabled ?? defaults.enabled,
		reserveTokens: defaults.reserveTokens,
		keepRecentTokens: own?.keepRecentTokens ?? saved?.keepRecentTokens ?? defaults.keepRecentTokens,
	};
	return { settings, piReserveTokens: own?.reserveTokens ?? saved?.reserveTokens ?? defaults.reserveTokens };
}

/**
 * The size at which this session compacts by itself once `model` has answered, and whose size that is: the model's
 * limit, unless `modelLimits` is off or Pi's trigger comes before it.
 *
 * @returns `undefined` while compaction is off and for a model without a known window.
 */
export function compactionPoint(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	model: ExtensionContext["model"],
	modelLimits: boolean,
): { tokens: number; by: "session-kit" | "pi" } | undefined {
	const { settings, piReserveTokens } = liveSettings(pi, ctx, DEFAULT_COMPACTION_SETTINGS);
	const limit = compactionLimit(model);
	if (!settings.enabled || !model || limit === undefined) return undefined;
	const trigger = Math.max(0, model.contextWindow - piReserveTokens);
	return modelLimits && limit < trigger ? { tokens: limit, by: "session-kit" } : { tokens: trigger, by: "pi" };
}

/** Register the per-model limit, the background summary and Orchestration Spine enrichment. */
export function register(pi: ExtensionAPI, options: CompactionModuleOptions = {}): void {
	const defaults = options.settings ?? DEFAULT_COMPACTION_SETTINGS;
	const compactionConfig = options.compaction ?? DEFAULT_COMPACTION_CONFIG;
	const run: CompactRunner =
		options.runCompact ??
		((preparation, ctx, signal, customInstructions) =>
			defaultCompactRunner(preparation, ctx, signal, customInstructions, undefined, {
				compactionModel: compactionConfig.model,
				events: pi.events,
				// Pi's defaults, which it doesn't export, under what its settings files say.
				retry: { enabled: true, maxRetries: 3, baseDelayMs: 2_000, ...pi.getSettings().retry },
			}));
	// A summarizer is asked to preserve the previous summary, so it must not see a line that may no longer hold.
	const runCompact: CompactRunner = ({ previousSummary, ...preparation }, ctx, signal, customInstructions) =>
		run(
			{ ...preparation, previousSummary: previousSummary && withoutRenderedState(previousSummary) },
			ctx,
			signal,
			customInstructions,
		);
	const precompact = new PrecompactManager(runCompact, {
		compactionModel: compactionConfig.model,
		events: pi.events,
		minNetSavingsTokens: compactionConfig.minNetSavingsTokens,
		onDiscardedUsage: (record) => pi.appendUsage(record),
		onFirstFailure: (ctx, reason) =>
			void reportDiagnostic(
				pi,
				ctx,
				"Compaction",
				`background summary failed: ${reason}. Retries wait longer each time, and Pi's trigger stays.`,
				"warning",
			),
	});

	// Stores what Pi writes: the spine above the summary and the line for the session file below it.
	const finished = (
		ctx: ExtensionContext,
		result: CompactionResult,
		fileOps: Parameters<typeof collectOrchestrationSpine>[2],
	) => enrichCompactionResult(result, collectOrchestrationSpine(pi, ctx, fileOps), ctx.sessionManager.getSessionFile());

	// Drops a summary that is on the branch by now. Another extension can drop the entry `turn_end`
	// returned, so only the branch says whether it went in.
	const settle = (ctx: ExtensionContext) =>
		void precompact.current(ctx.sessionManager.getSessionId(), ctx.sessionManager.getBranch());

	pi.on("session_start", () => {
		precompact.reset();
		precompact.forgetFailures();
	});
	pi.on("session_compact", () => precompact.reset());
	pi.on("session_tree", () => precompact.reset());
	pi.on("session_shutdown", () => precompact.reset());
	pi.on("turn_start", (_event, ctx) => settle(ctx));
	pi.on("agent_settled", (_event, ctx) => settle(ctx));

	pi.on("turn_end", (event, ctx) => {
		const { settings, piReserveTokens } = liveSettings(pi, ctx, defaults);
		// `compaction.enabled: false` switches this off as it does Pi's own trigger.
		if (!settings.enabled) return undefined;
		const { message } = event;
		const usage = ctx.getContextUsage();
		// The model that answered: under a virtual selection, the one the request was routed to.
		const limit =
			compactionConfig.modelLimits && message.role === "assistant"
				? compactionLimit(ctx.modelRegistry.find(message.provider, message.model))
				: undefined;
		if (limit === undefined || !usage || usage.tokens === null) {
			precompact.maybeStart(ctx, settings);
			return undefined;
		}
		// Pi's overflow and truncation recovery runs right after this, and it ignores a reply that is older
		// than the newest compaction. A swap here would cost the user the automatic retry.
		if (event.outcome !== "completed" || (message.role === "assistant" && message.stopReason === "length")) {
			return undefined;
		}
		const branch = ctx.sessionManager.getBranch();
		const ready = precompact.current(ctx.sessionManager.getSessionId(), branch);
		// One written for a lower limit goes in there: held for a higher one it would keep too much for the lower.
		const due = ready && usage.tokens >= Math.min(limit, ready.limit ?? limit);
		if (!ready || !due || event.entries.some((entry) => entry.type === "compaction")) {
			// Where Pi's trigger comes before the limit, it starts at 75% of the built-in budget instead. A large
			// configured reserve puts Pi's trigger before that too, and Pi's trigger then writes the summary.
			const thresholdTokens = limit < usage.contextWindow - piReserveTokens ? limit : undefined;
			precompact.maybeStart(ctx, settings, { thresholdTokens, limit });
			return undefined;
		}
		const { summary, firstKeptEntryId, details, usage: spent } = finished(ctx, ready.result, ready.fileOps);
		return {
			entries: [...event.entries, { type: "compaction" as const, summary, firstKeptEntryId, details, usage: spent }],
		};
	});

	pi.on("session_before_compact", async (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		settle(ctx);
		if (!event.customInstructions) {
			// A summary being written now is the one to use, not a second one.
			await precompact.wait(sessionId, event.signal);
			if (event.signal.aborted) return undefined;
			const ready = precompact.take(sessionId, ctx.sessionManager.getBranch());
			if (ready) {
				return {
					compaction: finished(
						ctx,
						{ ...ready.result, tokensBefore: event.preparation.tokensBefore },
						event.preparation.fileOps,
					),
				};
			}
		}
		try {
			const result = await runCompact(event.preparation, ctx, event.signal, event.customInstructions);
			if (!result) return undefined;
			precompact.forgetFailures();
			return { compaction: finished(ctx, result, event.preparation.fileOps) };
		} catch {
			return undefined;
		}
	});
}
