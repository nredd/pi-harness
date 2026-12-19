import { AsyncLocalStorage } from "node:async_hooks";
import type { CompactConfig } from "./config.ts";
import type { GroupMember, ToolGroup, TranscriptSource } from "./grouping.ts";

/** Mutable extension state isolated per `registerCompactTools` instance. */
export interface CompactRuntime {
	config: CompactConfig | undefined;
	members: Map<string, GroupMember>;
	historicalIds: Set<string>;
	scheduledGroups: Set<ToolGroup>;
	scheduledMembers: Set<string>;
	headScheduled: Set<ToolGroup>;
	renderedRows: Map<string, () => void>;
	currentGroup: ToolGroup | undefined;
	nextGroupId: number;
	stream?: { brokeGroup: boolean; blocks: number; calls: Set<string>; previousEnd?: number };
	showCacheWarming?: () => boolean;
	sessionManager: TranscriptSource | undefined;
	compactionId: string | undefined;
	leafId: string | null | undefined;
	lastWorkingHeadline: string | undefined;
}

/** Allocate an isolated empty runtime for a session registration or test. */
export function createRuntime(config?: CompactConfig): CompactRuntime {
	return {
		config,
		members: new Map(),
		historicalIds: new Set(),
		scheduledGroups: new Set(),
		scheduledMembers: new Set(),
		headScheduled: new Set(),
		renderedRows: new Map(),
		currentGroup: undefined,
		nextGroupId: 1,
		sessionManager: undefined,
		compactionId: undefined,
		leafId: undefined,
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
