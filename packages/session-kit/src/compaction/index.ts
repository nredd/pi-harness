/**
 * Long-Running Compaction Engine:
 * - Zero-stall background pre-compaction (`turn_end` -> `session_before_compact`)
 * - Deterministic Orchestration Spine prepended to `CompactionResult.summary` and stored in `details`
 *
 * No `context` hook: history the provider may have cached is only rewritten by a compaction. A change
 * to an earlier message re-sends everything the cache no longer matches, which costs more than a
 * shorter history saves.
 */

import { DEFAULT_COMPACTION_SETTINGS, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Clock } from "../clock.ts";
import { type CompactionConfig, DEFAULT_COMPACTION_CONFIG } from "../config.ts";
import {
	type CompactRunner,
	defaultCompactRunner,
	PrecompactManager,
	type ResolvedCompactionSettings,
} from "./precompact.ts";
import { collectOrchestrationSpine, enrichCompactionResult } from "./spine.ts";

/** Injectable options for the compaction extension module. */
export interface CompactionModuleOptions {
	settings?: ResolvedCompactionSettings;
	compaction?: CompactionConfig;
	clock?: Clock;
	runCompact?: CompactRunner;
}

/** Register background/idle pre-compaction, and Orchestration Spine enrichment. */
export function register(pi: ExtensionAPI, options: CompactionModuleOptions = {}): void {
	const settings = options.settings ?? DEFAULT_COMPACTION_SETTINGS;
	const compactionConfig = options.compaction ?? DEFAULT_COMPACTION_CONFIG;
	const runCompact: CompactRunner =
		options.runCompact ??
		((preparation, ctx, signal, customInstructions) =>
			defaultCompactRunner(preparation, ctx, signal, customInstructions, undefined, {
				compactionModel: compactionConfig.model,
				events: pi.events,
			}));
	const precompact = new PrecompactManager(runCompact, {
		compactionModel: compactionConfig.model,
		events: pi.events,
		clock: options.clock,
		minNetSavingsTokens: compactionConfig.minNetSavingsTokens,
		onDiscardedUsage: (record) => pi.appendUsage(record),
	});

	const resetAll = (): void => {
		precompact.reset();
	};

	pi.on("session_start", resetAll);
	pi.on("session_compact", resetAll);
	pi.on("session_tree", resetAll);
	pi.on("session_shutdown", resetAll);

	pi.on("turn_end", (_event, ctx) => {
		precompact.maybeStart(ctx, settings);
	});

	pi.on("agent_start", () => {
		precompact.cancelIdle();
	});

	pi.on("agent_end", (_event, ctx) => {
		precompact.scheduleIdle(ctx, settings, compactionConfig.idlePrecompactMs, compactionConfig.idleThresholdPercent);
	});

	pi.on("session_before_compact", async (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		const spine = collectOrchestrationSpine(pi, ctx, event.preparation.fileOps);
		if (!event.customInstructions) {
			const keepRecentTokens = event.preparation.settings?.keepRecentTokens ?? settings.keepRecentTokens;
			const ready = precompact.takeReady(
				sessionId,
				event.preparation.firstKeptEntryId,
				ctx.sessionManager.getBranch(),
				keepRecentTokens,
			);
			if (ready) {
				return {
					compaction: enrichCompactionResult({ ...ready, tokensBefore: event.preparation.tokensBefore }, spine),
				};
			}
		}
		try {
			const result = await runCompact(event.preparation, ctx, event.signal, event.customInstructions);
			if (!result) return undefined;
			return { compaction: enrichCompactionResult(result, spine) };
		} catch {
			return undefined;
		}
	});
}
