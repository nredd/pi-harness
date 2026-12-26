import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type CommandHost, registerCommands } from "./commands.ts";
import { getConfig, loadConfig } from "./config.ts";
import {
	applyCompactionReset,
	bindTranscriptSource,
	type GroupingHost,
	hasRegisteredMembers,
	seedHistoricalGroups,
	type TranscriptSource,
} from "./grouping.ts";
import { openInspector } from "./inspector-client.ts";
import { BLOCK_ROWS_QUERY_EVENT, type BlockRowJoinable } from "./row.ts";
import { compactThinkingMarkdown, registerThinkingEvents, syncThinkingUi, type ThinkingHost } from "./thinking.ts";
import { isTranscriptRowsQuery, TRANSCRIPT_ROWS_QUERY_EVENT } from "./transcript.ts";
import { createGroupingInstance, createTranscriptRows } from "./transcript-rows.ts";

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
	const groupingHost: GroupingHost = {
		on(event, handler) {
			switch (event) {
				case "tool_execution_start":
					return pi.on("tool_execution_start", (payload, ctx) => handler(payload, ctx));
				case "tool_execution_update":
					return pi.on("tool_execution_update", (payload, ctx) => handler(payload, ctx));
				case "tool_execution_end":
					return pi.on("tool_execution_end", (payload, ctx) => handler(payload, ctx));
				case "message_start":
					return pi.on("message_start", (payload, ctx) => handler(payload, ctx));
				case "message_update":
					return pi.on("message_update", (payload, ctx) => handler(payload, ctx));
				case "message_end":
					return pi.on("message_end", (payload, ctx) => handler(payload, ctx));
				case "session_shutdown":
					return pi.on("session_shutdown", (_payload, ctx) => handler({}, ctx));
			}
		},
	};
	// Pi binds getSettings after extension registration, so every read of it stays lazy.
	const getSettings = () => pi.getSettings();
	const { runtime, run, resolver } = createGroupingInstance(groupingHost, getSettings);
	runtime.showCacheWarming = () => pi.getSettings().notices?.cacheWarming === true;
	runtime.showCacheMisses = () => pi.getSettings().notices?.cacheMisses === true;
	runtime.showReasoningDrops = () => pi.getSettings().notices?.reasoningDrops === true;
	run(() => {
		// Pi loads extensions (and this factory) before it rebuilds the transcript on
		// /reload, while session_start runs after that rebuild. Loading the config here
		// makes the rebuilt rows use the real densities instead of the built-in default.
		loadConfig();
	});
	pi.registerToolRenderer((toolName, next) => {
		if (!blockRowsQueried) queryBlockRows();
		return resolver(toolName, next);
	});
	// A viewer of another session asks for grouped rows of its own, with this session's live settings.
	pi.events.on(TRANSCRIPT_ROWS_QUERY_EVENT, (query) => {
		if (!isTranscriptRowsQuery(query)) return;
		query.provide(createTranscriptRows(query.source, run(getConfig), getSettings));
	});
	const thinkingHost: ThinkingHost = {
		on(event, handler) {
			switch (event) {
				case "message_update":
					return pi.on("message_update", (payload, ctx) => run(() => handler(payload, ctx)));
				case "message_end":
					return pi.on("message_end", (payload, ctx) => run(() => handler(payload, ctx)));
				case "agent_end":
					return pi.on("agent_end", (payload, ctx) => run(() => handler(payload, ctx)));
				case "session_shutdown":
					return pi.on("session_shutdown", (_payload, ctx) => run(() => handler({}, ctx)));
			}
		},
	};
	registerThinkingEvents(thinkingHost);
	pi.registerMarkdownTransformer((text, context) => run(() => compactThinkingMarkdown(text, context, getConfig())), {
		messageTypes: ["assistant-thinking"],
	});
	/** Stock Pi drops notifications in print and JSON modes without a UI, so command answers go to stderr. */
	const commandUi = (ctx: ExtensionContext): ExtensionContext["ui"] =>
		(ctx.mode === "print" || ctx.mode === "json") && !ctx.hasUI
			? { ...ctx.ui, notify: (message) => void process.stderr.write(`${message}\n`) }
			: ctx.ui;
	const commandHost: CommandHost = {
		registerCommand: (name, options) =>
			pi.registerCommand(name, {
				...options,
				handler: (args, ctx) =>
					Promise.resolve(
						run(() =>
							options.handler(args, {
								...ctx,
								ui: commandUi(ctx),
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
		run(() => {
			// All factories are now loaded. Pi has no public entry-renderer lookup.
			runtime.entryRenderers.clear();
			pi.events.emit(ENTRY_RENDERERS_QUERY_EVENT, {
				version: 1,
				register: (type: unknown, visible: unknown) => {
					// Any loaded extension can answer. Keep only a usable registration.
					if (typeof type === "string" && isVisibilityTest(visible)) runtime.entryRenderers.set(type, visible);
				},
				isGroupingEnabled: () => run(() => getConfig().grouping.enabled),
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
		run(() => {
			syncTranscriptGroups(ctx.sessionManager);
		});
	});

	pi.on("session_compact", (_event, ctx) => {
		if (!isTuiSession(ctx)) return;
		run(() => {
			// Compaction clears and recreates every ToolExecutionComponent in chat, so
			// drop stale callbacks and re-seed only the kept post-compaction entries.
			// Pi redraws every retained row above the new summary.
			const entries = ctx.sessionManager.buildContextEntries();
			applyCompactionReset(ctx.sessionManager, entries, new Set(entries.slice(1).map((entry) => entry.id)));
		});
	});
}
