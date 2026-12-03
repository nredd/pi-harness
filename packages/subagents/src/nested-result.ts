/**
 * nested-result.ts — how a nested agent's record reads to the parent that owns it.
 *
 * Shared by the nested tools (inline and fetched results) and the manager's background
 * wake (#1490), apart from `nested-tools.ts` so the manager does not load the tools.
 */

import { modelIdentityNote, modelSelectionNote, modelShadowNote } from "./model-selection.ts";
import { getForegroundOutcomeNote, getStatusNote, partialOutputSuffix, withChildDeferredNote } from "./status-note.ts";
import type { AgentRecord } from "./types.ts";

/**
 * How the caller received this record, which decides the outcome wording.
 *
 *   - "inline": a foreground spawn or a resume. The full output is in this very
 *     result and no agent id was handed back, so the note must say there is
 *     nothing left to fetch — otherwise the parent invents an id, calls
 *     `get_subagent_result`, and hits "not owned by this parent" (#174, the same
 *     trap the top-level foreground path fell into).
 *   - "fetched": `get_subagent_result` on a background child. The parent holds a
 *     valid id and can poll again, so the background wording applies.
 */
export type ResultPosition = "inline" | "fetched";

/** The runtime-owned metadata shared by nested launch acknowledgments and wakes. */
export function backgroundMetadata(record: AgentRecord, includeStatus = false): string {
	return [
		`Agent ID: ${record.id}`,
		`Type: ${record.type}`,
		`Description: ${record.description}`,
		...(includeStatus ? [`Status: ${record.status}`] : []),
		...(record.outputFile ? [`Output file: ${record.outputFile}`] : []),
	].join("\n");
}

export function formatRecord(record: AgentRecord, position: ResultPosition, definitionModel?: string): string {
	// Read off the record, so a fetched or resumed child reports what ran, not
	// what the current call would have configured.
	const note = [modelShadowNote(definitionModel, record), modelSelectionNote(record), modelIdentityNote(record)]
		.filter(Boolean)
		.join("\n");
	return note ? `${note}\n\n${formatOutcome(record, position)}` : formatOutcome(record, position);
}

function formatOutcome(record: AgentRecord, position: ResultPosition): string {
	if (record.status === "error") {
		return withChildDeferredNote(
			`Agent failed: ${record.error ?? "unknown error"}${partialOutputSuffix(record)}`,
			record.deferredTodos,
		);
	}
	if (record.status === "queued" || record.status === "running") {
		return `Agent ${record.id} is ${record.status}.`;
	}
	// A truncated run must not read as a finished one. The top-level path carries
	// this in its result headline; a nested result has no headline, so the note
	// leads — appended, it would look like part of the child's own output.
	const text = record.result?.trim() || record.error?.trim() || "No output.";
	const note =
		position === "inline"
			? getForegroundOutcomeNote(record.status, record.stoppedBy)
			: getStatusNote(record.status, record.stoppedBy);
	return withChildDeferredNote(note ? `Nested agent${note}.\n\n${text}` : text, record.deferredTodos);
}
