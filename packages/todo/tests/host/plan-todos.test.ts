/** Approved plan/todo lifecycle through the real Gitlinked pair and core settlement/storage. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { toolCall } from "@nredd/pi-test-lib/faux";
import type { Harness } from "@nredd/pi-test-lib/harness";
import {
	createTestUiContext,
	fauxAssistantMessage,
	type fauxToolCall,
	getMessageText,
} from "@nredd/pi-test-lib/harness";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { isolateStackHome, loadFork, startStack } from "../../../subagents/tests/host/support.ts";

const PLAN =
	"# Ship widgets\n\n## Work\n- Add the `alpha` module\n- Wire `beta` into the CLI\n\n## Verification\n- `make test` passes\n";
const PLAN_ROWS = [
	"[pending] #1 Add the `alpha` module [plan: Work]",
	"[pending] #2 Wire `beta` into the CLI [plan: Work]",
	"[pending] #3 `make test` passes [plan: Verification]",
];
const REPLACEMENT_PLAN =
	"# Ship widgets v2\n\n## Work\n- Replace `alpha` with `gamma`\n\n## Verification\n- `make verify-fast` passes\n";
const REPROPOSAL_CONFIRMATION = {
	mode: "reproposal_confirmation",
	questions: [
		{
			id: "confirm",
			header: "Confirm",
			question: "Re-propose the revised plan?",
			options: [
				{ label: "Anything", description: "The tool replaces this option." },
				{ label: "Else", description: "The tool replaces this option too." },
			],
		},
	],
};
const EVIDENCE = "uv run pytest tests/test_alpha.py: 3 passed";
const BATCH_EVIDENCE = "make verify-fast: 42 passed";
const DEFER_REASON = "Blocked on the upstream CLI API.";
const PREMATURE_DONE = "All done!";
const REMINDER_TYPE = "rpiv-todo-plan-reminder";
const REMINDER_MARKER = "[rpiv-todo] Plan items were still open when this run tried to finish.";

/** Only this runner's replies, not assistant messages restored from earlier runs. */
function getAssistantTexts(h: Harness): string[] {
	return h
		.eventsOfType("message_end")
		.filter((event) => event.message.role === "assistant")
		.map((event) => getMessageText(event.message));
}

type Step = Parameters<Harness["setResponses"]>[0][number];
const echoLast: Step = (ctx) => fauxAssistantMessage(`ECHO ${getMessageText(ctx.messages.at(-1))}`);

interface Outcome {
	args: Record<string, unknown>;
	isError: boolean;
	text: string;
}

/** Pair each settled result with the arguments actually emitted by the model. */
function outcomes(h: Harness, name: string): Outcome[] {
	const args = new Map<string, Record<string, unknown>>();
	for (const event of h.eventsOfType("tool_execution_start")) {
		if (event.toolName === name) args.set(event.toolCallId, event.args);
	}
	return h
		.eventsOfType("tool_execution_end")
		.filter((event) => event.toolName === name)
		.map((event) => ({
			args: args.get(event.toolCallId) ?? {},
			isError: event.isError,
			text: getMessageText(event.result),
		}));
}

/** Assert one particular call, rather than silently accepting the wrong number of results. */
function only(items: Outcome[]): Outcome {
	expect(items).toHaveLength(1);
	const result = items[0];
	if (!result) throw new Error("Missing tool outcome");
	return result;
}

