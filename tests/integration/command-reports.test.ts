/**
 * #1930: every extension command is classified, and reports use their expected channel without a session message.
 * Each owning package checks that its reports stay out of the next provider request.
 */
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { runStockPrint, runStockRpc, type StockRpcOutput } from "@nredd/pi-test-lib/stock-rpc";
import { expect, type TestContext, test } from "vitest";
import { loadCheckout } from "./checkout.ts";

const PLAN = "# Synthetic saved plan\n\n- Inspect the result.";

interface ReportCase {
	command: string;
	/** Text identifying the report: a `notify` request in RPC mode, plain stderr in print and JSON modes. */
	text: string;
}

type Classification =
	| { kind: "report"; cases: ReportCase[] }
	/** Sends its result to the model on purpose. */
	| { kind: "model-facing" }
	/** Makes its own provider request outside the session. */
	| { kind: "side-request" };

const report = (...cases: [command: string, text: string][]): Classification => ({
	kind: "report",
	cases: cases.map(([command, text]) => ({ command, text })),
});

/** A new extension command must be added here. `goal`, `loop` and `plan` also have routes that prompt the model. */
const COMMANDS: Record<string, Classification> = {
	agents: report(
		["/agents roster", '{"agents":[{"id":"root:'],
		["/agents audit", '{"events":[{"version":1'],
		["/agents propose-tiers", "Registered router profiles:"],
	),
	btw: { kind: "side-request" },
	"compact-tools": report(
		["/compact-tools show", "pi-compact-tools · grouping"],
		["/compact-tools nope", "Usage: /compact-tools"],
	),
	"computer-use": report(["/computer-use", "pi-computer-use configuration"]),
	context: report(
		["/context", "No reply yet"],
		["/context --json", '{"version":1,"source":"live"'],
		["/context x", 'No agent "x" with a saved session'],
		["/context --x", "usage: /context"],
	),
	curator: report(["/curator off", "Curator disabled"]),
	deferred: report(["/deferred status", "deferred on | all="], ["/deferred nope", "usage: /deferred"]),
	diff: report(["/diff", "/diff: cannot run git"], ["/diff a b", "usage: /diff [ref]"]),
	goal: report(["/goal status", "no goal. /goal <objective>"], ["/goal resume", "no goal to resume"]),
	"google-account": report(["/google-account", "browser cookie access is disabled"]),
	handoff: { kind: "model-facing" },
	loop: report(["/loop list", "no loops"], ["/loop nope", "usage: /loop"]),
	memory: report(
		["/memory", "pi-memory journal:"],
		["/memory status", "pi-memory journal:"],
		["/memory entries", "MEMORY.md has no active entries."],
		["/memory nope", "Usage: /memory"],
	),
	mon: report(["/mon", "/mon requires an interactive terminal"]),
	monitor: report(["/monitor list", "no monitors"], ["/monitor bogus", "usage: /monitor"]),
	"orchestrator-watchdog": report(["/orchestrator-watchdog", "no orchestrator assignment"]),
	plan: report(
		["/plan show", "**Saved Plan**\n\n# Synthetic saved plan"],
		["/plan finalize", "Plan mode is not active."],
		["/plan export exported.md", "Plan exported to "],
	),
	router: report(
		["/router explain synthetic", "Cached fresh-dispatch forecast router/synthetic"],
		["/router status", "router/synthetic (ordered)"],
		["/router nope", 'unknown action "nope"'],
	),
	search: report(["/search", "No stored search results"]),
	stats: report(["/stats", "/stats: no usage recorded yet"], ["/stats x", "usage: /stats"]),
	steps: report(["/steps", "No active steps."]),
	tasks: report(["/tasks", "No tasks."], ["/tasks stop", "usage: /tasks stop <id>"]),
	todos: report(["/todos", "No active steps."]),
	websearch: { kind: "model-facing" },
};
const CASES = Object.values(COMMANDS).flatMap((entry) => (entry.kind === "report" ? entry.cases : []));
/** `/plan` answers that change the mode, in order. Entering and leaving publish the mode contract as a message. */
const PLAN_WORKFLOW: ReportCase[] = [
	{ command: "/plan exit", text: "Saved plan cleared." },
	{ command: "/plan implement", text: "No completed plan is available to implement." },
	{ command: "/plan start", text: "Plan mode enabled. I will explore" },
	{ command: "/plan start", text: "Plan mode is already active." },
	{ command: "/plan off", text: "Plan mode disabled." },
	{ command: "/plan auto", text: "Auto Plan mode enabled." },
	{ command: "/plan auto", text: "Auto Plan mode is already active." },
];

