import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { expect, it } from "vitest";
import { COMPLETION_ENTRY_TYPE, completionEntries } from "../../src/completion-entry.ts";
import { createSubagentsExtension } from "../../src/index.ts";

it("replays a compacted hidden completion exactly once in stock interactive mode", async () => {
	const manager = SessionManager.inMemory();
	const details = {
		id: "agent",
		description: "recovered work",
		status: "completed",
		toolUses: 0,
		turnCount: 0,
		totalTokens: 0,
		durationMs: 1,
		resultPreview: "done",
	};
	manager.appendCustomEntry(COMPLETION_ENTRY_TYPE, completionEntries("delivery", details)[0]);
	const notice = manager.appendCustomMessageEntry("subagent-notification", "done", false, {
		...details,
		presentationId: "delivery",
	});
	manager.appendCompaction("summary", notice, 100);
	const host = await createInteractiveHarness({
		sessionManager: manager,
		extensionFactories: [createSubagentsExtension()],
	});
	try {
		expect(host.viewport().join("\n")).toContain("recovered work");
		expect(
			manager
				.buildContextEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === COMPLETION_ENTRY_TYPE),
		).toHaveLength(1);
		await host.harness.session.reload();
		expect(host.viewport().join("\n")).toContain("recovered work");
		expect(
			manager
				.buildContextEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === COMPLETION_ENTRY_TYPE),
		).toHaveLength(1);
	} finally {
		await host.dispose();
	}
}, 15_000);

it("recovers a live boundary-draft compaction when the agent settles", async () => {
	const manager = SessionManager.inMemory();
	const details = {
		id: "agent",
		description: "boundary work",
		status: "completed",
		toolUses: 0,
		turnCount: 0,
		totalTokens: 0,
		durationMs: 1,
		resultPreview: "done",
	};
	manager.appendCustomEntry(COMPLETION_ENTRY_TYPE, completionEntries("delivery", details)[0]);
	const notice = manager.appendCustomMessageEntry("subagent-notification", "done", false, {
		...details,
		presentationId: "delivery",
	});
	const host = await createInteractiveHarness({
		sessionManager: manager,
		extensionFactories: [
			createSubagentsExtension(),
			(pi) => {
				pi.on("turn_end", () => ({ entries: [{ type: "compaction", summary: "summary", firstKeptEntryId: notice }] }));
			},
		],
	});
	host.harness.setResponses([() => fauxAssistantMessage("answer")]);
	try {
		await host.submit("go");
		expect(host.viewport().join("\n")).toContain("boundary work");
		expect(
			manager
				.buildContextEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === COMPLETION_ENTRY_TYPE),
		).toHaveLength(1);
		await host.harness.session.reload();
		expect(host.viewport().join("\n")).toContain("boundary work");
		expect(
			manager
				.buildContextEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === COMPLETION_ENTRY_TYPE),
		).toHaveLength(1);
	} finally {
		await host.dispose();
	}
}, 15_000);
