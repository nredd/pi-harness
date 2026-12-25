/** A real session that compacts in the middle of an approved plan's first run (#2026). */
import { join } from "node:path";
import { type ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { Type } from "typebox";
import { expect, test } from "vitest";
import { formatImplementationHandoff } from "../../src/message-transform.ts";
import planMode from "../../src/plan-mode.ts";

const PLAN = "# Synthetic approved plan\n\n- Step 1.";
const PUT_BACK = "[ACTIVE IMPLEMENTATION PLAN]";

test("the plan is put back behind the summary of a compaction in its first run, and stays until the next one", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("plan-compaction-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	manager.appendCustomEntry("plan-mode-state", {
		enabled: false,
		awaitingAction: false,
		activeImplementation: {
			id: "implementation",
			plan: PLAN,
			source: "plan_mode_complete",
			startedAt: 1,
			retention: "clear-after-first-run",
		},
	});
	let compactNext = false;
	/** Compact from `turn_end`, as `session-kit` does while a run goes on. */
	const compactor = (pi: ExtensionAPI) => {
		pi.registerTool({
			name: "work",
			label: "work",
			description: "Do a step",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "done" }], details: undefined }),
		});
		pi.on("turn_end", (event, ctx) => {
			if (!compactNext) return undefined;
			compactNext = false;
			const kept = ctx.sessionManager
				.getBranch()
				.filter((entry) => entry.type === "message" && entry.message.role === "assistant")
				.at(-1);
			return {
				entries: [
					...event.entries,
					{ type: "compaction", summary: "SYNTHETIC SUMMARY", firstKeptEntryId: kept?.id ?? "" },
				],
			};
		});
	};
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		allowedToolNames: ["work", "plan_mode_question", "plan_mode_complete"],
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) }), compactor],
	});
	try {
		const requests: string[][] = [];
		const reply = (content: Parameters<typeof fauxAssistantMessage>[0]) => (context: { messages: unknown[] }) => {
			// The system messages carry settings, not history.
			requests.push(
				context.messages
					.filter((message) => (message as { role: string }).role !== "system")
					.map((message) => JSON.stringify((message as { content: unknown }).content)),
			);
			return fauxAssistantMessage(content, Array.isArray(content) ? { stopReason: "toolUse" } : {});
		};
		const putBack = (request: string[]) => request.findIndex((message) => message.includes(PUT_BACK));
		const run = async (text: string, ...replies: Parameters<typeof fauxAssistantMessage>[0][]) => {
			host.harness.setResponses(replies.map(reply));
			await host.submit(text);
			await host.harness.session.waitForIdle();
			await host.settle();
		};

		compactNext = true;
		await run(formatImplementationHandoff(PLAN), [fauxToolCall("work", {})], "implemented");
		const [before, during] = requests as [string[], string[]];
		expect(putBack(before)).toBe(-1);
		// Behind the summary, ahead of what the compaction kept.
		expect(during[0]).toContain("SYNTHETIC SUMMARY");
		const at = putBack(during);
		expect(during[at]).toContain("Synthetic approved plan");
		expect(at).toBeLessThan(during.length - 1);

		// The run has finished, so the guarantee is over, and what was sent stays where it was.
		compactNext = true;
		await run("follow up", "noted");
		const after = requests[2] as string[];
		expect(after.slice(0, during.length)).toEqual(during);

		// A later compaction drops it for good.
		await run("go on", "gone");
		expect(putBack(requests[3] as string[])).toBe(-1);
	} finally {
		await host.dispose();
	}
});
