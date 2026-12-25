/**
 * Long-Running Compaction Engine:
 * - Zero-stall background pre-compaction (`turn_end` -> `session_before_compact`)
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
import {
	type CompactRunner,
	defaultCompactRunner,
	PrecompactManager,
	type ResolvedCompactionSettings,
} from "./precompact.ts";
import { collectOrchestrationSpine, enrichCompactionResult, withoutRenderedLines } from "./spine.ts";

/** Injectable options for the compaction extension module. */
export interface CompactionModuleOptions {
	/** What holds where Pi's settings files say nothing. */
	settings?: ResolvedCompactionSettings;
	compaction?: CompactionConfig;
	runCompact?: CompactRunner;
}

/** Pi's compaction settings as they are now, resolved for the selected model as Pi does. */
function liveSettings(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	defaults: ResolvedCompactionSettings,
): ResolvedCompactionSettings {
	const saved = pi.getSettings().compaction;
	const own = ctx.model && saved?.modelOverrides?.[`${ctx.model.provider}/${ctx.model.id}`];
	return {
		enabled: saved?.enabled ?? defaults.enabled,
		reserveTokens: own?.reserveTokens ?? saved?.reserveTokens ?? defaults.reserveTokens,
		keepRecentTokens: own?.keepRecentTokens ?? saved?.keepRecentTokens ?? defaults.keepRecentTokens,
	};
}

/** Register background pre-compaction and Orchestration Spine enrichment. */
export function register(pi: ExtensionAPI, options: CompactionModuleOptions = {}): void {
	const defaults = options.settings ?? DEFAULT_COMPACTION_SETTINGS;
	const compactionConfig = options.compaction ?? DEFAULT_COMPACTION_CONFIG;
	const run: CompactRunner =
		options.runCompact ??
		((preparation, ctx, signal, customInstructions) =>
			defaultCompactRunner(preparation, ctx, signal, customInstructions, undefined, {
				compactionModel: compactionConfig.model,
				events: pi.events,
			}));
	// A summarizer is asked to preserve the previous summary, so it must not see a line that may no longer hold.
	const runCompact: CompactRunner = ({ previousSummary, ...preparation }, ctx, signal, customInstructions) =>
		run(
			{ ...preparation, previousSummary: previousSummary && withoutRenderedLines(previousSummary) },
			ctx,
			signal,
			customInstructions,
		);
	const precompact = new PrecompactManager(runCompact, {
		compactionModel: compactionConfig.model,
		events: pi.events,
		minNetSavingsTokens: compactionConfig.minNetSavingsTokens,
		onDiscardedUsage: (record) => pi.appendUsage(record),
	});

	// Stores what Pi writes: the spine above the summary and the line for the session file below it.
	const finished = (
		ctx: ExtensionContext,
		result: CompactionResult,
		fileOps: Parameters<typeof collectOrchestrationSpine>[2],
	) => enrichCompactionResult(result, collectOrchestrationSpine(pi, ctx, fileOps), ctx.sessionManager.getSessionFile());

	pi.on("session_start", () => precompact.reset());
	pi.on("session_compact", () => precompact.reset());
	pi.on("session_tree", () => precompact.reset());
	pi.on("session_shutdown", () => precompact.reset());

	pi.on("turn_end", (_event, ctx) => {
		precompact.maybeStart(ctx, liveSettings(pi, ctx, defaults));
	});

	pi.on("session_before_compact", async (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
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
			return { compaction: finished(ctx, result, event.preparation.fileOps) };
		} catch {
			return undefined;
		}
	});
}