describe("approved plan todos in one real session", () => {
	let root: string;
	let work: string;
	let factories: ExtensionFactory[];
	const live = new Set<Harness>();
	let home: Awaited<ReturnType<typeof isolateStackHome>>;
	let serial = 0;

	beforeAll(async () => {
		home = await isolateStackHome();
		root = home.root;
		factories = [await loadFork("pi-plan-mode"), await loadFork("rpiv-todo")];
	});
	afterAll(async () => {
		await home.cleanup();
	});
	afterEach(async () => {
		for (const h of live) await close(h);
	});

	/** End extension resources before disposing the session; the persisted file stays caller-owned. */
	async function close(h: Harness): Promise<void> {
		await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		h.cleanup();
		live.delete(h);
	}

	/** A file-backed session, or a fresh extension runner reopened on exactly that file. */
	async function open(file?: string, selections: (string | undefined)[] = []) {
		work = file ? work : join(root, `work-${++serial}`);
		const notifications: string[] = [];
		const offered: { title: string; options: string[] }[] = [];
		const ui = createTestUiContext({
			select: async (title, options) => {
				offered.push({ title, options });
				const choice = selections.shift();
				if (choice !== undefined) {
					const actual = options.find((option) => option === choice || option.startsWith(`${choice} `));
					if (!actual) throw new Error(`Choice '${choice}' not offered in ${JSON.stringify(options)}`);
					return actual;
				}
				return undefined;
			},
			confirm: async () => false,
			notify: (message) => notifications.push(message),
		});
		const h = await startStack({
			cwd: work,
			factories,
			mode: "rpc",
			ui,
			sessionManager: file ? SessionManager.open(file) : SessionManager.create(work, join(root, "sessions")),
			settings: { compaction: { enabled: false } },
		});
		live.add(h);
		return { h, notifications, offered };
	}

	/** Await both the prompt and any turn queued by the real approval chooser. */
	async function turn(h: Harness, steps: Step[], prompt = "go"): Promise<void> {
		h.setResponses(steps);
		await h.session.prompt(prompt);
		await h.session.waitForIdle();
		expect(h.getPendingResponseCount(), JSON.stringify({ texts: getAssistantTexts(h) })).toBe(0);
		expect(
			h.eventsOfType("message_end").filter((e) => e.message.role === "assistant" && e.message.stopReason === "error"),
		).toEqual([]);
	}

	/** Approve with the RPC chooser's canonical Implement here action. */
	async function approved(
		implementation: Step[] = [fauxAssistantMessage("Start the original implementation."), echoLast],
	) {
		const result = await open(undefined, ["Implement here"]);
		await result.h.session.prompt("/plan start");
		await turn(result.h, [toolCall("plan_mode_complete", { plan: PLAN }), ...implementation], "make the original plan");
		expect(only(outcomes(result.h, "plan_mode_complete")).isError).toBe(false);
		return result;
	}

	it("approval seeds verbatim bullets before any todo call", async () => {
		const { h } = await approved();
		await turn(h, [toolCall("todo", { action: "list" }), fauxAssistantMessage("Listed"), echoLast]);
		const listed = only(outcomes(h, "todo"));
		expect(listed.args).toEqual({ action: "list" });
		expect(listed.text.split("\n")).toEqual(["Plan: Ship widgets -- 3/3 plan items open", ...PLAN_ROWS]);
	});

	it("open approved work reminds once at settlement", async () => {
		const { h } = await approved([
			toolCall("todo", { action: "list" }),
			toolCall("todo", { action: "update", id: 1, status: "completed" }),
			toolCall("todo", { action: "update", id: 1, status: "completed", evidence: EVIDENCE }),
			fauxAssistantMessage(PREMATURE_DONE),
			echoLast,
		]);
		const texts = getAssistantTexts(h);
		expect(texts).toContain(PREMATURE_DONE);
		const after = texts.slice(texts.indexOf(PREMATURE_DONE) + 1);
		expect(after).toHaveLength(1);
		const reminder = after[0] ?? "";
		expect(reminder.startsWith("ECHO Plan check:")).toBe(true);
		expect(reminder).toContain('the approved plan "Ship widgets" still has 2/3 items open');
		expect(reminder).toContain("Do not tell the user the work is done.");
		expect(reminder).toContain("- #2 [Work] Wire `beta` into the CLI");
		expect(reminder).toContain("- #3 [Verification] `make test` passes");
		expect(reminder).not.toContain("#1 ");
		const file = sessionFile(h);
		await close(h);
		const entries = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line): Record<string, unknown> => JSON.parse(line));
		const markers = entries.filter((entry) => entry.customType === REMINDER_TYPE);
		expect(markers).toHaveLength(1);
		expect(markers[0]).toMatchObject({ content: REMINDER_MARKER, display: false });
	});

	it("approved work closes in one evidenced batch", async () => {
		const ops: Parameters<typeof fauxToolCall>[1][] = [
			{ action: "update", id: 1, status: "completed", evidence: BATCH_EVIDENCE },
			{ action: "update", id: 2, status: "deferred", reason: DEFER_REASON },
			{ action: "update", id: 3, status: "completed", evidence: BATCH_EVIDENCE },
		];
		const { h } = await approved([
			toolCall("todo", { ops }),
			toolCall("todo", { action: "list" }),
			fauxAssistantMessage("Closed"),
		]);
		const [batch, listed] = outcomes(h, "todo");
		expect(outcomes(h, "todo")).toHaveLength(2);
		expect(batch?.args).toEqual({ ops });
		expect(batch?.isError).toBe(false);
		expect(listed?.args).toEqual({ action: "list" });
		expect(listed?.text.split("\n")).toEqual([
			"Plan: Ship widgets -- 0/3 plan items open",
			"[completed] #1 Add the `alpha` module [plan: Work]",
			`    evidence: ${BATCH_EVIDENCE}`,
			"[deferred] #2 Wire `beta` into the CLI [plan: Work]",
			`    deferred: ${DEFER_REASON}`,
			"[completed] #3 `make test` passes [plan: Verification]",
			`    evidence: ${BATCH_EVIDENCE}`,
		]);
		const file = sessionFile(h);
		await close(h);
		const resumed = await open(file);
		await resumed.h.session.prompt("/todos");
		expect(resumed.notifications).toHaveLength(1);
		const message = resumed.notifications[0] ?? "";
		expect(message.split("\n")[0]).toBe("2 done, 1 deferred");
		expect(message).not.toContain("Pending");
		expect(message).not.toContain("In Progress");
		expect(listed?.text.split("\n")[0]).toBe("Plan: Ship widgets -- 0/3 plan items open");
		await turn(resumed.h, [toolCall("todo", { action: "list" }), fauxAssistantMessage("Restored")]);
		expect(only(outcomes(resumed.h, "todo")).text).toBe(listed?.text);
	});

	it("declined replacement preserves old work", async () => {
		const initial = await approved();
		const file = sessionFile(initial.h);
		await close(initial.h);
		const { h, offered } = await open(file, ["Stay in Plan mode", undefined]);
		await h.session.prompt("/plan start");
		await turn(h, [toolCall("plan_mode_complete", { plan: REPLACEMENT_PLAN })], "draft a replacement");
		await turn(
			h,
			[
				toolCall("plan_mode_question", REPROPOSAL_CONFIRMATION),
				toolCall("plan_mode_complete", { plan: REPLACEMENT_PLAN }),
				fauxAssistantMessage("Awaiting permission"),
			],
			"no, keep working on the old plan",
		);
		const question = only(outcomes(h, "plan_mode_question"));
		expect(question.args).toEqual(REPROPOSAL_CONFIRMATION);
		expect(question.text).toContain('"mode": "reproposal_confirmation"');
		expect(question.text).toContain('"reason": "cancelled"');
		expect(offered.at(-1)?.options[0]).toContain("Re-propose now");
		expect(offered.at(-1)?.options[1]).toContain("Not yet");
		expect(outcomes(h, "plan_mode_complete").map((item) => item.isError)).toEqual([false, true]);
		await close(h);
		const remaining = await open(file);
		await remaining.h.session.prompt("/plan exit");
		await turn(
			remaining.h,
			[toolCall("todo", { action: "list" }), fauxAssistantMessage("Listed"), echoLast],
			"list the remaining work",
		);
		expect(only(outcomes(remaining.h, "todo")).text.split("\n")).toEqual([
			"Plan: Ship widgets -- 3/3 plan items open",
			...PLAN_ROWS,
		]);
	});

	/** File-backed storage must really have a reopenable path. */
	function sessionFile(h: Harness): string {
		const file = h.sessionManager.getSessionFile();
		if (!file) throw new Error("Expected file-backed session");
		return file;
	}
});
