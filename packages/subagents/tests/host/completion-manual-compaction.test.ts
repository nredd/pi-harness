import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { expect, it } from "vitest";
import { COMPLETION_ENTRY_TYPE, completionEntries } from "../../src/completion-entry.ts";
import { createSubagentsExtension } from "../../src/index.ts";

it("recovers a completion after manual compaction with the TUI open", async () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "earlier ".repeat(12000), timestamp: Date.now() });
	manager.appendMessage({ role: "user", content: "later ".repeat(50000), timestamp: Date.now() });
	const details = {
		id: "agent",
		description: "manual compact work",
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
	let done!: () => void;
	let fail!: (error: Error) => void;
	const compacted = new Promise<void>((resolve, reject) => {
		done = resolve;
		fail = reject;
	});
	const host = await createInteractiveHarness({
		sessionManager: manager,
		extensionFactories: [
			createSubagentsExtension(),
			(pi) => {
				pi.on("session_before_compact", () => ({
					compaction: { summary: "summary", firstKeptEntryId: notice, tokensBefore: 100 },
				}));
				pi.registerCommand("test-compact", {
					handler: async (_args, ctx) => ctx.compact({ onComplete: () => done(), onError: fail }),
				});
			},
		],
	});
	try {
		await host.submit("/test-compact");
		await compacted;
		await host.settle();
		expect(host.viewport().join("\n")).toContain("manual compact work");
		expect(
			manager
				.buildContextEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === COMPLETION_ENTRY_TYPE),
		).toHaveLength(1);
		expect(
			manager
				.buildContextEntries()
				.filter((entry) => entry.type === "custom_message" && entry.customType === "subagent-notification"),
		).toHaveLength(1);
		await host.harness.session.reload();
		expect(host.viewport().join("\n")).toContain("manual compact work");
		expect(
			manager
				.buildContextEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === COMPLETION_ENTRY_TYPE),
		).toHaveLength(1);
	} finally {
		await host.dispose();
	}
}, 15_000);

it("recovers after stock automatic threshold compaction with the TUI open", async () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "earlier ".repeat(20000), timestamp: Date.now() });
	manager.appendMessage({ role: "user", content: "later ".repeat(50000), timestamp: Date.now() });
	const details = {
		id: "agent",
		description: "automatic compact work",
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
	let reason = "";
	let completed!: () => void;
	const compacted = new Promise<void>((resolve) => {
		completed = resolve;
	});
	const host = await createInteractiveHarness({
		sessionManager: manager,
		extensionFactories: [
			createSubagentsExtension(),
			(pi) => {
				pi.on("session_before_compact", (event) => {
					reason = event.reason;
					return { compaction: { summary: "summary", firstKeptEntryId: notice, tokensBefore: 100 } };
				});
				pi.on("session_compact", () => completed());
			},
		],
	});
	host.harness.session.settingsManager.setCompactionEnabled(true);
	const response = fauxAssistantMessage("answer");
	response.usage.input = (host.harness.session.model?.contextWindow ?? 128000) - 1;
	host.harness.setResponses([() => response]);
	try {
		await host.submit("go");
		await compacted;
		await host.settle();
		expect(reason).toBe("threshold");
		expect(host.viewport().join("\n")).toContain("automatic compact work");
		expect(
			manager
				.buildContextEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === COMPLETION_ENTRY_TYPE),
		).toHaveLength(1);
		expect(
			manager
				.buildContextEntries()
				.filter((entry) => entry.type === "custom_message" && entry.customType === "subagent-notification"),
		).toHaveLength(1);
		await host.harness.session.reload();
		expect(host.viewport().join("\n")).toContain("automatic compact work");
		expect(
			manager
				.buildContextEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === COMPLETION_ENTRY_TYPE),
		).toHaveLength(1);
	} finally {
		await host.dispose();
	}
}, 15_000);
