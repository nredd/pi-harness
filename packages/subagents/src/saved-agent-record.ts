/** Read lookup diagnostics and resume metadata from the saved parent branch. */
import { capRetained, type EvictedNote } from "./agent-manager.ts";
import type { ModelFallback } from "./model-resolver.ts";
import { isTierDisclosure } from "./model-tiers.ts";
import type { RowlessMarker } from "./types.ts";

interface SavedAgentNote extends EvictedNote {
	handle: string;
	alias?: string;
	previousId?: string;
	completedAt: number;
}

/**
 * The one rule for a run with no Agent row: no launch `toolCallId` means rowless.
 * Spread into every persisted shape so writers and readers cannot disagree.
 */
export function rowlessMarker(toolCallId: string | undefined): RowlessMarker {
	return toolCallId ? {} : { rowless: true };
}

/** Whether saved data has the one field every {@link ModelFallback} carries. */
function isSavedFallback(raw: unknown): raw is ModelFallback {
	return !!raw && typeof raw === "object" && typeof (raw as Partial<ModelFallback>).input === "string";
}

/**
 * The saved override fields. Presence is what matters: a malformed value still
 * reads as an override, so a damaged row cannot skip the confirmation.
 */
function savedOverrideRequest(raw: unknown): EvictedNote["overrideRequest"] {
	const fields = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
	return {
		...(typeof fields.model === "string" ? { model: fields.model } : {}),
		...(typeof fields.thinking === "string" ? { thinking: fields.thinking } : {}),
	};
}

/** Validate saved custom-entry data before handing it to the eviction-note index. */
export function savedAgentNote(data: unknown): SavedAgentNote | undefined {
	if (!data || typeof data !== "object") return undefined;
	const row = data as Record<string, unknown>;
	if (typeof row.id !== "string" || typeof row.type !== "string" || typeof row.description !== "string")
		return undefined;
	if (
		row.status !== "running" &&
		row.status !== "completed" &&
		row.status !== "steered" &&
		row.status !== "error" &&
		row.status !== "aborted" &&
		row.status !== "stopped"
	)
		return undefined;
	const sessionFile = typeof row.sessionFile === "string" ? row.sessionFile : undefined;
	const transcript = row.status !== "running" && typeof row.outputFile === "string" ? row.outputFile : sessionFile;
	return {
		id: row.id,
		...(typeof row.toolCallId === "string" ? { toolCallId: row.toolCallId } : {}),
		...(row.rowless === true ? { rowless: true as const } : {}),
		type: row.type,
		description: row.description,
		status: row.status,
		evictedAfterMin: 0,
		fromSavedSession: true,
		// Legacy terminal records have no handle; use the id without claiming a type name.
		handle: typeof row.handle === "string" ? row.handle : row.id,
		alias: typeof row.alias === "string" ? row.alias : undefined,
		previousId: typeof row.previousId === "string" ? row.previousId : undefined,
		completedAt: typeof row.completedAt === "number" ? row.completedAt : 0,
		sessionFile,
		sessionCwd: typeof row.sessionCwd === "string" ? row.sessionCwd : undefined,
		sessionDir: typeof row.sessionDir === "string" ? row.sessionDir : undefined,
		canonicalSessionFile: typeof row.canonicalSessionFile === "string" ? row.canonicalSessionFile : undefined,
		...(transcript ? { transcript } : {}),
		...(typeof row.result === "string" ? { result: capRetained(row.result, transcript) } : {}),
		...(typeof row.error === "string" ? { error: capRetained(row.error, transcript) } : {}),
		...(row.overrideRequest !== undefined ? { overrideRequest: savedOverrideRequest(row.overrideRequest) } : {}),
		// The route the run ended on, so a replayed row and a later lookup disclose it as the live ones did.
		...(isSavedFallback(row.modelFallback) ? { modelFallback: row.modelFallback } : {}),
		...(isTierDisclosure(row.modelTier) ? { modelTier: row.modelTier } : {}),
	};
}
