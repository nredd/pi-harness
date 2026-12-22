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
	/** Text identifying the report. RPC mode must deliver it as a `notify` request. */
	text: string;
	/** What print and JSON modes do: write `text` to stderr, or not show it (existing notify-only commands). */
	headless: "stderr" | "silent";
}

type Classification =
	| { kind: "report"; cases: ReportCase[] }
	/** Sends its result to the model on purpose. */
	| { kind: "model-facing" }
	/** Makes its own provider request outside the session. */
	| { kind: "side-request" };

const report = (command: string, text: string, headless: ReportCase["headless"] = "stderr"): Classification => ({
	kind: "report",
	cases: [{ command, text, headless }],
});

/** A new extension command must be added here. `goal`, `loop` and `plan` also have routes that prompt the model. */
const COMMANDS: Record<string, Classification> = {
	agents: {
		kind: "report",
		cases: [
			{ command: "/agents roster", text: '{"agents":[{"id":"root:', headless: "stderr" },
			{ command: "/agents audit", text: '{"events":[{"version":1', headless: "stderr" },
		],
	},
	btw: { kind: "side-request" },
	"compact-tools": report("/compact-tools show", "pi-compact-tools · grouping", "silent"),
	"computer-use": report("/computer-use", "pi-computer-use configuration", "silent"),
	curator: report("/curator off", "Curator disabled"),
	deferred: report("/deferred status", "deferred on | all=", "silent"),
	diff: report("/diff", "/diff: cannot run git"),
	goal: report("/goal status", "no goal. /goal <objective>"),
	"google-account": report("/google-account", "browser cookie access is disabled"),
	handoff: { kind: "model-facing" },
	loop: report("/loop list", "no loops"),
	memory: report("/memory status", "pi-memory journal:", "silent"),
	mon: report("/mon", "/mon requires an interactive terminal", "silent"),
	monitor: report("/monitor list", "no monitors"),
	"orchestrator-watchdog": report("/orchestrator-watchdog", "no orchestrator assignment", "silent"),
	plan: report("/plan show", "**Saved Plan**\n\n# Synthetic saved plan"),
	router: report("/router explain synthetic", "Cached fresh-dispatch forecast router/synthetic", "silent"),
	search: report("/search", "No stored search results", "silent"),
	stats: report("/stats", "/stats: no usage recorded yet"),
	steps: report("/steps", "No active steps.", "silent"),
	tasks: report("/tasks", "No tasks."),
	todos: report("/todos", "No active steps.", "silent"),
	websearch: { kind: "model-facing" },
};
const CASES = Object.values(COMMANDS).flatMap((entry) => (entry.kind === "report" ? entry.cases : []));

/** One session with every checkout extension and a saved plan for `/plan show`. */
async function createStack(onTestFinished: TestContext["onTestFinished"]) {
	const { loader, createSession } = await loadCheckout(onTestFinished, {
		"subscription-router.json": {
			profiles: { synthetic: { chain: [{ model: "synthetic-provider/synthetic-model" }] } },
		},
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

test("RPC mode: every command is classified and reports are notifications only", async ({ onTestFinished }) => {
	const { session, manager } = await createStack(onTestFinished);
	const output = await runStockRpc(session, [
		{
			type: "get_commands",
			settled: (o) => o.lines.some((line) => line.command === "get_commands"),
		},
		...CASES.map(({ command, text }, index) => {
			// `/steps` and `/todos` report the same text, so each needs its own notification.
			const expected = CASES.slice(0, index + 1).filter((item) => item.text === text).length;
			return {
				message: command,
				settled: (o: Readonly<StockRpcOutput>) =>
					o.uiRequests.filter(({ method, message }) => method === "notify" && message?.includes(text)).length >=
					expected,
			};
		}),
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
		for (const { command, text, headless } of CASES) {
			if (headless === "stderr") expect(stderr, command).toContain(text);
			else expect(stderr, command).not.toContain(text);
			expect(stdout, command).not.toContain(JSON.stringify(text).slice(1, -1));
		}
		expectNoMessages(manager);
	});
}
