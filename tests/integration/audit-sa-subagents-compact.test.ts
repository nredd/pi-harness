/**
 * #1899 Option B: real compact-tools + real subagents loaded together in the stock Pi host.
 *
 * Verifies:
 * - Live repaint of background Agent rows when completions arrive (2+ batched completions)
 * - Batch order preserved in persisted `subagents:completion` entries
 * - Reload == live transcript rows (no stale "launched in background", no extra spacer/card)
 * - Standalone notification fallback when no eligible visible Agent row exists (live + reload)
 * - Grouping-off fallback (without compact-tools) preserves display:true visible custom message
 * - Next outgoing faux-provider request carries the parent completion payload exactly once
 * - Session JSONL shape (`custom_message` display:false + `custom` `subagents:completion`)
 * - Print / JSON headless modes keep compact-tools inert and contracts unchanged
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { runStockPrint, runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { afterEach, describe, expect, test, vi } from "vitest";
import compactToolsExtension from "../../packages/compact-tools/src/index.ts";
import { COMPLETION_ENTRY_TYPE, type CompletionEntryData } from "../../packages/subagents/src/completion-entry.ts";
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

type Req = { messages: unknown[]; systemPrompt?: string };

const TOOL_NAMES = [
	"Agent",
	"get_subagent_result",
	"steer_subagent",
	"stop_subagent",
	"SubagentWorkflow",
	"update_steps",
];

async function openInteractive(
	factories: ExtensionFactory[],
	opts: { cwd?: string; sessionManager?: SessionManager; rows?: number; columns?: number } = {},
) {
	const cwd = opts.cwd ?? join(stack.home.root, "repo");
	mkdirSync(cwd, { recursive: true });
	const manager = opts.sessionManager ?? SessionManager.create(cwd, join(stack.home.root, "sessions"));
	const opened = await createInteractiveHarness({
		cwd,
		columns: opts.columns ?? 140,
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

function readEntries(file: string): Record<string, unknown>[] {
	return readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function visibleChatLines(harness: InteractiveHarness): string[] {
	// Strip the editor/footer chrome below the transcript by keeping non-empty lines up to the last reply.
	return harness.viewport().map((line) => line.trimEnd());
}

function countOccurrences(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}

test("real compact-tools + subagents: 2 batched background completions repaint live, match reload, deliver once", async () => {
	stack = await GoalStack.create();
	const seen: Req[] = [];
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	if (!child) throw new Error("child");

	let completedCount = 0;
	const bothDone = deferred<void>();
	const observe: ExtensionFactory = (pi) => {
		pi.events.on("subagents:completed", () => {
			completedCount += 1;
			if (completedCount >= 2) bothDone.resolve();
		});
	};

	const subagentsFactory = await stack.subagents();
	const routerFactory = stack.router([{ provider: "kid", id: "child" }]);
	const { h, manager, cwd } = await openInteractive([compactToolsExtension, subagentsFactory, routerFactory, observe]);

	child.setResponses([fauxAssistantMessage("BG-ONE-RESULT"), fauxAssistantMessage("BG-TWO-RESULT")]);
	const bgAgent = (description: string) =>
		tool("Agent", {
			subagent_type: "general-purpose",
			description,
			prompt: `prompt-${description}`,
			model: "kid/child",
			run_in_background: true,
		});

	h.setResponses([
		bgAgent("bg-one"),
		bgAgent("bg-two"),
		async () => {
			await bothDone.promise;
			return fauxAssistantMessage("PARENT-WAITING");
		},
		(context: Req) => {
			seen.push({ messages: structuredClone(context.messages), systemPrompt: context.systemPrompt });
			return fauxAssistantMessage("PARENT-AFTER-BATCH");
		},
	]);

	await host?.submit("launch two");
	if (!host) throw new Error("host");
	const liveLines = visibleChatLines(host);
	const liveScreen = liveLines.join("\n");

	// Live repaint: both Agent rows show done; no standalone notification banner painted.
	expect(liveScreen).toContain("bg-one");
	expect(liveScreen).toContain("bg-two");
	expect(liveScreen).toContain("PARENT-AFTER-BATCH");
	expect(liveScreen).not.toContain("launched in background");
	expect(liveScreen).not.toContain("2 agents finished");

	// Next outgoing faux-provider request carries both child payloads exactly once.
	expect(seen).toHaveLength(1);
	const requestJson = JSON.stringify(seen[0]?.messages);
	expect(countOccurrences(requestJson, "BG-ONE-RESULT")).toBe(1);
	expect(countOccurrences(requestJson, "BG-TWO-RESULT")).toBe(1);

	// Session JSONL shape: custom_message display:false + two ordered subagents:completion entries.
	const sessionFile = manager.getSessionFile() as string;
	const rows = readEntries(sessionFile);
	const notices = rows.filter((r) => r.type === "custom_message" && r.customType === "subagent-notification");
	expect(notices.length).toBeGreaterThanOrEqual(1);
	for (const notice of notices) expect(notice.display).toBe(false);

	const completionRows = rows.filter((r) => r.type === "custom" && r.customType === COMPLETION_ENTRY_TYPE);
	expect(completionRows).toHaveLength(2);
	const data = completionRows.map((r) => r.data as CompletionEntryData);
	expect(data.map((d) => d.details.description).sort()).toEqual(["bg-one", "bg-two"]);
	if (notices.length === 1) {
		const noticeDetails = notices[0]?.details as { id: string; others?: Array<{ id: string }> };
		const expectedBatchOrder = [noticeDetails.id, ...(noticeDetails.others ?? []).map((o) => o.id)];
		expect(data.map((d) => d.agentId)).toEqual(expectedBatchOrder);
		expect(data.map((d) => d.order)).toEqual([0, 1]);
		expect(data[0]?.completionId).toBe(data[1]?.completionId);
	}

	// Reload the exact same session file in a fresh InteractiveHarness: reload == live.
	await host?.dispose();
	host = undefined;
	const reopened = SessionManager.open(sessionFile);
	await openInteractive([compactToolsExtension, await stack.subagents(), routerFactory], {
		cwd,
		sessionManager: reopened,
	});
	if (!host) throw new Error("host");
	const replayLines = visibleChatLines(host);
	const replayScreen = replayLines.join("\n");

	expect(replayScreen).toContain("bg-one");
	expect(replayScreen).toContain("bg-two");
	expect(replayScreen).toContain("PARENT-AFTER-BATCH");
	expect(replayScreen).not.toContain("launched in background");
	expect(replayScreen).not.toContain("2 agents finished");
	// Exact transcript block (including all blank/spacer lines) from user prompt through final reply matches live verbatim.
	const transcriptBlock = (lines: string[]) => {
		const start = lines.findIndex((l) => l.includes("launch two"));
		const end = lines.findIndex((l) => l.includes("PARENT-AFTER-BATCH"));
		expect(start).toBeGreaterThanOrEqual(0);
		expect(end).toBeGreaterThan(start);
		return lines.slice(start, end + 1);
	};
	expect(transcriptBlock(replayLines)).toEqual(transcriptBlock(liveLines));
});

test("real compact-tools + subagents: completion with no visible Agent row renders standalone live and on reload", async () => {
	stack = await GoalStack.create();
	let appendOrphan: (() => void) | undefined;
	const injector: ExtensionFactory = (pi) => {
		appendOrphan = () => {
			const entry: CompletionEntryData = {
				completionId: "orphan-1",
				agentId: "scheduled-orphan-id",
				summary: "orphan-child: completed",
				order: 0,
				details: {
					id: "scheduled-orphan-id",
					description: "orphan-child",
					status: "completed",
					toolUses: 1,
					turnCount: 1,
					totalTokens: 120,
					totalCost: 0,
					durationMs: 1_500,
					resultPreview: "ORPHAN-PREVIEW",
				},
			};
			pi.appendEntry(COMPLETION_ENTRY_TYPE, entry);
		};
	};

	const routerFactory = stack.router([{ provider: "kid", id: "child" }]);
	const { h, manager, cwd } = await openInteractive([
		compactToolsExtension,
		await stack.subagents(),
		routerFactory,
		injector,
	]);
	h.setResponses([fauxAssistantMessage("HELLO")]);
	await host?.submit("hi");

	appendOrphan?.();
	await host?.settle();
	const liveScreen = host?.viewport().join("\n") ?? "";
	expect(liveScreen).toContain("orphan-child");

	// Reload preserves the standalone notification block.
	const sessionFile = manager.getSessionFile() as string;
	await host?.dispose();
	host = undefined;
	const reloaded = await openInteractive([compactToolsExtension, await stack.subagents(), routerFactory], {
		cwd,
		sessionManager: SessionManager.open(sessionFile),
	});
	const replayScreen = reloaded.host.viewport().join("\n");
	expect(replayScreen).toContain("orphan-child");
});

test("grouping-off fallback (without compact-tools): subagent-notification stays display:true with no completion entries", async () => {
	stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	if (!child) throw new Error("child");
	const done = deferred<void>();
	const observe: ExtensionFactory = (pi) => {
		pi.events.on("subagents:completed", () => done.resolve());
	};
	const { h, manager } = await openInteractive([
		await stack.subagents(),
		stack.router([{ provider: "kid", id: "child" }]),
		observe,
	]);
	child.setResponses([fauxAssistantMessage("FALLBACK-RESULT")]);
	h.setResponses([
		tool("Agent", {
			subagent_type: "general-purpose",
			description: "fallback-child",
			prompt: "p",
			model: "kid/child",
			run_in_background: true,
		}),
		async () => {
			await done.promise;
			return fauxAssistantMessage("WAIT");
		},
		fauxAssistantMessage("AFTER"),
	]);
	await host?.submit("go");
	const rows = readEntries(manager.getSessionFile() as string);
	const notice = rows.find((r) => r.type === "custom_message" && r.customType === "subagent-notification");
	expect(notice?.display).toBe(true);
	expect(rows.filter((r) => r.type === "custom" && r.customType === COMPLETION_ENTRY_TYPE)).toHaveLength(0);
});

for (const mode of ["text", "json"] as const) {
	test(`headless ${mode} mode with compact-tools + subagents loaded keeps print/JSON contract unchanged`, async () => {
		stack = await GoalStack.create();
		const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
		child?.setResponses([fauxAssistantMessage("HEADLESS-CHILD-RESULT")]);
		const root = join(stack.home.root, "repo");
		mkdirSync(root, { recursive: true });
		const manager = SessionManager.create(root, join(stack.home.root, "sessions"));
		const done = deferred<void>();
		const harness = await createHarness({
			cwd: root,
			sessionManager: manager,
			...stack.prepareModels(),
			useModelRuntimeStream: true,
			initialActiveToolNames: ["Agent", "get_subagent_result"],
			allowedToolNames: ["Agent", "get_subagent_result"],
			extensionFactories: [
				compactToolsExtension,
				await stack.subagents(),
				stack.router([{ provider: "kid", id: "child" }]),
				(pi) => {
					pi.events.on("subagents:completed", () => done.resolve());
				},
			],
		});
		harness.setResponses([
			tool("Agent", {
				subagent_type: "general-purpose",
				description: "headless-bg",
				prompt: "p",
				model: "kid/child",
				run_in_background: true,
			}),
			async () => {
				await done.promise;
				return fauxAssistantMessage("HEADLESS-WAIT");
			},
			fauxAssistantMessage("HEADLESS-FINAL"),
		]);

		const { exitCode: code, stdout } = await runStockPrint(harness, { mode, initialMessage: "go" });
		await sleep(50);
		stack.clock.advance(500);
		await sleep(200);

		expect(code).toBe(0);
		expect(stdout).toContain(mode === "text" ? "HEADLESS-FINAL" : "HEADLESS-WAIT");
		const file = manager.getSessionFile() as string;
		const persisted = existsSync(file) ? readEntries(file) : [];
		// In headless mode (hasUI: false), compact-tools does not emit ENTRY_RENDERERS_QUERY_EVENT,
		// so subagents keeps display:true and emits no presentation entries.
		const notice = persisted.find((r) => r.type === "custom_message" && r.customType === "subagent-notification");
		if (notice) expect(notice.display).toBe(true);
		expect(persisted.filter((r) => r.type === "custom" && r.customType === COMPLETION_ENTRY_TYPE)).toHaveLength(0);
		harness.cleanup();
	});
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

		try {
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

			const { lines } = await runStockRpc(h, [
				{
					message: "run bg agent",
					settled: ({ lines: frames }) =>
						frames.some(
							(f) =>
								f.type === "message_end" &&
								typeof f.message === "object" &&
								f.message !== null &&
								(f.message as { role?: string; content?: unknown[] }).role === "assistant" &&
								JSON.stringify((f.message as { content?: unknown[] }).content).includes("Noted RPC child result."),
						),
				},
			]);

			const entries = sessionManager.getBranch();
			const completionEntries = entries.filter((e) => e.type === "custom" && e.customType === COMPLETION_ENTRY_TYPE);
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
			expect((notificationFrames[0] as { message?: { display?: boolean } }).message?.display).toBe(true);
		} finally {
			await h.session.dispose();
			h.cleanup();
		}
	});

	test("stock RPC parent stop keeps legacy subagent-notification details byte-identical (no stoppedBy field)", async () => {
		stack = await GoalStack.create();
		const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
		if (!child) throw new Error("child");

		const childStarted = deferred<void>();
		const childCompleted = deferred<void>();
		const holdChild = deferred<void>();
		let launchedAgentId: string | undefined;
		const observe: ExtensionFactory = (pi) => {
			pi.events.on("subagents:failed", () => childCompleted.resolve());
			pi.on("tool_execution_start", (event) => {
				if (event.toolName === "stop_subagent") setTimeout(() => holdChild.resolve(), 10);
			});
			pi.on("tool_result", (event) => {
				if (event.toolName === "Agent") {
					const id = (event.details as { agentId?: string } | undefined)?.agentId;
					if (id) launchedAgentId = id;
				}
			});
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
		try {
			child.setResponses([
				async () => {
					childStarted.resolve();
					await holdChild.promise;
					return fauxAssistantMessage("NEVER-FINISHED");
				},
			]);

			h.setResponses([
				tool("Agent", {
					subagent_type: "general-purpose",
					description: "RPC stopped-by-parent job",
					prompt: "wait forever",
					model: "kid/child",
					run_in_background: true,
				}),
				async () => {
					await childStarted.promise;
					if (!launchedAgentId) throw new Error("missing launchedAgentId");
					return tool("stop_subagent", { agent_id: launchedAgentId });
				},
				async () => {
					holdChild.resolve();
					await childCompleted.promise;
					return fauxAssistantMessage("Stopped background agent.");
				},
				fauxAssistantMessage("Noted parent stop."),
			]);

			const { lines } = await runStockRpc(h, [
				{
					message: "launch and stop bg agent",
					settled: ({ lines: frames }) =>
						frames.some(
							(f) =>
								f.type === "message_end" &&
								typeof f.message === "object" &&
								f.message !== null &&
								(f.message as { role?: string; content?: unknown[] }).role === "assistant" &&
								JSON.stringify((f.message as { content?: unknown[] }).content).includes("Noted parent stop."),
						),
				},
			]);

			const notificationFrames = lines.filter(
				(f) =>
					f.type === "message_end" &&
					typeof f.message === "object" &&
					f.message !== null &&
					(f.message as { customType?: string }).customType === "subagent-notification",
			);
			expect(notificationFrames).toHaveLength(1);
			const msg = (notificationFrames[0] as { message?: { content?: unknown; details?: Record<string, unknown> } })
				.message;
			expect(typeof msg?.content).toBe("string");
			expect(msg?.content).toContain("stopped by the parent with stop_subagent");
			expect(launchedAgentId).toBeDefined();
			const outputFile = join(
				stack.home.root,
				".local/state/pi-subagents",
				cwd.replace(/[/\\]/g, "-").replace(/^-+/, ""),
				sessionManager.getSessionId(),
				"tasks",
				`${launchedAgentId}.output`,
			);
			expect(typeof msg?.details?.durationMs).toBe("number");
			expect(typeof msg?.details?.totalTokens).toBe("number");
			// Match the serialized legacy buildNotificationDetails payload, including key order.
			// Undefined legacy fields are omitted by JSON, as in the actual RPC frame.
			expect(JSON.stringify({ ...msg?.details, totalTokens: 0, durationMs: 0 })).toBe(
				JSON.stringify({
					id: launchedAgentId,
					description: "RPC stopped-by-parent job",
					status: "stopped",
					toolUses: 0,
					turnCount: 0,
					totalTokens: 0,
					totalCost: 0,
					durationMs: 0,
					outputFile,
					resultPreview: "No output.",
				}),
			);
		} finally {
			holdChild.resolve();
			await h.session.dispose();
			h.cleanup();
		}
	});

	test("stock TUI with /compact-tools group off keeps display:true and restores Option B on group on", async () => {
		stack = await GoalStack.create();
		const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
		if (!child) throw new Error("child");
		child.setResponses([fauxAssistantMessage("TUI-CHILD-ONE"), fauxAssistantMessage("TUI-CHILD-TWO")]);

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
				const msgs = sessionManager
					.getBranch()
					.filter((e) => e.type === "custom_message" && e.customType === "subagent-notification");
				expect(msgs).toHaveLength(1);
			},
			{ timeout: 10000 },
		);

		const entriesAfterFirst = sessionManager.getBranch();
		expect(entriesAfterFirst.filter((e) => e.type === "custom" && e.customType === COMPLETION_ENTRY_TYPE)).toHaveLength(
			0,
		);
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
				const msgs = sessionManager
					.getBranch()
					.filter((e) => e.type === "custom_message" && e.customType === "subagent-notification");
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

test("real compact-tools + subagents: boundary compaction dropping Agent launch row renders standalone fallback live and on reload", async () => {
	stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	if (!child) throw new Error("child");

	const releaseChild = deferred<void>();
	const childDone = deferred<void>();
	let compacted = false;
	const boundaryCompactor: ExtensionFactory = (pi) => {
		pi.events.on("subagents:completed", () => childDone.resolve());
		pi.on("turn_end", (_event, ctx) => {
			if (compacted) return undefined;
			const branch = ctx.sessionManager.getBranch();
			// Wait until turn 2's user message ("after-launch") exists, then compact away turn 1 (including Agent launch).
			const turn2User = branch.find(
				(e) =>
					e.type === "message" &&
					e.message.role === "user" &&
					JSON.stringify(e.message.content).includes("after-launch"),
			);
			if (!turn2User) return undefined;
			compacted = true;
			return {
				entries: [
					{
						type: "compaction",
						summary: "compacted turn 1",
						firstKeptEntryId: turn2User.id,
					},
				],
			};
		});
	};

	const routerFactory = stack.router([{ provider: "kid", id: "child" }]);
	const { h, manager, cwd } = await openInteractive([
		compactToolsExtension,
		await stack.subagents(),
		routerFactory,
		boundaryCompactor,
	]);

	child.setResponses([
		async () => {
			await releaseChild.promise;
			return fauxAssistantMessage("COMPACTED-CHILD-RESULT");
		},
	]);

	// Turn 1: launch background Agent, leave it running.
	h.setResponses([
		tool("Agent", {
			subagent_type: "general-purpose",
			description: "compacted-child",
			prompt: "go",
			model: "kid/child",
			run_in_background: true,
		}),
		fauxAssistantMessage("TURN1-LAUNCHED"),
	]);
	await host?.submit("launch turn 1");

	// Turn 2: let the child finish during Turn 2 so its completion entry lands after turn2User,
	// then turn_end appends a compaction draft with firstKeptEntryId = turn2User.id (dropping Turn 1's Agent launch row while keeping the completion entry).
	h.setResponses([
		async () => {
			releaseChild.resolve();
			await childDone.promise;
			return fauxAssistantMessage("TURN2-DONE");
		},
		fauxAssistantMessage("AFTER-COMPACTION-COMPLETION"),
	]);
	await host?.submit("after-launch");
	expect(compacted).toBe(true);
	await host?.settle();

	const entries = manager.getBranch();
	expect(entries.some((e) => e.type === "compaction")).toBe(true);
	expect(entries.some((e) => e.type === "custom" && e.customType === COMPLETION_ENTRY_TYPE)).toBe(true);

	if (!host) throw new Error("host");
	const liveScreen = visibleChatLines(host).join("\n");
	// Turn 1's Agent launch row was compacted away, yet the standalone completion row is visible live.
	expect(liveScreen).not.toContain("launch turn 1");
	expect(liveScreen).toContain("compacted-child");

	// Reload reproduces the standalone completion row.
	const sessionFile = manager.getSessionFile() as string;
	await host.dispose();
	host = undefined;
	await openInteractive([compactToolsExtension, await stack.subagents(), routerFactory], {
		cwd,
		sessionManager: SessionManager.open(sessionFile),
	});
	if (!host) throw new Error("host");
	const replayScreen = visibleChatLines(host).join("\n");
	expect(replayScreen).toContain("compacted-child");
}, 20_000);
