import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { CompactConfig } from "./config.ts";
import type { GroupMember, ToolGroup, TranscriptSource } from "./grouping.ts";
import type { ToolBlock, TranscriptVisibility } from "./history.ts";
import type { BlockRowJoinable } from "./row.ts";

/** Pi sends cloned updates and starts execution after the assistant message ends. */
export interface AssistantStream {
	/** A separated stream already has a visible boundary above its calls. */
	phase: "joining" | "separated" | "ended";
	/** First content block not yet inspected for a tool row. */
	nextBlock: number;
	/** Include native rows so execution and mid-stream regrouping respect the original order. */
	calls: Map<string, ToolBlock>;
	/** Pi may have drawn a notice under this turn's rows, so the next turn starts a new run. */
	noticeBelow?: boolean;
}

/** Mutable extension state isolated per `registerCompactTools` instance. */
export interface CompactRuntime extends TranscriptVisibility {
	config: CompactConfig | undefined;
	members: Map<string, GroupMember>;
	historicalIds: Set<string>;
	/** Calls of turns that were interrupted or failed. Only their rows report that, so no run sums them up. */
	interruptedIds: Set<string>;
	scheduledGroups: Set<ToolGroup>;
	scheduledMembers: Set<string>;
	headScheduled: Set<ToolGroup>;
	renderedRows: Map<string, () => void>;
	currentGroup: ToolGroup | undefined;
	nextGroupId: number;
	stream?: AssistantStream;
	entryRenderers: Map<string, (data: unknown) => boolean>;
	/** Custom-rendered tools registered via `BLOCK_ROWS_QUERY_EVENT` whose quiet rows join blocks. */
	blockRows: Map<string, BlockRowJoinable>;
	sessionManager: TranscriptSource | undefined;
	compactionId: string | undefined;
	/** Retained entries Pi drew above the summary of a compaction that arrived live. */
	aboveSummary: ReadonlySet<string> | undefined;
	leafId: string | null | undefined;
	/** Pi's notice settings as the last seed read them. */
	noticeFlags: string | undefined;
	/** Whether Pi drew thinking rows when the runs were last planned. */
	thinkingShown: boolean;
	lastWorkingHeadline: string | undefined;
	/**
	 * Cuts a result before its text is drawn in full. A viewer's grouping sets it; the main
	 * transcript draws everything.
	 */
	capResult?: (result: AgentToolResult<unknown>) => AgentToolResult<unknown>;
}

/** Allocate an isolated empty runtime for a session registration or test. */
export function createRuntime(config?: CompactConfig): CompactRuntime {
	return {
		config,
		members: new Map(),
		historicalIds: new Set(),
		interruptedIds: new Set(),
		entryRenderers: new Map(),
		blockRows: new Map(),
		scheduledGroups: new Set(),
		scheduledMembers: new Set(),
		headScheduled: new Set(),
		renderedRows: new Map(),
		currentGroup: undefined,
		nextGroupId: 1,
		sessionManager: undefined,
		compactionId: undefined,
		aboveSummary: undefined,
		leafId: undefined,
		noticeFlags: undefined,
		thinkingShown: false,
		lastWorkingHeadline: undefined,
	};
}

const defaultRuntime = createRuntime();
const runtimeStorage = new AsyncLocalStorage<CompactRuntime>();

/** Return the active scoped runtime, or the module default for unit callers. */
export function currentRuntime(): CompactRuntime {
	return runtimeStorage.getStore() ?? defaultRuntime;
}

/** Run `fn` synchronously with `runtime` bound as the active scoped store. */
export function withRuntime<T>(runtime: CompactRuntime, fn: () => T): T {
	return runtimeStorage.run(runtime, fn);
}

/** Return the registered block-row `joinable` predicate for `toolName`, if any. */
export function getBlockRowJoinable(toolName: string): BlockRowJoinable | undefined {
	return currentRuntime().blockRows.get(toolName);
}

/** Whether `toolName` is registered as a block-row tool on the active runtime. */
export function isBlockRowTool(toolName: string): boolean {
	return currentRuntime().blockRows.has(toolName);
}

/** Replace the active runtime's registered block-row predicates (primarily for tests). */
export function setBlockRows(rows: ReadonlyMap<string, BlockRowJoinable>): void {
	const map = currentRuntime().blockRows;
	map.clear();
	for (const [name, joinable] of rows) map.set(name, joinable);
}
