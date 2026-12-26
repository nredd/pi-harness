/**
 * nested-background-wake-e2e.test.ts — a delegated worker runs its own review in the
 * background (#1490), through the real stack: real pi loader + real extension + real
 * runAgent + real child sessions, on a faux model.
 *
 * The worker spawns a background code-reviewer, ends its turn while the reviewer is still
 * running, is woken with the reviewer's result and transcript path, reads that transcript,
 * and only then hands back. The top-level session never sees the reviewer: the wake goes
 * to the reviewer's parent, the worker. Faux, not live, for the reasons in
 * `nested-delegation-e2e.test.ts`.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Context, fauxToolCall } from "@earendil-works/pi-ai";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { registerAgents } from "../../src/agent-types.ts";
import { BACKGROUND_WAKE_HEADER } from "../../src/background-wake.ts";
import { loadCustomAgents } from "../../src/custom-agents.ts";
import { encodeCwd, transcriptRoot } from "../../src/output-file.ts";
import { resetBudgetForTests } from "../../src/process-budget.ts";
import {
	agentCall,
	conversationText,
	type FauxReply,
	messageText,
	type PrintModeRun,
	runPrintMode,
	fauxToolResults as toolResults,
} from "../fixtures/print-mode-runner.ts";

vi.setConfig({ testTimeout: 30_000 });

const REVIEW_MARKER = "REVIEWER-FINDINGS-NONE-7f3a";
const WORKER_PROMPT = "Run the whole review loop yourself.";
const REVIEW_PROMPT = "Review the exact HEAD.";

function firstUserText(context: Context): string {
	const first = context.messages.find((m) => m.role === "user");
	return first ? messageText(first) : "";
}

/** The user-role wake messages a session received, newest last. */
function wakes(context: Context): string[] {
	return context.messages
		.filter((m) => m.role === "user")
		.map(messageText)
		.filter((t) => t.startsWith(BACKGROUND_WAKE_HEADER));
}

function writeAgents(cwd: string): void {
	const dir = join(cwd, ".pi", "agents");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "general-purpose.md"),
		"---\nname: general-purpose\ndescription: Delegated worker\ntools: read\nextensions: false\nallowed_subagents: code-reviewer\n---\nWork independently.\n",
	);
	writeFileSync(
		join(dir, "code-reviewer.md"),
		"---\nname: code-reviewer\ndescription: Read-only reviewer\ntools: read\nextensions: false\n---\nReview.\n",
	);
}

describe("nested background wake e2e (real pi-mono, faux model)", () => {
	let run: PrintModeRun | undefined;

	afterEach(async () => {
		await run?.dispose();
		run = undefined;
		resetBudgetForTests();
	});

	it("returns a nested background request inline when the root is in print mode", async () => {
		const cwd = makeTestTempDir("nested-bg-print-", onTestFinished);
		writeAgents(cwd);
		run = await runPrintMode({
			cwd,
			live: false,
			stockMode: "text",
			prompt: "Delegate the review loop.",
			respond: (ctx) => {
				const first = firstUserText(ctx);
				if (first.includes(REVIEW_PROMPT)) return REVIEW_MARKER;
				const result = toolResults(ctx, "Agent")[0];
				if (result) return result;
				return first.includes(WORKER_PROMPT)
					? agentCall({
							subagent_type: "code-reviewer",
							description: "review",
							prompt: REVIEW_PROMPT,
							run_in_background: true,
						})
					: agentCall({ description: "ship it", prompt: WORKER_PROMPT, run_in_background: true });
			},
		});
		expect(run.exitCode).toBe(0);
		expect(run.stdout).toContain(REVIEW_MARKER);
		expect(run.stdout).not.toContain("started in background");
	});

	it("a general-purpose worker spawns a background code-reviewer, is woken with its transcript path, and reads it", async () => {
		const cwd = makeTestTempDir("nested-bg-wake-", onTestFinished);
		writeAgents(cwd);
		const cwdRoot = join(transcriptRoot(), encodeCwd(cwd));
		onTestFinished(() => rmSync(cwdRoot, { recursive: true, force: true }));

		/** What the worker saw when it decided each step, for the assertions below. */
		let launchText: string | undefined;
		let readPath: string | undefined;
		/** The worker's own history at its last turn: did it end a turn before the wake arrived? */
		let waitedThenWoken = false;
		let wakeText = "";

		const respond = (context: Context): FauxReply => {
			const first = firstUserText(context);

			if (first.includes(REVIEW_PROMPT)) return `No findings. ${REVIEW_MARKER}`;

			if (first.includes(WORKER_PROMPT)) {
				const launched = toolResults(context, "Agent");
				const woken = wakes(context);
				const read = toolResults(context, "read");
				if (launched.length === 0) {
					return agentCall({
						subagent_type: "code-reviewer",
						description: "standards review",
						prompt: REVIEW_PROMPT,
						run_in_background: true,
					});
				}
				if (woken.length === 0) {
					launchText = launched[0];
					return "Reviewer started in the background; waiting for its completion notice.";
				}
				if (read.length === 0) {
					readPath = /^Output file: (.+)$/m.exec(woken[0]!)?.[1];
					return fauxToolCall("read", { path: readPath ?? "missing-output-file" });
				}
				const texts = context.messages.map(messageText);
				waitedThenWoken =
					texts.findIndex((t) => t.includes("waiting for its completion notice")) <
					texts.findIndex((t) => t.startsWith(BACKGROUND_WAKE_HEADER));
				wakeText = woken[0]!;
				const reconciled = read[0]!.includes(REVIEW_MARKER);
				return `worker reconciled=${reconciled}`;
			}

			// Top-level parent: one foreground delegation, then echo what came back.
			const results = toolResults(context, "Agent");
			if (results.length > 0) return `parent saw: ${results[0]}`;
			return agentCall({
				subagent_type: "general-purpose",
				description: "ship it",
				prompt: WORKER_PROMPT,
				run_in_background: false,
			});
		};

		run = await runPrintMode({
			prompt: "Delegate the review loop.",
			cwd,
			respond,
			live: false,
			maxModelCalls: 24,
			beforeRun: () => {
				registerAgents(loadCustomAgents(cwd));
			},
		});

		// The background spawn was accepted, not refused, and named the transcript up front.
		expect(launchText).toContain("started in background");
		expect(launchText).toMatch(/^Output file: .+\.output$/m);
		// The worker ended a turn to wait, and its run stayed open until the wake arrived.
		expect(waitedThenWoken).toBe(true);
		// The wake named the reviewer's transcript, and that file holds the reviewer's own turn.
		expect(readPath).toBeDefined();
		expect(readPath!.startsWith(cwdRoot)).toBe(true);
		expect(readFileSync(readPath!, "utf-8")).toContain(REVIEW_MARKER);
		// The worker's final answer, after the wake, is what the parent got.
		expect(run.responseText).toContain("worker reconciled=true");

		// The wake went to the worker, never to the top-level session.
		expect(conversationText(run.parentSession)).not.toContain(BACKGROUND_WAKE_HEADER);
		// One wake, naming the reviewer that finished and the agent ID the launch returned.
		const reviewerId = /^Agent ID: (.+)$/m.exec(launchText!)?.[1];
		expect(wakeText).toContain(
			`Agent ID: ${reviewerId}\nType: code-reviewer\nDescription: standards review\nStatus: completed`,
		);
		expect(wakeText).toContain(REVIEW_MARKER);
	});
});
