/**
 * Grouped rows for one transcript. `registerCompactTools` builds its own grouping here, and the
 * same factory answers a painter that draws another session's transcript.
 *
 * References:
 * - the contract in `./transcript.ts`
 * - Pi's event order: https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/agent-session.ts
 */
import type {
	AgentSessionEvent,
	ExtensionAPI,
	SessionEntry,
	ToolRendererResolver,
	ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { type CompactConfig, cloneConfig } from "./config.ts";
import {
	applyLiveCompaction,
	bindTranscriptSource,
	type GroupingEvent,
	type GroupingEventName,
	type GroupingHost,
	noteCallStarted,
	registerGroupingEvents,
	seedHistoricalGroups,
	syncTranscriptBoundaries,
} from "./grouping.ts";
import { isToolCall } from "./history.ts";
import { compactToolsResolver } from "./render/compact.ts";
import { type AssistantStream, type CompactRuntime, createRuntime, withRuntime } from "./runtime.ts";
import { suppressesThinkingLabel } from "./thinking.ts";
import type { TranscriptRows, TranscriptRowsQuery } from "./transcript.ts";

/** One set of grouping state with the resolver and events that drive it. */
export interface GroupingInstance {
	readonly runtime: CompactRuntime;
	/** Run `fn` against this instance's state. */
	run<T>(fn: () => T): T;
	/** The compact renderers of this instance. */
	readonly resolver: ToolRendererResolver;
}

/**
 * Create grouping state of its own and wire its events to `host`.
 *
 * Parameters:
 *     host (GroupingHost): Where the lifecycle handlers subscribe.
 *     getSettings (ExtensionAPI["getSettings"]): Settings of the session that shows the rows.
 *
 * Returns:
 *     GroupingInstance: State that no other instance reads or writes.
 */
export function createGroupingInstance(host: GroupingHost, getSettings: ExtensionAPI["getSettings"]): GroupingInstance {
	// Each instance owns its config and row state, so concurrent sessions, cached in-process
	// subagents and open viewers never share rows.
	const runtime = createRuntime();
	const run = <T>(fn: () => T): T => withRuntime(runtime, fn);
	// Pi skips a thinking block only when it is hidden and its label is blank.
	runtime.showThinking = () => getSettings().hideThinkingBlock !== true || !suppressesThinkingLabel();
	registerGroupingEvents({
		on: (event, handler) => host.on(event, (payload, ctx) => run(() => handler(payload, ctx))),
	});
	const resolver: ToolRendererResolver = (toolName, next) => run(() => compactToolsResolver(toolName, next));
	return { runtime, run, resolver };
}

type MessageEvent = Extract<AgentSessionEvent, { type: "message_start" | "message_update" | "message_end" }>;

/**
 * The last saved assistant turn, while any of its calls is executing.
 *
 * Parameters:
 *     entries (readonly SessionEntry[]): The saved context entries.
 *     running (ReadonlySet<string>): IDs of the calls still executing.
 *
 * Returns:
 *     AssistantStream | undefined: The ended stream to seed, if that turn is still in progress.
 */
function runningTurn(entries: readonly SessionEntry[], running: ReadonlySet<string>): AssistantStream | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index] as SessionEntry;
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const { content } = entry.message;
		const calls: AssistantStream["calls"] = new Map();
		for (const part of content) if (isToolCall(part)) calls.set(part.id, part);
		if (![...calls.keys()].some((id) => running.has(id))) return undefined;
		return { phase: "ended", nextBlock: content.length, calls };
	}
	return undefined;
}

/** A row that draws nothing, for a component the painter no longer shows. */
const DROPPED_ROW: Component = { render: () => [], invalidate() {} };

/**
 * Which row draws each call. Pi's own renderers keep a row's `invalidate` and may call it after the
 * painter dropped that row, which would bind the dropped component back to its call. Pi's renderer
 * state tells the components apart.
 */
function createRowOwners() {
	const owners = new Map<string, unknown>();
	const dropped = new WeakSet<object>();
	const draws = ({ toolCallId, state }: { toolCallId: string; state: object }): boolean => {
		if (dropped.has(state)) return false;
		const previous = owners.get(toolCallId);
		// A state seen for the first time belongs to a newer row of the same call.
		if (previous && previous !== state) dropped.add(previous as object);
		owners.set(toolCallId, state);
		return true;
	};
	return {
		/** Drop every row there is. */
		drop(): void {
			for (const state of owners.values()) dropped.add(state as object);
			owners.clear();
		},
		/** `renderers` that draw nothing in a dropped row. */
		guard(renderers: ToolRenderers): ToolRenderers {
			const { renderCall, renderResult } = renderers;
			// Copied by descriptor: a spread would lose the hidden mark of the compact layer.
			const guarded: ToolRenderers = Object.defineProperties({}, Object.getOwnPropertyDescriptors(renderers));
			if (renderCall) {
				guarded.renderCall = (args, theme, context) =>
					draws(context) ? renderCall(args, theme, context) : DROPPED_ROW;
			}
			if (renderResult) {
				guarded.renderResult = (result, options, theme, context) =>
					draws(context) ? renderResult(result, options, theme, context) : DROPPED_ROW;
			}
			return guarded;
		},
	};
}

