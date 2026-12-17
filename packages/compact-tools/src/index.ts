import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type CommandHost, registerCommands } from "./commands.ts";
import { loadConfig } from "./config.ts";
import {
	clearRenderedRows,
	type GroupingHost,
	hasRegisteredMembers,
	registerGroupingEvents,
	seedHistoricalGroups,
} from "./grouping.ts";
import { compactToolsResolver } from "./render/compact.ts";

/**
 * Render-only extension: every tool keeps its real execution, schema, arguments and result.
 * This only supplies compact display components for collapsed rows.
 */
export default function registerCompactTools(pi: ExtensionAPI): void {
	// Pi loads extensions (and this factory) before it rebuilds the transcript on
	// /reload, while session_start runs after that rebuild. Loading the config here
	// makes the rebuilt rows use the real densities instead of the built-in default.
	loadConfig();
	pi.registerToolRenderer(compactToolsResolver);
	registerGroupingEvents(pi as unknown as GroupingHost);
	registerCommands(pi as unknown as CommandHost);

	pi.on("session_start", (_event, ctx) => {
		const result = loadConfig();
		if (result.warning) ctx.ui.notify(`pi-compact-tools 配置：${result.warning}`, "warning");

		// Pi rebuilds the chat before session_start on /reload, and switches
		// (resume/fork/session_tree) can render the new transcript before this
		// handler runs as well. If rows already registered, rebind them to the
		// historical plan; clearing them would leave every restored row standalone
		// because a repaint never re-registers a member.
		seedHistoricalGroups(ctx.sessionManager.buildContextEntries(), {
			preserveMembers: hasRegisteredMembers(),
		});
	});

	pi.on("session_tree", (_event, ctx) => {
		// Same ordering hazard as session_start: Pi may replace the transcript
		// before or after this event, so never drop members that are still painted.
		seedHistoricalGroups(ctx.sessionManager.buildContextEntries(), {
			preserveMembers: hasRegisteredMembers(),
		});
	});

	pi.on("session_compact", (_event, ctx) => {
		// Compaction clears and recreates every ToolExecutionComponent in chat, so
		// drop stale callbacks and re-seed only the kept post-compaction entries.
		clearRenderedRows();
		seedHistoricalGroups(ctx.sessionManager.buildContextEntries(), {
			preserveMembers: false,
		});
	});
}
