/** #1930: every extension command is classified, and no report enters the session or the next provider request. */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { runStockPrint, runStockRpc, type StockRpcOutput } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, type TestContext, test, vi } from "vitest";

const QUESTION = "synthetic-next-question";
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
	search: report("/search", "No stored search results"),
	stats: report("/stats", "/stats: no usage recorded yet"),
	steps: report("/steps", "No active steps.", "silent"),
	tasks: report("/tasks", "No tasks."),
	todos: report("/todos", "No active steps.", "silent"),
	websearch: { kind: "model-facing" },
};
const CASES = Object.values(COMMANDS).flatMap((entry) => (entry.kind === "report" ? entry.cases : []));

/** One session with every checkout extension, loaded from source, and a saved plan for `/plan show`. */
async function createStack(onTestFinished: TestContext["onTestFinished"]) {
	const root = makeTestTempDir("command-reports-", onTestFinished);
	const cwd = join(root, "work");
	const agentDir = join(root, "agent");
	for (const dir of [cwd, agentDir]) mkdirSync(dir);
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	const env = {
		PATH: cwd,
		PI_CODING_AGENT_DIR: agentDir,
		PI_CONFIG_DIR: agentDir,
		PI_SUBAGENTS_CONFIG_DIR: agentDir,
		PI_DEFERRED_TOOLS_CONFIG: join(agentDir, "deferred-tools.json"),
		PI_MEMORY_DIR: join(root, "memory"),
		PI_MEMORY_EXIT_SUMMARY: "0",
		PI_WEB_ACCESS_CACHE_ROOT: join(root, "web-cache"),
		PI_ALLOW_BROWSER_COOKIES: "0",
	};
	for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
	writeFileSync(
		join(agentDir, "subscription-router.json"),
		JSON.stringify({ profiles: { synthetic: { chain: [{ model: "synthetic-provider/synthetic-model" }] } } }),
	);
	const settingsManager = SettingsManager.create(cwd, agentDir);
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noContextFiles: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		additionalExtensionPaths: readdirSync("packages").flatMap((name) => {
			const manifest = JSON.parse(readFileSync(join("packages", name, "package.json"), "utf8"));
			const entries: string[] = manifest.pi?.extensions ?? [];
			return entries.map((path) => resolve("packages", name, path.replace("./dist/", "./src/")));
		}),
	});
	await loader.reload();
	expect(loader.getExtensions().errors).toEqual([]);
	const manager = SessionManager.create(cwd, join(root, "sessions"));
	manager.appendCustomEntry("plan-mode-state", {
		enabled: false,
		awaitingAction: false,
		savedPlan: { plan: PLAN, source: "plan_mode_complete" },
	});
	const harness = await createHarness({ cwd, sessionManager: manager, resourceLoader: loader });
	onTestFinished(() => harness.cleanup());
	const requests: string[] = [];
	const answer = (context: unknown) => {
		requests.push(JSON.stringify(context));
		return fauxAssistantMessage("synthetic-answer");
	};
	// A spare response, so an unexpected report turn shows up as a second request rather than an error.
	harness.setResponses([answer, answer]);
	return { harness, manager, requests };
}

/** The question is the only model turn, and it carries no report. */
function expectNoReports({ manager, requests }: Awaited<ReturnType<typeof createStack>>) {
	expect(requests).toHaveLength(1);
	expect(requests[0]).toContain(QUESTION);
	const messages = manager
		.getBranch()
		.filter(({ type }) => type === "message" || type === "custom_message")
		.map((entry) => JSON.stringify(entry));
	for (const { command, text } of CASES) {
		const needle = JSON.stringify(text).slice(1, -1);
		expect(requests[0], `${command} entered the next request`).not.toContain(needle);
		expect(messages.join("\n"), `${command} entered the session`).not.toContain(needle);
	}
}

test("RPC mode: every command is classified and reports are notifications only", async ({ onTestFinished }) => {
	const stack = await createStack(onTestFinished);
	const output = await runStockRpc(stack.harness, [
		{
			type: "get_commands",
			message: "",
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
		{ message: QUESTION, settled: (o) => o.lines.some((line) => line.type === "agent_end") },
	]);
	const response = output.lines.find((line) => line.command === "get_commands") as {
		data: { commands: { name: string; source: string }[] };
	};
	const names = response.data.commands.filter(({ source }) => source === "extension").map(({ name }) => name);
	expect(names.sort(), "classify every extension command in COMMANDS").toEqual(Object.keys(COMMANDS).sort());
	expectNoReports(stack);
});

for (const mode of ["text", "json"] as const) {
	test(`${mode} mode: reports reach stderr only`, async ({ onTestFinished }) => {
		const stack = await createStack(onTestFinished);
		const { exitCode, stdout, stderr } = await runStockPrint(stack.harness, {
			mode,
			messages: [...CASES.map(({ command }) => command), QUESTION],
		});
		expect(exitCode).toBe(0);
		for (const { command, text, headless } of CASES) {
			if (headless === "stderr") expect(stderr, command).toContain(text);
			else expect(stderr, command).not.toContain(text);
			expect(stdout, command).not.toContain(JSON.stringify(text).slice(1, -1));
		}
		expectNoReports(stack);
	});
}