/**
 * Grouped rows of one transcript, on an instance of their own.
 *
 * Parameters:
 *     source (TranscriptRowsQuery["source"]): The transcript the painter draws.
 *     config (CompactConfig): The live config of the session that shows it, copied as it is now.
 *     getSettings (ExtensionAPI["getSettings"]): Settings of the session that shows it.
 *
 * Returns:
 *     TranscriptRows: Rows that share nothing with the main transcript.
 */
export function createTranscriptRows(
	source: TranscriptRowsQuery["source"],
	config: CompactConfig,
	getSettings: ExtensionAPI["getSettings"],
): TranscriptRows {
	// Filled by the factory, which subscribes every grouping event once.
	const handlers = {} as Record<GroupingEventName, (event: GroupingEvent) => void>;
	const { runtime, run, resolver } = createGroupingInstance(
		{
			on: (event, handler) => {
				handlers[event] = handler;
			},
		},
		getSettings,
	);
	runtime.config = cloneConfig(config);
	// The painter draws no cache or reasoning notices, so no run may end at one.
	runtime.showCacheWarming = () => false;
	runtime.showCacheMisses = () => false;
	runtime.showReasoningDrops = () => false;
	runtime.drawsEntry = (entry) => source.drawsEntry(entry);

	/** How much of the assistant message in progress grouping has seen. */
	let turn: "none" | "seeded" | "seen" = "none";

	const rows = createRowOwners();
	/** Forget every row and the transcript source. The painter makes new rows after this. */
	const drop = (): void => {
		rows.drop();
		handlers.session_shutdown({});
	};

	const observeMessage = (event: MessageEvent): void => {
		if (event.message.role !== "assistant") {
			// A painter that opened before the message was saved sees only its end. Ending a run twice
			// is harmless, so the end also counts as the start.
			if (event.type === "message_end") handlers.message_start(event);
			handlers[event.type](event);
			return;
		}
		// Pi updates its state before it notifies listeners. A painter that opened in between gets the
		// start of a message it already seeded, or only the end of one it never saw.
		if (event.type === "message_start") {
			if (turn !== "seeded") handlers.message_start(event);
			turn = "seen";
			return;
		}
		const missed = turn === "none";
		if (missed) handlers.message_start(event);
		// Pi's update handler is what reads the calls, so a message seen only at its end needs it too.
		if (missed && event.type === "message_end") handlers.message_update(event);
		handlers[event.type](event);
		turn = event.type === "message_end" ? "none" : "seen";
	};

	return {
		get hiddenThinkingLabel() {
			return suppressesThinkingLabel(runtime.config) ? "" : undefined;
		},
		rebuild(snapshot) {
			run(() => {
				drop();
				const entries = source.sessionManager.buildContextEntries();
				bindTranscriptSource(source.sessionManager, entries);
				const stream = runningTurn(entries, snapshot.running);
				seedHistoricalGroups(entries, { stream });
				turn = "none";
				if (!snapshot.streaming) return;
				// The message in progress is grouped as if it had streamed here.
				const event = { message: snapshot.streaming };
				handlers.message_start(event);
				handlers.message_update(event);
				turn = "seeded";
			});
		},
		observe(event) {
			run(() => {
				switch (event.type) {
					case "message_start":
					case "message_update":
					case "message_end":
						observeMessage(event);
						break;
					case "tool_execution_start":
						handlers.tool_execution_start(event);
						noteCallStarted(event.toolCallId);
						break;
					case "tool_execution_update":
					case "tool_execution_end":
						handlers[event.type](event);
						break;
					case "entry_appended":
						syncTranscriptBoundaries();
						break;
					case "compaction_end":
						if (event.result) applyLiveCompaction(source.sessionManager);
				}
			});
		},
		renderers(toolName, base) {
			const layered = resolver(toolName, () => base);
			return layered && rows.guard(layered);
		},
		dispose() {
			run(drop);
		},
	};
}
