import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/compat";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import steps from "../../src/index.ts";

type Req = { messages: unknown[]; systemPrompt?: string; toolNames: string[] };
const text = (value: unknown) => JSON.stringify(value);

async function open(root: string, manager: SessionManager, extra: ((pi: never) => void)[] = []) {
	return createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		initialActiveToolNames: ["update_steps"],
		allowedToolNames: ["update_steps"],
		extensionFactories: [steps, ...(extra as never[])],
	});
}

test("real todo extension: tool row, state entry, settle reminder, /steps, reload, error", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("sa-todo-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await open(root, manager);
	const requests: Req[] = [];
	const record =
		(message: ReturnType<typeof fauxAssistantMessage>) => (context: { messages: Message[]; systemPrompt?: string }) => {
			requests.push({
				messages: structuredClone(context.messages),
				systemPrompt: context.systemPrompt,
				toolNames: getCurrentTools(context.messages).map((t) => t.name),
			});
			return message;
		};
	try {
		// Empty /steps: no state, no claimant -> notify only.
		await host.submit("/steps");
		expect(host.viewport().join("\n")).toContain("No active steps.");

		host.harness.setResponses([
			record(
				fauxAssistantMessage([
					fauxToolCall("update_steps", {
						steps: [
							{ title: "alpha-step", status: "in_progress" },
							{ title: "beta-step", status: "pending" },
						],
					}),
				]),
			),
			// After the tool result the model stops while a step is in_progress -> settle reminder continues the turn.
			record(fauxAssistantMessage("first-stop")),
			record(fauxAssistantMessage("second-stop")),
		]);
		await host.submit("plan-it");
		const screen = host.viewport().join("\n");
		expect(screen).toContain("alpha-step");
		expect(screen).toContain("first-stop");
		expect(screen).toContain("second-stop");
		// (a) hidden settle reminder is not a transcript row.
		expect(screen).not.toContain("still marked");
		// (d) the third request carried the expanded settle reminder, and tool is in the tool list.
		expect(requests).toHaveLength(3);
		expect(requests[0]?.toolNames).toContain("update_steps");
		expect(text(requests[0])).toContain("update_steps");
		// (d) system prompt: the tool contributes a snippet/guidelines; no steps state or reminder is injected there
		const system = host.harness.session.systemPrompt;
		expect(system).toContain("update_steps");
		expect(system).not.toContain("alpha-step");
		expect(system).not.toContain("still marked");
		expect(text(requests[1])).not.toContain("still marked");
		expect(text(requests[2])).toContain("These steps are still marked");
		// state entries are not messages: never in the request
		expect(text(requests[2])).not.toContain("pi-steps-state");
		expect(text(requests[2])).toContain("alpha-step");
		// (c) session JSONL: state entry + hidden custom message (display:false) both persisted.
		const file = manager.getSessionFile() as string;
		const persisted = readFileSync(file, "utf8");
		expect(persisted).toContain('"customType":"pi-steps-state"');
		expect(persisted).toContain('"customType":"pi-steps-settle-reminder"');
		expect(persisted).toContain('"display":false');
		// persisted reminder holds the short marker, not the expanded text
		expect(persisted).not.toContain("These steps are still marked");

		// An unclaimed multiline checklist opens in the stock editor.
		await host.submit("/steps");
		expect(host.viewport().join("\n")).toContain("beta-step");
		host.input("\x1b");
		await host.settle();
		await host.submit("/todos");
		expect(host.viewport().join("\n")).toContain("beta-step");
		host.input("\x1b");
		await host.settle();

		// Error path: too many steps -> error result row, no state entry added.
		const before = persisted.split("pi-steps-state").length;
		host.harness.setResponses([
			record(
				fauxAssistantMessage([
					fauxToolCall("update_steps", {
						steps: Array.from({ length: 13 }, (_, i) => ({ title: `s${i}`, status: "pending" })),
					}),
				]),
			),
			record(fauxAssistantMessage("after-error")),
		]);
		await host.submit("overflow");
		expect(readFileSync(file, "utf8").split("pi-steps-state").length).toBe(before);

		// Resize keeps rows; reload replays state from the branch.
		host.resize(60, 20);
		await host.settle();
		await host.harness.session.reload();
		await host.submit("/steps");
		expect(host.viewport().join("\n")).toContain("alpha-step");
	} finally {
		await host.dispose();
	}
});
