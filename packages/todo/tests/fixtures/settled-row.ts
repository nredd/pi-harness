import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { commitState, setActiveRenderSession } from "../../src/state/store.ts";
import { registerTodoTool } from "./home-fixtures.ts";

/** Mount a legacy settled result without a valid snapshot in the real cached stock TUI row. */
export async function settledRow(action: "update" | "delete") {
	const ui = await createInteractiveHarness({
		allowedToolNames: ["todo"],
		extensionFactories: [
			(pi) => {
				let definition: ToolDefinition<any, any, any> | undefined;
				registerTodoTool({
					registerTool: (tool) => {
						definition = tool;
					},
				} as ExtensionAPI);
				if (!definition) throw new Error("todo tool missing");
				pi.registerTool({
					...definition,
					// Old/error results may lack a replayable task snapshot.
					async execute() {
						return { content: [{ type: "text", text: "legacy result" }], details: undefined };
					},
				});
			},
		],
	});
	try {
		const id = ui.harness.sessionManager.getSessionId();
		setActiveRenderSession(id);
		const change = (subject: string) =>
			commitState(id, {
				tasks: [{ id: 1, subject, status: "pending" }],
				nextId: 2,
			});
		change("original subject");
		ui.harness.setResponses([
			fauxAssistantMessage(fauxToolCall("todo", { action, id: 1 })),
			fauxAssistantMessage("done"),
		]);
		await ui.harness.session.prompt("render legacy row");
		await ui.settle();
		return { ui, change, screen: () => ui.viewport().join("\n") };
	} catch (error) {
		try {
			await ui.dispose();
		} catch (cleanup) {
			throw new AggregateError([error, cleanup], "Settled row setup failed and cleanup also failed", {
				cause: error,
			});
		}
		throw error;
	}
}