/** One session with every checkout extension and a saved plan for `/plan show`. */
async function createStack(onTestFinished: TestContext["onTestFinished"]) {
	const { loader, createSession } = await loadCheckout(onTestFinished, {
		"subscription-router.json": {
			profiles: { synthetic: { chain: [{ model: "synthetic-provider/synthetic-model" }] } },
		},
		// Pinned as in the preset: without these two, `/plan start` refuses.
		"deferred-tools.json": { alwaysActive: ["plan_mode_question", "plan_mode_complete"] },
	});
	expect(loader.getExtensions().errors).toEqual([]);
	const manager = SessionManager.inMemory();
	manager.appendCustomEntry("plan-mode-state", {
		enabled: false,
		awaitingAction: false,
		savedPlan: { plan: PLAN, source: "plan_mode_complete" },
	});
	const session = await createSession(manager);
	onTestFinished(async () => {
		try {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		} finally {
			session.dispose();
		}
	});
	return { session, manager };
}

/** Reports leave no user, assistant or custom message in the session. */
function expectNoMessages(manager: SessionManager) {
	const messages = manager.getBranch().filter(({ type }) => type === "message" || type === "custom_message");
	expect(messages).toEqual([]);
}

/** One RPC prompt per case, settled by its `notify` request. */
function rpcSteps(cases: ReportCase[]) {
	return cases.map(({ command, text }, index) => {
		// `/steps` and `/todos` report the same text, so each needs its own notification.
		const expected = cases.slice(0, index + 1).filter((item) => item.text === text).length;
		return {
			message: command,
			settled: (o: Readonly<StockRpcOutput>) =>
				o.uiRequests.filter(({ method, message }) => method === "notify" && message?.includes(text)).length >= expected,
		};
	});
}

test("RPC mode: every command is classified and reports are notifications only", async ({ onTestFinished }) => {
	const { session, manager } = await createStack(onTestFinished);
	const output = await runStockRpc(session, [
		{
			type: "get_commands",
			settled: (o) => o.lines.some((line) => line.command === "get_commands"),
		},
		...rpcSteps(CASES),
	]);
	const response = output.lines.find((line) => line.command === "get_commands") as {
		data: { commands: { name: string; source: string }[] };
	};
	const names = response.data.commands.filter(({ source }) => source === "extension").map(({ name }) => name);
	expect(names.sort(), "classify every extension command in COMMANDS").toEqual(Object.keys(COMMANDS).sort());
	expectNoMessages(manager);
});

for (const mode of ["text", "json"] as const) {
	test(`${mode} mode: reports reach stderr only`, async ({ onTestFinished }) => {
		const { session, manager } = await createStack(onTestFinished);
		const { exitCode, stdout, stderr } = await runStockPrint(session, {
			mode,
			messages: CASES.map(({ command }) => command),
		});
		expect(exitCode).toBe(0);
		for (const { command, text } of CASES) {
			expect(stderr, command).toContain(text);
			expect(stdout, command).not.toContain(JSON.stringify(text).slice(1, -1));
		}
		expectNoMessages(manager);
	});
}

test("RPC mode: /plan answers are notifications", async ({ onTestFinished }) => {
	const { session } = await createStack(onTestFinished);
	const { stderr } = await runStockRpc(session, rpcSteps(PLAN_WORKFLOW));
	expect(stderr).toBe("");
});

for (const mode of ["text", "json"] as const) {
	test(`${mode} mode: /plan answers reach stderr only`, async ({ onTestFinished }) => {
		const { session } = await createStack(onTestFinished);
		const { exitCode, stdout, stderr } = await runStockPrint(session, {
			mode,
			messages: PLAN_WORKFLOW.map(({ command }) => command),
		});
		expect(exitCode).toBe(0);
		for (const { command, text } of PLAN_WORKFLOW) {
			expect(stderr, command).toContain(text);
			expect(stdout, command).not.toContain(text);
		}
	});
}
