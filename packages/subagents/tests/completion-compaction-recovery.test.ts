import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import {
	COMPLETION_ENTRY_TYPE,
	completionEntries,
	deriveStoppedByFromContent,
	missingCompletionEntries,
} from "../src/completion-entry.ts";
import { getStatusNote } from "../src/status-note.ts";

const PARENT_NOTE = getStatusNote("stopped", "parent");
const USER_NOTE = getStatusNote("stopped");
const block = (id: string, summary: string, result = "done") =>
	`<task-notification>\n<task-id>${id}</task-id>\n<summary>${summary}</summary>\n<result>${result}</result>\n</task-notification>`;

it.each([
	["the generated clause", `Agent "work" stopped${PARENT_NOTE}`, "done", "parent"],
	["the clause before the deferred flag", `Agent "work" stopped${PARENT_NOTE} [deferred-by-child]`, "done", "parent"],
	["a user stop whose result quotes the clause", `Agent "work" stopped${USER_NOTE}`, PARENT_NOTE, undefined],
	["a user stop whose task quotes it", `Agent "x" stopped${PARENT_NOTE}" stopped${USER_NOTE}`, "done", undefined],
	["a completed run whose task quotes it", `Agent "x" stopped${PARENT_NOTE}" completed`, "done", undefined],
])("derives the stopper only from the stop clause: %s", (_case, summary, result, expected) => {
	const content = `2 background tasks finished.\n\n${block("other", `Agent "o" stopped${expected ? USER_NOTE : PARENT_NOTE}`)}\n\n${block("agent", summary, result)}`;
	expect(deriveStoppedByFromContent(content, "agent")).toBe(expected);
});

it("derives no stopper from content without the agent's own summary", () => {
	const clause = `<summary>Agent "work" stopped${PARENT_NOTE}</summary>`;
	expect(deriveStoppedByFromContent([], "agent")).toBeUndefined();
	expect(deriveStoppedByFromContent(clause, "agent")).toBeUndefined();
	expect(deriveStoppedByFromContent(`<task-id>agent</task-id></task-notification>${clause}`, "agent")).toBeUndefined();
	expect(deriveStoppedByFromContent("<task-id>agent</task-id><summary>cut", "agent")).toBeUndefined();
});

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
		block("agent", `Agent "work" stopped${PARENT_NOTE}`),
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
