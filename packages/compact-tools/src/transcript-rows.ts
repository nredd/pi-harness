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
} from "@earendil-works/pi-coding-agent";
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
import { isToolCall, messageBreaksGroup, type TranscriptVisibility } from "./history.ts";
import { compactToolsResolver } from "./render/compact.ts";
import { type AssistantStream, type CompactRuntime, createRuntime, withRuntime } from "./runtime.ts";
import { suppressesThinkingLabel } from "./thinking.ts";
import type { TranscriptRows, TranscriptRowsQuery, TranscriptSnapshot } from "./transcript.ts";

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
 *     beforeResolve (() => void): Runs against the instance before each row is resolved.
 *
 * Returns:
 *     GroupingInstance: State that no other instance reads or writes.
 */
export function createGroupingInstance(
	host: GroupingHost,
	getSettings: ExtensionAPI["getSettings"],
	beforeResolve: () => void = () => {},
): GroupingInstance {
	// Each instance owns its config and row state, so concurrent sessions, cached in-process
	// subagents and open viewers never share rows.
	const runtime = createRuntime();
	const run = <T>(fn: () => T): T => withRuntime(runtime, fn);
	// Pi skips a thinking block only when it is hidden and its label is blank.
	runtime.showThinking = () => getSettings().hideThinkingBlock !== true || !suppressesThinkingLabel();
	registerGroupingEvents({
		on: (event, handler) => host.on(event, (payload, ctx) => run(() => handler(payload, ctx))),
	});
	const resolver: ToolRendererResolver = (toolName, next) =>
		run(() => {
			beforeResolve();
			return compactToolsResolver(toolName, next);
		});
	return { runtime, run, resolver };
}

type AssistantMessage = NonNullable<TranscriptSnapshot["streaming"]>;
type MessageEvent = Extract<AgentSessionEvent, { type: "message_start" | "message_update" | "message_end" }>;

/**
 * The assistant turn that is still in progress: the message being streamed, else the last saved
 * one while any of its calls is executing.
 *
 * Parameters:
 *     entries (readonly SessionEntry[]): The saved context entries.
 *     snapshot (TranscriptSnapshot): What the session holds beyond them.
 *     visibility (TranscriptVisibility): What the painter draws.
 *
 * Returns:
 *     AssistantStream | undefined: The stream to seed, if a turn is in progress.
 */
function liveTurn(
	entries: readonly SessionEntry[],
	{ streaming, running }: TranscriptSnapshot,
	visibility: TranscriptVisibility,
): AssistantStream | undefined {
	const saved = (): AssistantMessage | undefined => {
		for (let index = entries.length - 1; index >= 0; index--) {
			const entry = entries[index] as SessionEntry;
			if (entry.type === "message" && entry.message.role === "assistant") return entry.message;
		}
		return undefined;
	};
	const message = streaming ?? saved();
	if (!message) return undefined;
	const calls: AssistantStream["calls"] = new Map();
	for (const part of message.content) if (isToolCall(part)) calls.set(part.id, part);
	if (!streaming && ![...calls.keys()].some((id) => running.has(id))) return undefined;
	let phase: AssistantStream["phase"] = "ended";
	if (streaming) phase = messageBreaksGroup(streaming, visibility) ? "separated" : "joining";
	return { phase, nextBlock: message.content.length, calls };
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

	/**
	 * Forget every row. The painter drops their components, so no repaint, queued or later, may
	 * reach one: it would bind the dropped component back to the call it drew.
	 */
	const drop = (): void => {
		for (const member of runtime.members.values()) member.invalidate = undefined;
		// Shutdown drops the transcript source and every row without repainting.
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
				const stream = liveTurn(entries, snapshot, runtime);
				seedHistoricalGroups(entries, { stream });
				// Its saved calls are not restored ones: they may still report a result.
				for (const id of stream?.calls.keys() ?? []) runtime.historicalIds.delete(id);
				turn = snapshot.streaming ? "seeded" : "none";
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
			return resolver(toolName, () => base);
		},
		dispose() {
			run(drop);
		},
	};
}
