/**
 * Long-Running Compaction Engine:
 * - KV-cache-aligned stale tool-output micro-compaction (`context` hook)
 * - Zero-stall background pre-compaction (`turn_end` -> `session_before_compact`)
 * - Deterministic Orchestration Spine prepended to `CompactionResult.summary` and stored in `details`
 */

import { DEFAULT_COMPACTION_SETTINGS, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { MicroCompactor } from "./micro.ts";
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
	runCompact?: CompactRunner;
}

/** Register KV-cache micro-compaction, background pre-compaction, and Orchestration Spine enrichment. */
export function register(pi: ExtensionAPI, options: CompactionModuleOptions = {}): void {
	const settings = options.settings ?? DEFAULT_COMPACTION_SETTINGS;
	const runCompact = options.runCompact ?? defaultCompactRunner;
	const micro = new MicroCompactor();
	const precompact = new PrecompactManager(runCompact);

	const resetAll = (): void => {
		micro.reset();
		precompact.reset();
	};

	pi.on("session_start", resetAll);
	pi.on("session_compact", resetAll);
	pi.on("session_tree", resetAll);
	pi.on("session_shutdown", resetAll);

	pi.on("context", (event) => {
		const compacted = micro.apply(event.messages);
		return compacted ? { messages: compacted } : undefined;
	});

	pi.on("turn_end", (_event, ctx) => {
		precompact.maybeStart(ctx, settings);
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
