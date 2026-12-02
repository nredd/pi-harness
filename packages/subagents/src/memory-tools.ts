/**
 * memory-tools.ts — Tool names a persistent-memory agent needs.
 *
 * Pure and import-light: the runner and the required-tools checks share it without the registry.
 */

import type { AgentConfig } from "./types.ts";

/** Tool names required for memory management. */
const MEMORY_TOOL_NAMES = ["read", "write", "edit"];

/**
 * Get memory tool names (read/write/edit) not already in the provided set.
 */
export function getMemoryToolNames(existingToolNames: Set<string>): string[] {
	return MEMORY_TOOL_NAMES.filter((n) => !existingToolNames.has(n));
}

/** Tool names needed for read-only memory access. */
const READONLY_MEMORY_TOOL_NAMES = ["read"];

/**
 * Get read-only memory tool names not already in the provided set.
 */
export function getReadOnlyMemoryToolNames(existingToolNames: Set<string>): string[] {
	return READONLY_MEMORY_TOOL_NAMES.filter((n) => !existingToolNames.has(n));
}

/**
 * Add the memory tools a persistent-memory agent needs to its built-in set.
 * Read-write memory (a non-denied `write` or `edit`) adds read/write/edit; otherwise only `read`.
 * `readWrite` tells the caller which memory prompt block applies.
 */
export function withMemoryTools(
	toolNames: readonly string[],
	config: Pick<AgentConfig, "memory" | "disallowedTools"> | undefined,
): { toolNames: string[]; readWrite: boolean } {
	if (!config?.memory) return { toolNames: [...toolNames], readWrite: false };
	const existing = new Set(toolNames);
	const denied = new Set(config.disallowedTools);
	const has = (name: string) => existing.has(name) && !denied.has(name);
	const readWrite = has("write") || has("edit");
	const extra = readWrite ? getMemoryToolNames(existing) : getReadOnlyMemoryToolNames(existing);
	return { toolNames: [...toolNames, ...extra], readWrite };
}
