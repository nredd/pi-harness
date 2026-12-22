/**
 * #1899 End-to-end multi-extension stock-host test:
 * Loads real `@nredd/pi-compact-tools`, `@nredd/pi-subagents`, and `@nredd/pi-plan-mode`
 * together in one stock Pi `InteractiveHarness` session and verifies:
 * 1. Quiet `Agent` joins the compact block (one blank above, zero inside), shows its
 *    settled background completion inside the block, and matches reload verbatim.
 * 2. Failed `Agent` detaches with a blank before and after it, and matches reload verbatim.
 * 3. Quiet Plan tool (`plan_mode_question`) joins the compact block alongside `read`
 *    (one blank above, zero inside), and matches reload verbatim.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { afterEach, expect, test, vi } from "vitest";
import compactToolsExtension from "../../packages/compact-tools/src/index.ts";
import planModeExtension from "../../packages/plan-mode/src/index.ts";
import { deferred, IntegrationStack as GoalStack, tool } from "./support.ts";

let stack: GoalStack;
let host: InteractiveHarness | undefined;

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	try {
		await host?.dispose();
	} finally {
		host = undefined;
		await stack?.cleanup();
	}
});

const TOOL_NAMES = [
	"read",
	"edit",
	"Agent",
	"get_subagent_result",
	"steer_subagent",
	"stop_subagent",
	"SubagentWorkflow",
	"plan_mode_question",
	"plan_mode_complete",
	"exit_plan_mode",
	"request_plan_review",
];

async function openInteractive(
	factories: ExtensionFactory[],
	opts: { cwd?: string; sessionManager?: SessionManager; rows?: number; columns?: number } = {},
) {
	const cwd = opts.cwd ?? join(stack.home.root, "repo");
	mkdirSync(cwd, { recursive: true });
	writeFileSync(join(cwd, "a.txt"), "alpha\nbeta\n");
	writeFileSync(join(cwd, "b.txt"), "gamma\ndelta\n");
	const manager = opts.sessionManager ?? SessionManager.create(cwd, join(stack.home.root, "sessions"));
	const opened = await createInteractiveHarness({
		cwd,
		columns: opts.columns ?? 120,
		rows: opts.rows ?? 60,
		sessionManager: manager,
		...stack.prepareModels(),
		useModelRuntimeStream: true,
		initialActiveToolNames: TOOL_NAMES,
		allowedToolNames: TOOL_NAMES,
		extensionFactories: factories,
	});
	host = opened;
	return { h: opened.harness, host: opened, manager, cwd };
}

function visibleLines(harness: InteractiveHarness): string[] {
	return harness.viewport().map((line) => line.trimEnd());
}

function transcriptSlice(lines: string[], startNeedle: string, endNeedle: string): string[] {
	const start = lines.findIndex((line) => line.includes(startNeedle));
	const end = lines.findIndex((line) => line.includes(endNeedle));
	expect(start).toBeGreaterThanOrEqual(0);
	expect(end).toBeGreaterThan(start);
	return lines.slice(start, end + 1);
}

test("real compact-tools + subagents + plan-mode: quiet Agent with completion joins block and matches reload", async () => {
	stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	if (!child) throw new Error("child");

	const childDone = deferred<void>();
	const observe: ExtensionFactory = (pi) => {
		pi.events.on("subagents:completed", () => {
			childDone.resolve();
		});
	};

	const subagentsFactory = await stack.subagents();
	const routerFactory = stack.router([{ provider: "kid", id: "child" }]);
	const factories = [compactToolsExtension, subagentsFactory, planModeExtension, routerFactory, observe];
	const { h, manager, cwd } = await openInteractive(factories);

	child.setResponses([fauxAssistantMessage("CHILD-OK")]);
	h.setResponses([
		tool("read", { path: "a.txt" }),
		tool("Agent", {
			subagent_type: "general-purpose",
			description: "scan-bg",
			prompt: "scan the repo",
			model: "kid/child",
			run_in_background: true,
		}),
		tool("read", { path: "b.txt" }),
		async () => {
			await childDone.promise;
			return fauxAssistantMessage("WAITING");
		},
		fauxAssistantMessage("DONE-JOINED"),
	]);

	await host?.submit("go joined");
	if (!host) throw new Error("host");
	const liveSlice = transcriptSlice(visibleLines(host), "go joined", "DONE-JOINED");

	const readAIdx = liveSlice.findIndex((line) => line.includes("Read a.txt"));
	expect(readAIdx).toBeGreaterThan(0);
	// One blank directly above the joined block, zero blanks inside it.
	expect(liveSlice[readAIdx - 1]).toBe("");
	expect(liveSlice[readAIdx + 1]).toContain("scan-bg");
	expect(liveSlice[readAIdx + 1]).toContain("done");
	expect(liveSlice[readAIdx + 1]).not.toContain("launched in background");
	expect(liveSlice[readAIdx + 2]).toContain("Read b.txt");
	expect(liveSlice[readAIdx + 3]).toBe("");

	async function toggleExpansion(interactive: InteractiveHarness): Promise<string[]> {
		// Send the actual key to stock Pi, not the host's expansion API.
		interactive.input("\x0f");
		await interactive.settle();
		const expanded = transcriptSlice(visibleLines(interactive), "go joined", "DONE-JOINED");
		const agentIdx = expanded.findIndex((line) => line.includes("▾") && line.includes("scan-bg"));
		expect(agentIdx).toBeGreaterThan(0);
		expect(expanded[agentIdx - 1]).toBe("");
		const readBIdx = expanded.findIndex((line, idx) => idx > agentIdx && line.toLowerCase().includes("read b.txt"));
		expect(readBIdx).toBeGreaterThan(agentIdx);
		expect(expanded[readBIdx - 1]).toBe("");
		interactive.input("\x0f");
		await interactive.settle();
		expect(transcriptSlice(visibleLines(interactive), "go joined", "DONE-JOINED")).toEqual(liveSlice);
		return expanded;
	}

	const liveExpanded = await toggleExpansion(host);
	// Repeat the actual key toggles after reopening the persisted session.
	const sessionFile = manager.getSessionFile() as string;
	await host.dispose();
	host = undefined;
	await openInteractive([compactToolsExtension, await stack.subagents(), planModeExtension, routerFactory], {
		cwd,
		sessionManager: SessionManager.open(sessionFile),
	});
	if (!host) throw new Error("host");
	expect(transcriptSlice(visibleLines(host), "go joined", "DONE-JOINED")).toEqual(liveSlice);
	expect(await toggleExpansion(host)).toEqual(liveExpanded);
});

test("real compact-tools + subagents + plan-mode: failed Agent detaches with blank before it and matches reload", async () => {
	stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "fail-child" }]);
	if (!child) throw new Error("child");

	const subagentsFactory = await stack.subagents();
	const routerFactory = stack.router([{ provider: "kid", id: "fail-child" }]);
	const { h, manager, cwd } = await openInteractive([
		compactToolsExtension,
		subagentsFactory,
		planModeExtension,
		routerFactory,
	]);

	child.setResponses([
		() => {
			throw new Error("synthetic child boom");
		},
	]);
	h.setResponses([
		tool("read", { path: "a.txt" }),
		tool("Agent", {
			subagent_type: "general-purpose",
			description: "broken-child",
			prompt: "fail now",
			model: "kid/fail-child",
			run_in_background: false,
		}),
		tool("read", { path: "b.txt" }),
		fauxAssistantMessage("DONE-FAILED"),
	]);

	await host?.submit("go failed");
	if (!host) throw new Error("host");
	const liveSlice = transcriptSlice(visibleLines(host), "go failed", "DONE-FAILED");

	const readAIdx = liveSlice.findIndex((line) => line.includes("Read a.txt"));
	const agentIdx = liveSlice.findIndex((line) => line.includes("broken-child"));
	const readBIdx = liveSlice.findIndex((line) => line.includes("Read b.txt"));
	expect(readAIdx).toBeGreaterThan(0);
	expect(agentIdx).toBeGreaterThan(readAIdx + 1);
	// Blank line separates Read a.txt from the detached failed Agent block.
	expect(liveSlice[readAIdx + 1]).toBe("");
	expect(liveSlice[agentIdx - 1]).toBe("");
	// Blank line separates the detached failed Agent block from Read b.txt.
	expect(readBIdx).toBeGreaterThan(agentIdx);
	expect(liveSlice[readBIdx - 1]).toBe("");

	const sessionFile = manager.getSessionFile() as string;
	await host.dispose();
	host = undefined;
	await openInteractive([compactToolsExtension, await stack.subagents(), planModeExtension, routerFactory], {
		cwd,
		sessionManager: SessionManager.open(sessionFile),
	});
	if (!host) throw new Error("host");
	const replaySlice = transcriptSlice(visibleLines(host), "go failed", "DONE-FAILED");
	expect(replaySlice).toEqual(liveSlice);
});

test("real compact-tools + subagents + plan-mode: quiet Plan tool joins the compact block and matches reload", async () => {
	stack = await GoalStack.create();
	const subagentsFactory = await stack.subagents();
	const questionStarted = deferred<void>();
	const observeQuestion: ExtensionFactory = (pi) => {
		pi.on("tool_execution_start", (event) => {
			if (event.toolName === "plan_mode_question") questionStarted.resolve();
		});
	};
	const { h, manager, cwd } = await openInteractive([
		compactToolsExtension,
		subagentsFactory,
		planModeExtension,
		observeQuestion,
	]);
	if (!host) throw new Error("host");
	await h.session.prompt("/plan start");

	h.setResponses([
		tool("read", { path: "a.txt" }),
		tool("plan_mode_question", {
			questions: [
				{
					id: "scope",
					header: "Scope",
					question: "Which scope should we use?",
					options: [
						{ label: "Small", description: "Smallest change." },
						{ label: "Full", description: "Full rewrite." },
					],
				},
			],
		}),
		tool("read", { path: "b.txt" }),
		fauxAssistantMessage("DONE-PLAN"),
	]);

	const run = h.session.prompt("go plan");
	await questionStarted.promise;
	await host.settle();

	// While awaiting the user's answer, plan_mode_question is NOT a block member: a blank line separates it from Read a.txt.
	const pendingLines = visibleLines(host);
	const pendingReadAIdx = pendingLines.findIndex((line) => line.includes("Read a.txt"));
	expect(pendingReadAIdx).toBeGreaterThan(0);
	expect(pendingLines[pendingReadAIdx + 1]).toBe("");
	expect(pendingLines[pendingReadAIdx + 2]).toContain("plan question");

	// The questionnaire mounts after a lazy import; Enter sent before it paints is dropped. Wait for its frame.
	await vi.waitFor(
		async () => {
			await host?.settle();
			expect(visibleLines(host as InteractiveHarness).join("\n")).toContain("Which scope should we use?");
		},
		{ timeout: 30_000, interval: 10 },
	);
	host.input("\r");
	await run;
	await host.settle();
	const liveSlice = transcriptSlice(visibleLines(host), "go plan", "DONE-PLAN");

	const readAIdx = liveSlice.findIndex((line) => line.includes("Read a.txt"));
	expect(readAIdx).toBeGreaterThan(0);
	expect(liveSlice[readAIdx - 1]).toBe("");
	expect(liveSlice[readAIdx + 1]).toContain("plan question");
	expect(liveSlice[readAIdx + 2]).toContain("Read b.txt");
	expect(liveSlice[readAIdx + 3]).toBe("");

	const sessionFile = manager.getSessionFile() as string;
	await host.dispose();
	host = undefined;
	await openInteractive([compactToolsExtension, await stack.subagents(), planModeExtension], {
		cwd,
		sessionManager: SessionManager.open(sessionFile),
	});
	if (!host) throw new Error("host");
	const replaySlice = transcriptSlice(visibleLines(host), "go plan", "DONE-PLAN");
	expect(replaySlice).toEqual(liveSlice);
});
