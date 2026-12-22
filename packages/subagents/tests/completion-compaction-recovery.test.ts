import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { COMPLETION_ENTRY_TYPE, completionEntries, missingCompletionEntries } from "../src/completion-entry.ts";

it("ignores malformed and unidentified retained notices", () => {
	const session = SessionManager.inMemory();
	session.appendCustomMessageEntry("subagent-notification", "invalid", false, {});
	session.appendCustomMessageEntry("subagent-notification", "no id", false, {
		id: "agent",
		description: "work",
		status: "completed",
		toolUses: 0,
		turnCount: 0,
		totalTokens: 0,
		durationMs: 1,
		resultPreview: "done",
	});
	expect(missingCompletionEntries(session.buildContextEntries())).toEqual([]);
});

it("retains a visible completion when stock compaction keeps only its hidden notice", () => {
	const session = SessionManager.inMemory();
	const details = {
		id: "agent",
		description: "work",
		status: "completed",
		toolUses: 0,
		turnCount: 0,
		totalTokens: 0,
		durationMs: 1,
		resultPreview: "done",
	};
	session.appendCustomEntry(COMPLETION_ENTRY_TYPE, completionEntries("delivery", details)[0]);
	const notice = session.appendCustomMessageEntry(
		"subagent-notification",
		"<task-notification><task-id>agent</task-id>stopped by the parent with stop_subagent</task-notification>",
		false,
		{
			...details,
			presentationId: "delivery",
		},
	);
	session.appendCompaction("summary", notice, 100);
	const retained = session.buildContextEntries();
	expect(retained.some((entry) => entry.type === "custom" && entry.customType === COMPLETION_ENTRY_TYPE)).toBe(false);
	const recovered = missingCompletionEntries(retained);
	expect(recovered).toHaveLength(1);
	expect(recovered[0]?.stoppedBy).toBe("parent");
	for (const entry of recovered) session.appendCustomEntry(COMPLETION_ENTRY_TYPE, entry);
	expect(missingCompletionEntries(session.buildContextEntries())).toEqual([]);
});
