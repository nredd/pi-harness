import type { ExtensionAPI, ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import { type CommandHost, registerCommands } from "./commands.ts";
import { getConfig, loadConfig } from "./config.ts";
import {
	applyCompactionReset,
	bindTranscriptSource,
	type GroupingHost,
	hasRegisteredMembers,
	registerGroupingEvents,
	seedHistoricalGroups,
	type TranscriptSource,
} from "./grouping.ts";
import { openInspector } from "./inspector-client.ts";
import { compactToolsResolver } from "./render/compact.ts";
import { BLOCK_ROWS_QUERY_EVENT, type BlockRowJoinable } from "./row.ts";
import { createRuntime, withRuntime } from "./runtime.ts";
import {
	compactThinkingMarkdown,
	registerThinkingEvents,
	suppressesThinkingLabel,
	syncThinkingUi,
	type ThinkingHost,
} from "./thinking.ts";

/** Answered by the subagents extension, which exports the same channel name. */
const ENTRY_RENDERERS_QUERY_EVENT = "pi-harness:entry-renderers:v1:query";

function isVisibilityTest(value: unknown): value is (data: unknown) => boolean {
	return typeof value === "function";
}

function isJoinablePredicate(value: unknown): value is BlockRowJoinable {
	return typeof value === "function";
}

function isTuiSession(ctx: { hasUI?: boolean; mode?: string }): boolean {
	if (ctx.hasUI === false) return false;
	return ctx.mode === undefined || ctx.mode === "tui";
}

function syncTranscriptGroups(sessionManager: TranscriptSource): void {
	// Pi rebuilds the chat before session_start on /reload, and switches
	// (resume/fork/session_tree) can render the new transcript before this
	// handler runs as well. If rows already registered, rebind them to the
	// historical plan; clearing them would leave every restored row standalone
	// because a repaint never re-registers a member.
	const entries = sessionManager.buildContextEntries();
	bindTranscriptSource(sessionManager, entries);
	seedHistoricalGroups(entries, {
		preserveMembers: hasRegisteredMembers(),
	});
}

/**
 * Render-only extension: every tool keeps its real execution, schema, arguments and result.
 * This only supplies compact display components for collapsed rows.
 */
export default function registerCompactTools(pi: ExtensionAPI): void {
	// Scope mutable config and grouping state to this factory registration so
	// concurrent sessions or cached in-process subagents never share row state.
	const runtime = createRuntime();
	// Pi binds getSettings after extension registration. Read it only for cache notices.
	runtime.showCacheWarming = () => pi.getSettings().notices?.cacheWarming === true;
	runtime.showCacheMisses = () => pi.getSettings().notices?.cacheMisses === true;
	runtime.showReasoningDrops = () => pi.getSettings().notices?.reasoningDrops === true;
	// Pi skips a thinking block only when it is hidden and its label is blank.
	runtime.showThinking = () => pi.getSettings().hideThinkingBlock !== true || !suppressesThinkingLabel();
	withRuntime(runtime, () => {
		// Pi loads extensions (and this factory) before it rebuilds the transcript on
		// /reload, while session_start runs after that rebuild. Loading the config here
		// makes the rebuilt rows use the real densities instead of the built-in default.
		loadConfig();
	});
	let blockRowsQueried = false;
	const queryBlockRows = (): void => {
		blockRowsQueried = true;
		runtime.blockRows.clear();
		pi.events.emit(BLOCK_ROWS_QUERY_EVENT, {
			version: 1,
			register: (toolName: unknown, joinable: unknown) => {
				if (typeof toolName === "string" && isJoinablePredicate(joinable)) {
					runtime.blockRows.set(toolName, joinable);
				}
			},
		});
	};
	const scopedResolver: ToolRendererResolver = (toolName, next) =>
		withRuntime(runtime, () => {
			if (!blockRowsQueried) queryBlockRows();
			return compactToolsResolver(toolName, next);
		});
	pi.registerToolRenderer(scopedResolver);
	const groupingHost: GroupingHost = {
		on(event, handler) {
			switch (event) {
				case "tool_execution_start":
					return pi.on("tool_execution_start", (payload, ctx) => withRuntime(runtime, () => handler(payload, ctx)));
				case "tool_execution_update":
					return pi.on("tool_execution_update", (payload, ctx) => withRuntime(runtime, () => handler(payload, ctx)));
				case "tool_execution_end":
					return pi.on("tool_execution_end", (payload, ctx) => withRuntime(runtime, () => handler(payload, ctx)));
				case "message_start":
					return pi.on("message_start", (payload, ctx) => withRuntime(runtime, () => handler(payload, ctx)));
				case "message_update":
					return pi.on("message_update", (payload, ctx) => withRuntime(runtime, () => handler(payload, ctx)));
				case "message_end":
					return pi.on("message_end", (payload, ctx) => withRuntime(runtime, () => handler(payload, ctx)));
				case "session_shutdown":
					return pi.on("session_shutdown", (_payload, ctx) => withRuntime(runtime, () => handler({}, ctx)));
			}
		},
	};
	registerGroupingEvents(groupingHost);
	const thinkingHost: ThinkingHost = {
		on(event, handler) {
			switch (event) {
				case "message_update":
					return pi.on("message_update", (payload, ctx) => withRuntime(runtime, () => handler(payload, ctx)));
				case "message_end":
					return pi.on("message_end", (payload, ctx) => withRuntime(runtime, () => handler(payload, ctx)));
				case "agent_end":
					return pi.on("agent_end", (payload, ctx) => withRuntime(runtime, () => handler(payload, ctx)));
				case "session_shutdown":
					return pi.on("session_shutdown", (_payload, ctx) => withRuntime(runtime, () => handler({}, ctx)));
			}
		},
	};
	registerThinkingEvents(thinkingHost);
	pi.registerMarkdownTransformer(
		(text, context) => withRuntime(runtime, () => compactThinkingMarkdown(text, context, getConfig())),
		{ messageTypes: ["assistant-thinking"] },
	);
	const commandHost: CommandHost = {
		registerCommand: (name, options) =>
			pi.registerCommand(name, {
				...options,
				handler: (args, ctx) =>
					Promise.resolve(
						withRuntime(runtime, () =>
							options.handler(args, {
								...ctx,
								openInspector: (report) => {
									if (openInspector(pi, ctx, report)) return true;
									if (!isTuiSession(ctx)) return false;
									void ctx.ui.editor(`${report.title} (inspector unavailable)`, report.copyText);
									return true;
								},
							}),
						),
					),
			}),
	};
	registerCommands(commandHost);

	pi.on("session_start", (_event, ctx) => {
		if (!isTuiSession(ctx)) return;
		withRuntime(runtime, () => {
			// All factories are now loaded. Pi has no public entry-renderer lookup.
			runtime.entryRenderers.clear();
			pi.events.emit(ENTRY_RENDERERS_QUERY_EVENT, {
				version: 1,
				register: (type: unknown, visible: unknown) => {
					// Any loaded extension can answer. Keep only a usable registration.
					if (typeof type === "string" && isVisibilityTest(visible)) runtime.entryRenderers.set(type, visible);
				},
				isGroupingEnabled: () => withRuntime(runtime, () => getConfig().grouping.enabled),
			});
			queryBlockRows();
			const result = loadConfig();
			if (result.warning) ctx.ui.notify(`pi-compact-tools config: ${result.warning}`, "warning");
			syncThinkingUi(ctx.ui, result.config);
			syncTranscriptGroups(ctx.sessionManager);
		});
	});

	pi.on("session_tree", (_event, ctx) => {
		if (!isTuiSession(ctx)) return;
		withRuntime(runtime, () => {
			syncTranscriptGroups(ctx.sessionManager);
		});
	});

	pi.on("session_compact", (_event, ctx) => {
		if (!isTuiSession(ctx)) return;
		withRuntime(runtime, () => {
			// Compaction clears and recreates every ToolExecutionComponent in chat, so
			// drop stale callbacks and re-seed only the kept post-compaction entries.
			// Pi redraws every retained row above the new summary.
			const entries = ctx.sessionManager.buildContextEntries();
			applyCompactionReset(ctx.sessionManager, entries, new Set(entries.slice(1).map((entry) => entry.id)));
		});
	});
}
