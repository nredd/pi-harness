/**
 * Real-host tests for #1899 Option B completion presentation gating:
 * - Stock RPC mode with both compact-tools and subagents keeps display:true and appends no completion entry.
 * - Stock TUI mode with `/compact-tools group off` keeps display:true and appends no completion entry,
 *   and `/compact-tools group on` restores Option B.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
	type AgentSessionRuntime,
	type ExtensionFactory,
	runRpcMode,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage, type Harness } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { afterEach, describe, expect, test, vi } from "vitest";
import compactToolsExtension from "../../compact-tools/src/index.ts";
import { deferred, GoalStack, tool } from "../../session-kit/tests/host/goal-support.ts";
import { COMPLETION_ENTRY_TYPE } from "../src/completion-entry.ts";

let stack: GoalStack | undefined;
let host: InteractiveHarness | undefined;
let harness: Harness | undefined;

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	try {
		await host?.dispose();
	} finally {
		host = undefined;
	}
	try {
		await harness?.session.dispose();
		harness?.cleanup();
	} finally {
		harness = undefined;
	}
	await stack?.cleanup();
	stack = undefined;
});

let realStdoutWrite: typeof process.stdout.write | undefined;
let realStderrWrite: typeof process.stderr.write | undefined;
let activeStdout: ((text: string) => void) | undefined;
let activeStderr: ((text: string) => void) | undefined;

const dispatchStdout: typeof process.stdout.write = ((
	chunk: string | Uint8Array,
	encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
	callback?: (error?: Error | null) => void,
) => {
	if (activeStdout) {
		activeStdout(String(chunk));
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		if (typeof done === "function") done();
		return true;
	}
	const target = process.stdout.write !== dispatchStdout ? process.stdout.write : realStdoutWrite;
	if (!target) return false;
	return target.call(process.stdout, chunk as never, encodingOrCallback as never, callback as never);
}) as typeof process.stdout.write;

const dispatchStderr: typeof process.stderr.write = ((
	chunk: string | Uint8Array,
	encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
	callback?: (error?: Error | null) => void,
) => {
	if (activeStderr) {
		activeStderr(String(chunk));
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		if (typeof done === "function") done();
		return true;
	}
	const target = process.stderr.write !== dispatchStderr ? process.stderr.write : realStderrWrite;
	if (!target) return false;
	return target.call(process.stderr, chunk as never, encodingOrCallback as never, callback as never);
}) as typeof process.stderr.write;

async function runRpcPrompt(
	h: Harness,
	message: string,
	settled: (lines: Record<string, unknown>[]) => boolean,
): Promise<Record<string, unknown>[]> {
	let stdout = "";
	if (!realStdoutWrite) realStdoutWrite = process.stdout.write;
	if (!realStderrWrite) realStderrWrite = process.stderr.write;
	activeStdout = (text) => {
		stdout += text;
	};
	activeStderr = () => {};
	process.stdout.write = dispatchStdout;
	process.stderr.write = dispatchStderr;
	const stdin = new PassThrough();
	const savedStdin = Object.getOwnPropertyDescriptor(process, "stdin");
	Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
	const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
	const listeners = new Map(["SIGTERM", "SIGHUP"].map((name) => [name, new Set(process.listeners(name))]));
	const runtime = {
		session: h.session,
		setRebindSession() {},
		takeUnreportedDiagnostics: () => [],
		dispose: async () => {},
	} as unknown as AgentSessionRuntime;
	const parseLines = (): Record<string, unknown>[] =>
		stdout
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	try {
		void runRpcMode(runtime);
		stdin.write(`${JSON.stringify({ id: "c0", type: "prompt", message })}\n`);
		let lines: Record<string, unknown>[] = [];
		await vi.waitFor(
			() => {
				lines = parseLines();
				if (!settled(lines)) throw new Error("Waiting for RPC completion frames");
			},
			{ timeout: 15000, interval: 10 },
		);
		return lines;
	} finally {
		stdin.end();
		try {
			await vi.waitFor(
				() => {
					if (!exit.mock.calls.length) throw new Error("Waiting for RPC shutdown");
				},
				{ timeout: 5000, interval: 10 },
			);
		} finally {
			for (const [name, before] of listeners) {
				for (const listener of process.listeners(name)) {
					if (!before.has(listener)) process.removeListener(name, listener);
				}
			}
			if (savedStdin) Object.defineProperty(process, "stdin", savedStdin);
			exit.mockRestore();
			activeStdout = undefined;
			activeStderr = undefined;
			process.stdout.write = realStdoutWrite;
			process.stderr.write = realStderrWrite;
		}
	}
}

describe("Option B TUI-only and grouping-enabled gating (real Pi host)", () => {
	test("stock RPC with both compact-tools and subagents keeps display:true and appends no completion entry", async () => {
		stack = await GoalStack.create();
		const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
		if (!child) throw new Error("child");
		child.setResponses([fauxAssistantMessage("RPC-CHILD-RESULT")]);

		const completed = deferred<void>();
		const observe: ExtensionFactory = (pi) => {
			pi.events.on("subagents:completed", () => completed.resolve());
		};

		const cwd = join(stack.home.root, "repo");
		mkdirSync(cwd, { recursive: true });
		const sessionManager = SessionManager.inMemory(cwd);
		const subagentsFactory = await stack.subagents();
		const routerFactory = stack.router([{ provider: "kid", id: "child" }]);

		const h = await createHarness({
			cwd,
			...stack.prepareModels(),
			useModelRuntimeStream: true,
			sessionManager,
			extensionFactories: [compactToolsExtension, subagentsFactory, routerFactory, observe],
		});
		harness = h;

		h.setResponses([
			tool("Agent", {
				subagent_type: "general-purpose",
				description: "RPC background job",
				prompt: "say hi",
				model: "kid/child",
				run_in_background: true,
			}),
			async () => {
				await completed.promise;
				return fauxAssistantMessage("Started background agent.");
			},
			fauxAssistantMessage("Noted RPC child result."),
		]);

		const lines = await runRpcPrompt(h, "run bg agent", (frames) =>
			frames.some(
				(f) =>
					f.type === "message_end" &&
					typeof f.message === "object" &&
					f.message !== null &&
					(f.message as { role?: string; content?: unknown[] }).role === "assistant" &&
					JSON.stringify((f.message as { content?: unknown[] }).content).includes("Noted RPC child result."),
			),
		);

		const entries = sessionManager.getBranch();
		const completionEntries = entries.filter(
			(e) => e.type === "custom" && e.customType === COMPLETION_ENTRY_TYPE,
		);
		expect(completionEntries).toHaveLength(0);

		const notifications = entries.filter(
			(e) => e.type === "custom_message" && e.customType === "subagent-notification",
		);
		expect(notifications).toHaveLength(1);
		expect((notifications[0] as { display?: boolean }).display).toBe(true);

		const extraCompletionFrames = lines.filter(
			(f) =>
				f.type === "entry_appended" &&
				typeof f.entry === "object" &&
				f.entry !== null &&
				(f.entry as { customType?: string }).customType === COMPLETION_ENTRY_TYPE,
		);
		expect(extraCompletionFrames).toHaveLength(0);

		const notificationFrames = lines.filter(
			(f) =>
				f.type === "message_end" &&
				typeof f.message === "object" &&
				f.message !== null &&
				(f.message as { customType?: string }).customType === "subagent-notification",
		);
		expect(notificationFrames).toHaveLength(1);
		expect(
			((notificationFrames[0] as { message?: { display?: boolean } }).message ?? {}).display,
		).toBe(true);
	});

	test("stock TUI with /compact-tools group off keeps display:true and restores Option B on group on", async () => {
		stack = await GoalStack.create();
		const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
		if (!child) throw new Error("child");
		child.setResponses([
			fauxAssistantMessage("TUI-CHILD-ONE"),
			fauxAssistantMessage("TUI-CHILD-TWO"),
		]);

		let completedCount = 0;
		const firstDone = deferred<void>();
		const secondDone = deferred<void>();
		const observe: ExtensionFactory = (pi) => {
			pi.events.on("subagents:completed", () => {
				completedCount += 1;
				if (completedCount === 1) firstDone.resolve();
				if (completedCount === 2) secondDone.resolve();
			});
		};

		const cwd = join(stack.home.root, "repo");
		mkdirSync(cwd, { recursive: true });
		const sessionManager = SessionManager.inMemory(cwd);
		const subagentsFactory = await stack.subagents();
		const routerFactory = stack.router([{ provider: "kid", id: "child" }]);

		const opened = await createInteractiveHarness({
			cwd,
			columns: 120,
			rows: 40,
			...stack.prepareModels(),
			useModelRuntimeStream: true,
			allowedToolNames: ["Agent", "get_subagent_result"],
			sessionManager,
			extensionFactories: [compactToolsExtension, subagentsFactory, routerFactory, observe],
		});
		host = opened;
		const h = opened.harness;

		// Turn grouping off via the real /compact-tools command.
		await h.session.prompt("/compact-tools group off");

		h.setResponses([
			tool("Agent", {
				subagent_type: "general-purpose",
				description: "TUI job while grouping off",
				prompt: "first",
				model: "kid/child",
				run_in_background: true,
			}),
			async () => {
				await firstDone.promise;
				return fauxAssistantMessage("Started first.");
			},
			fauxAssistantMessage("Got first."),
		]);

		await h.session.prompt("run first");
		await firstDone.promise;
		await vi.waitFor(
			() => {
				const msgs = sessionManager.getBranch().filter(
					(e) => e.type === "custom_message" && e.customType === "subagent-notification",
				);
				expect(msgs).toHaveLength(1);
			},
			{ timeout: 10000 },
		);

		const entriesAfterFirst = sessionManager.getBranch();
		expect(
			entriesAfterFirst.filter((e) => e.type === "custom" && e.customType === COMPLETION_ENTRY_TYPE),
		).toHaveLength(0);
		const firstNotif = entriesAfterFirst.find(
			(e) => e.type === "custom_message" && e.customType === "subagent-notification",
		) as { display?: boolean } | undefined;
		expect(firstNotif?.display).toBe(true);

		// Turn grouping back on and verify Option B resumes.
		await h.session.prompt("/compact-tools group on");

		h.setResponses([
			tool("Agent", {
				subagent_type: "general-purpose",
				description: "TUI job while grouping on",
				prompt: "second",
				model: "kid/child",
				run_in_background: true,
			}),
			async () => {
				await secondDone.promise;
				return fauxAssistantMessage("Started second.");
			},
			fauxAssistantMessage("Got second."),
		]);

		await h.session.prompt("run second");
		await secondDone.promise;
		await vi.waitFor(
			() => {
				const msgs = sessionManager.getBranch().filter(
					(e) => e.type === "custom_message" && e.customType === "subagent-notification",
				);
				expect(msgs).toHaveLength(2);
			},
			{ timeout: 10000 },
		);

		const entriesAfterSecond = sessionManager.getBranch();
		expect(
			entriesAfterSecond.filter((e) => e.type === "custom" && e.customType === COMPLETION_ENTRY_TYPE),
		).toHaveLength(1);
		const notifications = entriesAfterSecond.filter(
			(e) => e.type === "custom_message" && e.customType === "subagent-notification",
		) as Array<{ display?: boolean }>;
		expect(notifications[1]?.display).toBe(false);
	});
});
