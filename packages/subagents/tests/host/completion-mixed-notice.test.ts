import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { expect, it } from "vitest";
import { COMPLETION_ENTRY_TYPE, completionEntries } from "../../src/completion-entry.ts";
import { createSubagentsExtension } from "../../src/index.ts";

const completion = (id: string, description: string) => ({
	id,
	description,
	status: "completed",
	toolUses: 0,
	turnCount: 0,
	totalTokens: 0,
	durationMs: 1,
	resultPreview: "done",
});

it("keeps both completions of a shared visible notice when a boundary draft drops the routed entry", async () => {
	const manager = SessionManager.inMemory();
	const launch = fauxToolCall(
		"Agent",
		{ prompt: "x", description: "alpha work", subagent_type: "general-purpose", run_in_background: true },
		{ id: "launch" },
	);
	manager.appendMessage({ role: "user", content: "start", timestamp: 1 });
	manager.appendMessage(fauxAssistantMessage([launch], { stopReason: "toolUse" }));
	manager.appendMessage({
		role: "toolResult",
		toolCallId: "launch",
		toolName: "Agent",
		content: [{ type: "text", text: "started" }],
		details: {
			agentId: "routed",
			status: "background",
			displayName: "Agent",
			description: "alpha work",
			subagentType: "general-purpose",
			toolUses: 0,
			tokens: "",
			durationMs: 0,
		},
		isError: false,
		timestamp: 2,
	});
	const details = { ...completion("routed", "alpha work"), others: [completion("unrouted", "beta work")] };
	const [routed] = completionEntries("delivery", details, undefined, (id) => (id === "routed" ? "launch" : undefined));
	manager.appendCustomEntry(COMPLETION_ENTRY_TYPE, routed);
	const notice = manager.appendCustomMessageEntry("subagent-notification", "done", true, {
		...details,
		presentationId: "delivery",
	});
	const host = await createInteractiveHarness({
		sessionManager: manager,
		initialActiveToolNames: ["Agent"],
		extensionFactories: [
			createSubagentsExtension(),
			(pi) => {
				pi.on("turn_end", () => ({ entries: [{ type: "compaction", summary: "summary", firstKeptEntryId: notice }] }));
			},
		],
	});
	host.harness.setResponses([() => fauxAssistantMessage("answer")]);
	const occurrences = (text: string) => host.viewport().join("\n").split(text).length - 1;
	const retainedEntries = () =>
		manager
			.buildContextEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === COMPLETION_ENTRY_TYPE);
	try {
		// The launch row absorbs the routed completion, so the notice paints only the other one.
		expect([occurrences("alpha work"), occurrences("beta work")], host.viewport().join("\n")).toEqual([1, 1]);
		await host.submit("go");
		expect(retainedEntries()).toEqual([]);
		expect([occurrences("alpha work"), occurrences("beta work")], host.viewport().join("\n")).toEqual([1, 1]);
		await host.harness.session.reload();
		await host.settle();
		expect(retainedEntries()).toEqual([]);
		expect([occurrences("alpha work"), occurrences("beta work")], host.viewport().join("\n")).toEqual([1, 1]);
	} finally {
		await host.dispose();
	}
}, 15_000);
