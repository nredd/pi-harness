/**
 * When completion notifications reach the parent, through the real extension:
 * held while the parent runs and sent at its turn's end, as in Claude Code, and
 * — in `group` join mode — batched by the turn that spawned them.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as AgentRunnerModule from "../src/agent-runner.ts";
import type * as WorktreeModule from "../src/worktree.ts";

vi.mock("../src/agent-runner.ts", async () => {
	const actual = await vi.importActual<typeof AgentRunnerModule>("../src/agent-runner.ts");
	return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

vi.mock("../src/worktree.ts", async () => {
	const actual = await vi.importActual<typeof WorktreeModule>("../src/worktree.ts");
	return {
		...actual,
		createWorktree: vi.fn(),
		cleanupWorktree: vi.fn(async () => ({ hasChanges: false })),
		isWorktreeIsolationEnabled: vi.fn(() => true),
	};
});

import { resumeAgent, runAgent } from "../src/agent-runner.ts";
import { TASKS_SHOWN_EVENT } from "../src/events.ts";
import subagentsExtension from "../src/index.ts";
import { createWorktree } from "../src/worktree.ts";
import { type BootedPi, bootPi, ctx, type Hermetic, hermeticDir } from "./fixtures/boot-extension.ts";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");

let booted: BootedPi | undefined;
let hermetic: Hermetic | undefined;

afterEach(async () => {
	await booted?.lifecycle.get("session_shutdown")?.();
	delete (globalThis as any)[MANAGER_KEY];
	booted = undefined;
	hermetic?.restore();
	hermetic = undefined;
	vi.mocked(runAgent).mockReset();
	vi.mocked(resumeAgent).mockReset();
	vi.mocked(createWorktree).mockReset();
	vi.useRealTimers();
});

/** Boot the extension with a parent whose run state the test controls. */
async function boot(settings: Record<string, unknown> = {}, events?: unknown, hasUI = false, mode = "tui") {
	hermetic = hermeticDir({ settings: { outputTranscript: false, schedulingEnabled: false, ...settings } });
	booted = bootPi();
	if (events) booted.pi.events = events;
	subagentsExtension(booted.pi);
	const parent = { running: true };
	const signal = new AbortController().signal;
	const baseCtx = ctx();
	const parentCtx = {
		...baseCtx,
		hasUI,
		mode,
		ui: {
			...baseCtx.ui,
			onTerminalInput: vi.fn(() => () => {}),
			setWidget: vi.fn(),
			setStatus: vi.fn(),
		},
	};
	Object.defineProperty(parentCtx, "signal", { get: () => (parent.running ? signal : undefined) });
	await booted.lifecycle.get("session_start")!({ type: "session_start" }, parentCtx);
	return { ...booted, parent, parentCtx };
}

/** Runs that settle only when `settle(description)` is called. */
function controllableRuns() {
	const finishers = new Map<string, () => void>();
	vi.mocked(runAgent).mockImplementation(
		(_c: any, _t: any, prompt: any) =>
			new Promise<any>((resolve) => {
				finishers.set(prompt, () =>
					resolve({
						responseText: `${prompt} done`,
						session: { dispose: vi.fn(), messages: [] },
						aborted: false,
						steered: false,
					}),
				);
			}) as any,
	);
	vi.mocked(resumeAgent).mockImplementation(
		(_s: any, prompt: string) =>
			new Promise((resolve) => {
				finishers.set(prompt, () => resolve({ text: `${prompt} done`, aborted: false, steered: false }));
			}),
	);
	return { settle: (prompt: string) => finishers.get(prompt)!() };
}

const spawn = (b: BootedPi, parentCtx: any, prompt: string, extra: Record<string, unknown> = {}) =>
	b.tools
		.get("Agent")
		.execute(
			`call-${prompt}`,
			{ prompt, description: prompt, subagent_type: "general-purpose", run_in_background: true, ...extra },
			undefined,
			undefined,
			parentCtx,
		);

const agentIdOf = (result: any): string => /Agent ID: (\S+)/.exec(result.content[0].text)![1]!;

const turnEnd = (b: BootedPi, stopReason = "toolUse") =>
	b.lifecycle.get("turn_end")?.({ type: "turn_end", message: { role: "assistant", stopReason } });

const sentContents = (b: BootedPi): string[] => b.pi.sendMessage.mock.calls.map((c: any[]) => c[0].content);

describe("completion delivery to a running parent", () => {
	it("holds a completion until the parent's turn ends, then steers it in", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot();
		await spawn(b, b.parentCtx, "alpha");

		runs.settle("alpha");
		await vi.advanceTimersByTimeAsync(60_000);
		expect(b.pi.sendMessage).not.toHaveBeenCalled();

		turnEnd(b);
		expect(b.pi.sendMessage).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ content: expect.stringContaining("alpha done") }),
			{ deliverAs: "steer", triggerTurn: true },
		);
	});

	it("sends a completion that landed after the run's last turn once the run ends", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot();
		await spawn(b, b.parentCtx, "alpha");
		turnEnd(b, "stop"); // the run's final turn: nothing pending yet

		runs.settle("alpha");
		await vi.advanceTimersByTimeAsync(0);
		// Stock Pi keeps the run open (signal set) through `agent_end`; only `agent_settled` follows it.
		b.lifecycle.get("agent_end")!({ type: "agent_end", messages: [] });
		b.parent.running = false;
		b.lifecycle.get("agent_settled")!({ type: "agent_settled" });
		await vi.advanceTimersByTimeAsync(200);

		expect(sentContents(b)).toEqual([expect.stringContaining("alpha done")]);
	});

	it("sends a completion that landed while the ending run was still open, once the run settles", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot();
		await spawn(b, b.parentCtx, "alpha");
		turnEnd(b, "stop");
		b.lifecycle.get("agent_end")!({ type: "agent_end", messages: [] });

		runs.settle("alpha"); // lands while a later agent_end listener still holds the run open
		await vi.advanceTimersByTimeAsync(0);
		b.parent.running = false;
		b.lifecycle.get("agent_settled")?.({ type: "agent_settled", aborted: false });
		await vi.advanceTimersByTimeAsync(200);

		expect(sentContents(b)).toEqual([expect.stringContaining("alpha done")]);
	});

	it("drops what is still pending when the session shuts down", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot();
		b.parent.running = false;
		await spawn(b, b.parentCtx, "alpha");
		runs.settle("alpha");
		await vi.advanceTimersByTimeAsync(0);

		await b.lifecycle.get("session_shutdown")!();
		await vi.advanceTimersByTimeAsync(1_000);

		expect(b.pi.sendMessage).not.toHaveBeenCalled();
	});

	it("delivers an aborted turn's completion once the run ends, starting a turn, as Claude Code does after Esc", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot();
		await spawn(b, b.parentCtx, "alpha");
		runs.settle("alpha");
		await vi.advanceTimersByTimeAsync(0);

		turnEnd(b, "aborted");
		// Sent now, it would land in the queue pi clears on Esc.
		expect(b.pi.sendMessage).not.toHaveBeenCalled();

		b.parent.running = false;
		b.lifecycle.get("agent_end")!({ type: "agent_end", messages: [] });
		await vi.advanceTimersByTimeAsync(200);
		expect(b.pi.sendMessage).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ content: expect.stringContaining("alpha done") }),
			{ deliverAs: "steer", triggerTurn: true },
		);
	});
	it("drops a completion whose result another extension consumed over RPC before the boundary", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot();
		const id = agentIdOf(await spawn(b, b.parentCtx, "alpha"));
		runs.settle("alpha");
		await vi.advanceTimersByTimeAsync(0);

		const [, consume] = b.pi.events.on.mock.calls.find(([channel]: any[]) => channel === "subagents:rpc:consume");
		await consume({ requestId: "r1", agentId: id });
		turnEnd(b);

		expect(b.pi.events.emit).toHaveBeenCalledWith(
			"subagents:rpc:consume:reply:r1",
			expect.objectContaining({ success: true }),
		);
		expect(b.pi.sendMessage).not.toHaveBeenCalled();
	});
});

describe("a completion pending while its agent is resumed", () => {
	const resume = (b: BootedPi, parentCtx: any, id: string, prompt: string, background: boolean) =>
		b.tools
			.get("Agent")
			.execute(
				`call-${prompt}`,
				{ prompt, description: prompt, subagent_type: "general-purpose", resume: id, run_in_background: background },
				undefined,
				undefined,
				parentCtx,
			);

	it("still reports the first run when a background resume starts before the boundary", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot();
		const id = agentIdOf(await spawn(b, b.parentCtx, "alpha"));
		runs.settle("alpha");
		await vi.advanceTimersByTimeAsync(0);

		await resume(b, b.parentCtx, id, "again", true);
		turnEnd(b);
		expect(sentContents(b)).toEqual([expect.stringContaining("alpha done")]);

		runs.settle("again");
		await vi.advanceTimersByTimeAsync(0);
		turnEnd(b);
		expect(sentContents(b)).toEqual([expect.stringContaining("alpha done"), expect.stringContaining("again done")]);
	});

	it("still reports the first run, not the inline result, when a foreground resume runs before the boundary", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot();
		const id = agentIdOf(await spawn(b, b.parentCtx, "alpha"));
		runs.settle("alpha");
		await vi.advanceTimersByTimeAsync(0);

		const inline = resume(b, b.parentCtx, id, "again", false);
		await vi.advanceTimersByTimeAsync(0);
		runs.settle("again");
		await inline;
		turnEnd(b);

		const sent = sentContents(b);
		expect(sent).toEqual([expect.stringContaining("alpha done")]);
		expect(sent[0]).not.toContain("again done");
	});

	it("does not report a run whose result was read before a background resume", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot();
		const id = agentIdOf(await spawn(b, b.parentCtx, "alpha"));
		runs.settle("alpha");
		await vi.advanceTimersByTimeAsync(0);

		await b.tools.get("get_subagent_result").execute("read", { agent_id: id }, undefined, undefined, b.parentCtx);
		await resume(b, b.parentCtx, id, "again", true);
		turnEnd(b);

		expect(b.pi.sendMessage).not.toHaveBeenCalled();
	});
});

describe("`group` join mode — one notification per turn's batch", () => {
	/** A worktree copy that takes `ms`, or fails after it. */
	function worktreeAfter(ms: number, ok = true) {
		vi.mocked(createWorktree).mockImplementationOnce(async () => {
			await new Promise((r) => setTimeout(r, ms));
			return ok ? ({ path: "/tmp/wt", branch: "b", baseSha: "s", workPath: "/tmp/wt" } as any) : undefined;
		});
	}

	it("groups a turn's worktree spawns whose copies finish far apart", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot({ defaultJoinMode: "group" });
		worktreeAfter(0);
		worktreeAfter(500);

		const calls = Promise.all([
			spawn(b, b.parentCtx, "fast-copy", { isolation: "worktree" }),
			spawn(b, b.parentCtx, "slow-copy", { isolation: "worktree" }),
		]);
		await vi.advanceTimersByTimeAsync(500);
		await calls;
		turnEnd(b);

		runs.settle("fast-copy");
		runs.settle("slow-copy");
		await vi.advanceTimersByTimeAsync(1_000);
		turnEnd(b);

		expect(sentContents(b)).toEqual([expect.stringContaining("Background agent group completed: 2 agent(s) finished")]);
	});

	it("delivers a batch that finished before its turn ended, once, at that turn's end", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot({ defaultJoinMode: "group" });
		await Promise.all([spawn(b, b.parentCtx, "one"), spawn(b, b.parentCtx, "two")]);
		runs.settle("one");
		runs.settle("two");
		await vi.advanceTimersByTimeAsync(1_000);
		expect(b.pi.sendMessage).not.toHaveBeenCalled();

		turnEnd(b);

		// The group alone — not each member again beside it.
		expect(sentContents(b)).toEqual([
			expect.stringMatching(/^Background agent group completed: 2 agent\(s\) finished/),
		]);
	});

	it("leaves out a member whose result was consumed before the group was sent", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot({ defaultJoinMode: "group" });
		const [first] = await Promise.all([spawn(b, b.parentCtx, "read-early"), spawn(b, b.parentCtx, "unread")]);
		turnEnd(b);
		runs.settle("read-early");
		runs.settle("unread");
		await vi.advanceTimersByTimeAsync(0);

		await b.tools
			.get("get_subagent_result")
			.execute("read", { agent_id: agentIdOf(first) }, undefined, undefined, b.parentCtx);
		turnEnd(b);

		const [content] = sentContents(b);
		expect(content).toContain("unread done");
		expect(content).not.toContain("read-early done");
	});

	it("reports a turn's lone spawn as a single completion, not a group of one", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot({ defaultJoinMode: "group" });
		await spawn(b, b.parentCtx, "solo");
		turnEnd(b);

		runs.settle("solo");
		await vi.advanceTimersByTimeAsync(1_000);
		turnEnd(b);

		expect(sentContents(b)).toEqual([expect.not.stringMatching(/^Background agent group completed/)]);
		expect(sentContents(b)[0]).toContain("solo done");
	});

	it("reports a lone spawn that finished before its turn ended as a single completion", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot({ defaultJoinMode: "group" });
		await spawn(b, b.parentCtx, "solo");
		runs.settle("solo");
		await vi.advanceTimersByTimeAsync(1_000);

		turnEnd(b);

		expect(sentContents(b)).toEqual([expect.not.stringMatching(/^Background agent group completed/)]);
		expect(sentContents(b)[0]).toContain("solo done");
	});

	it("delivers a spawn made outside a parent turn, which has no turn end to wait for", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot({ defaultJoinMode: "group" });
		b.parent.running = false; // e.g. an `@handle` mention's off-screen spawn
		await spawn(b, b.parentCtx, "mentioned");

		runs.settle("mentioned");
		await vi.advanceTimersByTimeAsync(1_000);

		expect(sentContents(b)).toEqual([expect.stringContaining("mentioned done")]);
	});

	it("does not hold a sibling for a spawn whose worktree failed late", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot({ defaultJoinMode: "group" });
		worktreeAfter(500, false);

		const calls = Promise.allSettled([
			spawn(b, b.parentCtx, "doomed", { isolation: "worktree" }),
			spawn(b, b.parentCtx, "sibling"),
		]);
		await vi.advanceTimersByTimeAsync(500);
		const [doomed] = await calls;
		expect(doomed.status).toBe("rejected");
		turnEnd(b);

		runs.settle("sibling");
		await vi.advanceTimersByTimeAsync(1_000);
		turnEnd(b);

		expect(sentContents(b)).toEqual([expect.stringContaining("sibling done")]);
	});
});

describe("settling with owned agents still running", () => {
	const notices = (parentCtx: any): any[][] => parentCtx.ui.notify.mock.calls;
	const settled = (b: BootedPi) => b.lifecycle.get("agent_settled")?.({ type: "agent_settled", aborted: false });
	/** The parent's run ends: its last turn ends, then nothing is in flight. */
	const runEnds = (b: Awaited<ReturnType<typeof boot>>) => {
		turnEnd(b, "stop");
		b.parent.running = false;
	};

	/** A minimal real event bus, so a spawn goes through the actual `subagents:rpc:spawn` handler. */
	function eventBus() {
		const handlers = new Map<string, Array<(data: unknown) => void>>();
		return {
			on: (event: string, handler: (data: unknown) => void) => {
				handlers.set(event, [...(handlers.get(event) ?? []), handler]);
				return () => {};
			},
			emit: (event: string, data: unknown) => {
				for (const h of handlers.get(event) ?? []) h(data);
			},
		};
	}

	/** Spawn over RPC without `isBackground`, as another extension may: running, but its settle notifies nobody. */
	async function rpcSpawn(bus: ReturnType<typeof eventBus>, prompt: string, options = {}): Promise<string> {
		const reply = new Promise<any>((resolve) => bus.on(`subagents:rpc:spawn:reply:${prompt}`, resolve));
		bus.emit("subagents:rpc:spawn", {
			requestId: prompt,
			type: "general-purpose",
			prompt,
			options: { description: prompt, ...options },
		});
		return (await reply).data.id;
	}

	/** A session with a UI but no bar above the prompt, so its settle notices are the only sign of pending agents. */
	const uiBoot = (settings: Record<string, unknown> = {}, events?: unknown) => boot(settings, events, true, "rpc");

	it.each(["async", "group", "smart"])(
		"counts background agents under `%s` join as armed, and their completion notice does start a parent turn",
		async (defaultJoinMode) => {
			vi.useFakeTimers();
			const runs = controllableRuns();
			const b = await uiBoot({ defaultJoinMode });
			// Spawned inside the parent's turn: `group` defers them to `turnGroupSpawns` until it ends.
			await Promise.all([spawn(b, b.parentCtx, "alpha"), spawn(b, b.parentCtx, "beta")]);
			runEnds(b);
			b.parentCtx.ui.notify.mockClear();

			settled(b);
			expect(notices(b.parentCtx)).toEqual([
				["Run ended with 2 agents running or queued, armed: 2 agent completion notices wake the parent", "info"],
			]);

			runs.settle("alpha");
			runs.settle("beta");
			await vi.advanceTimersByTimeAsync(60_000);
			const calls = b.pi.sendMessage.mock.calls;
			expect(calls.length).toBeGreaterThan(0);
			for (const [, options] of calls) expect(options).toEqual({ deliverAs: "steer", triggerTurn: true });
			expect(sentContents(b).join("\n")).toMatch(/alpha done[\s\S]*beta done|beta done[\s\S]*alpha done/);

			b.parentCtx.ui.notify.mockClear();
			settled(b);
			expect(notices(b.parentCtx)).toEqual([]);
		},
	);

	it("says it once while the same agents are still running, and again when a new one joins", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await uiBoot();
		const said = () => {
			const calls = notices(b.parentCtx).map(([message]) => message);
			b.parentCtx.ui.notify.mockClear();
			return calls;
		};
		const two = "Run ended with 2 agents running or queued, armed: 2 agent completion notices wake the parent";
		const one = "Run ended with 1 agent running or queued, armed: 1 agent completion notice wakes the parent";
		const [alpha] = await Promise.all([spawn(b, b.parentCtx, "alpha"), spawn(b, b.parentCtx, "beta")]);
		runEnds(b);
		said();

		settled(b);
		expect(said()).toEqual([two]);
		// Later runs end with the same two agents still running: nothing new to say.
		settled(b);
		settled(b);
		expect(said()).toEqual([]);
		// One of them finishing leaves a subset of what was announced.
		runs.settle("alpha");
		await vi.advanceTimersByTimeAsync(60_000);
		said();
		settled(b);
		expect(said()).toEqual([]);

		// A new agent is news, counted with the one still running.
		await spawn(b, b.parentCtx, "gamma");
		settled(b);
		expect(said()).toEqual([two]);
		settled(b);
		expect(said()).toEqual([]);

		// Once nothing is pending the next wave is announced afresh.
		runs.settle("beta");
		runs.settle("gamma");
		await vi.advanceTimersByTimeAsync(60_000);
		said();
		settled(b);
		expect(said()).toEqual([]);
		await spawn(b, b.parentCtx, "delta");
		settled(b);
		expect(said()).toEqual([one]);

		// A finished agent that is resumed is pending again under its old id, which the last report did not hold.
		await spawn(b, b.parentCtx, "alpha again", { resume: agentIdOf(alpha) });
		said();
		settled(b);
		expect(said()).toEqual([two]);
	});

	it("says agent and notice in the singular", async () => {
		vi.useFakeTimers();
		controllableRuns();
		const b = await uiBoot();
		await spawn(b, b.parentCtx, "alpha");
		runEnds(b);
		b.parentCtx.ui.notify.mockClear();
		settled(b);
		expect(notices(b.parentCtx)).toEqual([
			["Run ended with 1 agent running or queued, armed: 1 agent completion notice wakes the parent", "info"],
		]);
	});

	it.each(["print", "json"])(
		"writes the pending-agents notice to stderr in %s mode instead of dropping it",
		async (mode) => {
			vi.useFakeTimers();
			controllableRuns();
			const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
			try {
				const bus = eventBus();
				const b = await boot({}, bus, false, mode);
				// These modes run the `Agent` tool inline, so only another extension leaves a background agent pending.
				await rpcSpawn(bus, "headless-alpha", { isBackground: true });
				runEnds(b);
				b.parentCtx.ui.notify.mockClear();
				settled(b);
				expect(notices(b.parentCtx)).toEqual([]);
				expect(stderr).toHaveBeenCalledWith(
					"[pi-subagents] Run ended with 1 agent running or queued, armed: 1 agent completion notice wakes the parent\n",
				);
			} finally {
				stderr.mockRestore();
			}
		},
	);

	it("counts an `@handle` mention's agent as armed: it starts in the background", async () => {
		vi.useFakeTimers();
		controllableRuns();
		// A mention starts an agent directly only in the TUI, where an unarmed one would be warned about.
		const b = await boot({ agentMentions: "direct" }, undefined, true);
		b.parent.running = false;
		const handled = await b.lifecycle.get("input")!(
			{ type: "input", text: "@general-purpose look around", source: "interactive" },
			b.parentCtx,
		);
		expect(handled).toEqual({ action: "handled" });
		expect(notices(b.parentCtx)).toContainEqual(["Started @general-purpose", "info"]);
		expect((globalThis as any)[MANAGER_KEY].hasRunning()).toBe(true);
		b.parentCtx.ui.notify.mockClear();
		settled(b);
		expect(notices(b.parentCtx)).toEqual([]);
	});

	it("names an RPC spawn without `isBackground` as not armed, beside an armed background agent", async () => {
		vi.useFakeTimers();
		controllableRuns();
		const bus = eventBus();
		const b = await uiBoot({}, bus);
		await spawn(b, b.parentCtx, "alpha");
		const id = await rpcSpawn(bus, "gamma");
		expect((globalThis as any)[MANAGER_KEY].getRecord(id)).toMatchObject({
			status: "running",
			isBackground: undefined,
		});
		runEnds(b);
		b.parentCtx.ui.notify.mockClear();
		settled(b);
		expect(notices(b.parentCtx)).toEqual([
			[
				"Run ended with 2 agents running or queued, armed: 1 agent completion notice wakes the parent; 1 foreground or RPC-spawned agent will not",
				"info",
			],
		]);
	});

	it("warns when no agent completion notice is armed, for an in-flight foreground agent", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await uiBoot();
		// A foreground `Agent` call blocks its tool call until the run settles.
		const call = b.tools
			.get("Agent")
			.execute(
				"call-fg",
				{ prompt: "fg", description: "fg", subagent_type: "general-purpose", run_in_background: false },
				undefined,
				undefined,
				b.parentCtx,
			);
		await vi.advanceTimersByTimeAsync(0);
		const started = b.pi.events.emit.mock.calls.find(([event]: [string]) => event === "subagents:started");
		const record = (globalThis as any)[MANAGER_KEY].getRecord(started[1].id);
		expect(record).toMatchObject({ status: "running", blocking: true });
		expect(record.isBackground).toBeFalsy();
		b.parentCtx.ui.notify.mockClear();
		settled(b);
		expect(notices(b.parentCtx)).toEqual([
			[
				"Run ended with 1 agent running or queued, armed: no agent completion notice wakes the parent; 1 foreground or RPC-spawned agent will not",
				"warning",
			],
		]);
		runs.settle("fg");
		await call;
	});

	it("in the TUI, leaves armed agents to the bar and warns once only an unarmed one is left", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const bus = eventBus();
		const b = await boot({}, bus, true);
		await spawn(b, b.parentCtx, "alpha");
		await rpcSpawn(bus, "gamma");
		const said = () => {
			b.parentCtx.ui.notify.mockClear();
			settled(b);
			return notices(b.parentCtx);
		};
		const finish = async (name: string) => {
			runs.settle(name);
			await vi.advanceTimersByTimeAsync(60_000);
		};
		runEnds(b);
		expect(said()).toEqual([]);

		// Nothing named the unarmed agent before, so it is news although it was already pending.
		await finish("alpha");
		expect(said()).toEqual([
			[
				"Run ended with 1 agent running or queued, armed: no agent completion notice wakes the parent; 1 foreground or RPC-spawned agent will not",
				"warning",
			],
		]);
		expect(said()).toEqual([]);

		// An armed agent that comes and goes does not bring the same warning back.
		await spawn(b, b.parentCtx, "delta");
		expect(said()).toEqual([]);
		await finish("delta");
		expect(said()).toEqual([]);
	});

	it.each([
		{ fleetView: true, widgetMode: "off", bar: true, quiet: true },
		{ fleetView: false, widgetMode: "background", bar: false, quiet: true },
		{ fleetView: false, widgetMode: "off", bar: false, quiet: false },
	])("in the TUI, says what still runs only when nothing shows it: %o", async ({ bar, quiet, ...settings }) => {
		vi.useFakeTimers();
		controllableRuns();
		const bus = eventBus();
		const b = await boot(settings, bus, true);
		await spawn(b, b.parentCtx, "alpha");
		runEnds(b);
		b.parentCtx.ui.notify.mockClear();
		settled(b);
		expect(notices(b.parentCtx)).toHaveLength(quiet ? 0 : 1);
		// `session-kit` asks the same for its monitors, which only the bar counts.
		const shown = vi.fn();
		bus.emit(TASKS_SHOWN_EVENT, { version: 1, shown });
		expect(shown).toHaveBeenCalledTimes(bar ? 1 : 0);
	});

	it("stays silent when no owned agent is pending", async () => {
		vi.useFakeTimers();
		controllableRuns();
		const b = await boot();
		b.parentCtx.ui.notify.mockClear();
		settled(b);
		expect(notices(b.parentCtx)).toEqual([]);
	});
});

describe("`smart` join mode — auto-groups multi-spawn parent turns", () => {
	it("preserves immediate individual delivery when only 1 background spawn occurs in a turn", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot({ defaultJoinMode: "smart" });

		await spawn(b, b.parentCtx, "solo");
		turnEnd(b);

		runs.settle("solo");
		await vi.advanceTimersByTimeAsync(0);
		turnEnd(b);

		const sent = sentContents(b);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toContain("solo done");
		expect(sent[0]).not.toContain("Background agent group completed");
	});

	it("auto-groups 2+ parallel or codemode-nested background spawns in the same parent turn into one wakeup", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot({ defaultJoinMode: "smart" });

		// Simulate sequential nested Agent calls made by a codemode script inside one parent turn.
		await b.tools
			.get("Agent")
			.execute(
				"codemode-1:nested:1",
				{ prompt: "first", description: "first", subagent_type: "general-purpose", run_in_background: true },
				undefined,
				undefined,
				b.parentCtx,
			);
		await b.tools
			.get("Agent")
			.execute(
				"codemode-1:nested:2",
				{ prompt: "second", description: "second", subagent_type: "general-purpose", run_in_background: true },
				undefined,
				undefined,
				b.parentCtx,
			);
		// First completes before turn_end; held until turn_end registers the group and second finishes.
		runs.settle("first");
		await vi.advanceTimersByTimeAsync(0);
		turnEnd(b);
		expect(b.pi.sendMessage).not.toHaveBeenCalled();

		runs.settle("second");
		await vi.advanceTimersByTimeAsync(0);
		turnEnd(b);

		expect(sentContents(b)).toEqual([expect.stringContaining("Background agent group completed: 2 agent(s) finished")]);
	});

	it("auto-groups 2+ background resumes in the same parent turn under `smart`", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot({ defaultJoinMode: "smart" });
		const idA = agentIdOf(await spawn(b, b.parentCtx, "a1"));
		const idB = agentIdOf(await spawn(b, b.parentCtx, "b1"));
		turnEnd(b);
		runs.settle("a1");
		runs.settle("b1");
		await vi.advanceTimersByTimeAsync(0);
		turnEnd(b);
		b.pi.sendMessage.mockClear();

		await Promise.all([
			b.tools
				.get("Agent")
				.execute(
					"resume-a",
					{ prompt: "a2", description: "a2", subagent_type: "general-purpose", resume: idA, run_in_background: true },
					undefined,
					undefined,
					b.parentCtx,
				),
			b.tools
				.get("Agent")
				.execute(
					"resume-b",
					{ prompt: "b2", description: "b2", subagent_type: "general-purpose", resume: idB, run_in_background: true },
					undefined,
					undefined,
					b.parentCtx,
				),
		]);
		turnEnd(b);

		runs.settle("a2");
		await vi.advanceTimersByTimeAsync(0);
		turnEnd(b);
		expect(b.pi.sendMessage).not.toHaveBeenCalled();

		runs.settle("b2");
		await vi.advanceTimersByTimeAsync(0);
		turnEnd(b);
		expect(sentContents(b)).toEqual([expect.stringContaining("Background agent group completed: 2 agent(s) finished")]);
	});

	it("does not group multi-spawn turns under `async`", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot({ defaultJoinMode: "async" });

		await Promise.all([spawn(b, b.parentCtx, "one"), spawn(b, b.parentCtx, "two")]);
		turnEnd(b);

		runs.settle("one");
		await vi.advanceTimersByTimeAsync(0);
		turnEnd(b);
		expect(sentContents(b)).toEqual([expect.stringContaining("one done")]);
		expect(sentContents(b)[0]).not.toContain("Background agent group completed");

		runs.settle("two");
		await vi.advanceTimersByTimeAsync(0);
		turnEnd(b);
		expect(sentContents(b)).toHaveLength(2);
	});

	it("drops same-turn consumed spawns from the turn group so siblings are not stalled for 30s", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot({ defaultJoinMode: "smart" });
		const idA = agentIdOf(await spawn(b, b.parentCtx, "consumed-early"));
		await spawn(b, b.parentCtx, "sibling");
		runs.settle("consumed-early");
		await vi.advanceTimersByTimeAsync(0);

		// Reading A in the same turn marks it consumed and drops it from turnGroupSpawns.
		await b.tools.get("get_subagent_result").execute("read-a", { agent_id: idA }, undefined, undefined, b.parentCtx);
		turnEnd(b);

		// Sibling is now the sole remaining spawn: it delivers immediately without a 30s group wait.
		runs.settle("sibling");
		await vi.advanceTimersByTimeAsync(0);
		turnEnd(b);

		const sent = sentContents(b);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toContain("sibling done");
		expect(sent[0]).not.toContain("Background agent group completed");
	});

	it("drops same-turn queued-stopped spawns from the turn group without emitting a spurious notice", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot({ defaultJoinMode: "smart", maxConcurrent: 1 });
		await spawn(b, b.parentCtx, "running-first");
		const queuedId = agentIdOf(await spawn(b, b.parentCtx, "queued-second"));

		// Stop the queued agent in the same turn before turn_end.
		await b.tools.get("stop_subagent").execute("stop-q", { agent_id: queuedId }, undefined, undefined, b.parentCtx);
		turnEnd(b);
		expect(b.pi.sendMessage).not.toHaveBeenCalled();

		// The running agent delivers immediately when it finishes (not held waiting for the stopped queued sibling).
		runs.settle("running-first");
		await vi.advanceTimersByTimeAsync(0);
		turnEnd(b);

		const sent = sentContents(b);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toContain("running-first done");
		expect(sent[0]).not.toContain("queued-second");
	});

	it("removes a queued-stopped member from an already-registered turn group so its sibling delivers without a 30s stall", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot({ defaultJoinMode: "smart", maxConcurrent: 1 });
		await spawn(b, b.parentCtx, "running-a");
		const queuedId = agentIdOf(await spawn(b, b.parentCtx, "queued-b"));
		turnEnd(b);

		// Stop queued B after turn_end moved ["running-a", "queued-b"] into groupJoin.
		await b.tools.get("stop_subagent").execute("stop-b", { agent_id: queuedId }, undefined, undefined, b.parentCtx);
		expect(b.pi.sendMessage).not.toHaveBeenCalled();

		// When A finishes, groupJoin delivers A immediately (not stalled 30s waiting on stopped B).
		runs.settle("running-a");
		await vi.advanceTimersByTimeAsync(0);
		turnEnd(b);

		const sent = sentContents(b);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toContain("running-a done");
		expect(sent[0]).not.toContain("partial");
	});

	it("removes a consumed member from an already-registered turn group so its sibling delivers immediately", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot({ defaultJoinMode: "smart" });
		await spawn(b, b.parentCtx, "group-a");
		const idB = agentIdOf(await spawn(b, b.parentCtx, "group-b"));
		turnEnd(b);

		// A finishes and is held in the registered group; B is awaited via get_subagent_result (resultConsumed=true before onComplete).
		runs.settle("group-a");
		await vi.advanceTimersByTimeAsync(0);
		turnEnd(b);
		expect(b.pi.sendMessage).not.toHaveBeenCalled();

		const waitCall = b.tools
			.get("get_subagent_result")
			.execute("wait-b", { agent_id: idB, wait: true }, undefined, undefined, b.parentCtx);
		runs.settle("group-b");
		await waitCall;
		turnEnd(b);

		const sent = sentContents(b);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toContain("group-a done");
		expect(sent[0]).not.toContain("group-b done");
		expect(sent[0]).not.toContain("partial");
	});

	it("defers a fast-settling background spawn before awaitStartup resumes and rolls back on startup failure", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot({ defaultJoinMode: "smart" });

		// First spawn resolves synchronously on the very first microtask (before awaitStartup resumes).
		vi.mocked(runAgent).mockImplementationOnce(
			async () =>
				({
					responseText: "instant done",
					session: { dispose: vi.fn(), messages: [] },
					aborted: false,
					steered: false,
				}) as any,
		);
		await spawn(b, b.parentCtx, "instant");
		// Second spawn fails worktree startup — rolled back via dropFromTurnGroup.
		vi.mocked(createWorktree).mockResolvedValueOnce(undefined as any);
		await expect(spawn(b, b.parentCtx, "failed-wt", { isolation: "worktree" })).rejects.toThrow();
		// Third spawn runs normally so the turn has 2 live spawns ("instant" + "normal").
		await spawn(b, b.parentCtx, "normal");
		turnEnd(b);
		// "instant" must NOT have emitted an individual nudge before "normal" finishes.
		expect(b.pi.sendMessage).not.toHaveBeenCalled();

		runs.settle("normal");
		await vi.advanceTimersByTimeAsync(0);
		turnEnd(b);

		expect(sentContents(b)).toEqual([expect.stringContaining("Background agent group completed: 2 agent(s) finished")]);
	});

	it("skips turn-group entries whose record was evicted before turn_end", { timeout: 20_000 }, async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot({ defaultJoinMode: "smart" });
		await spawn(b, b.parentCtx, "evicted-early");
		await spawn(b, b.parentCtx, "still-running");
		runs.settle("evicted-early");
		await vi.advanceTimersByTimeAsync(0);

		// Retention sweep evicts the settled record before turn_end; only the live sibling remains.
		await vi.advanceTimersByTimeAsync(65 * 60_000);
		b.pi.sendMessage.mockClear();
		turnEnd(b);

		runs.settle("still-running");
		await vi.advanceTimersByTimeAsync(0);
		turnEnd(b);

		const sent = sentContents(b);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toContain("still-running done");
		expect(sent[0]).not.toContain("Background agent group completed");
	});

	it("handles session switch flush when a registered turn group has no completed members yet", async () => {
		vi.useFakeTimers();
		controllableRuns();
		const b = await boot({ defaultJoinMode: "smart" });
		b.parentCtx.sessionManager.getSessionFile = () => `${hermetic!.dir}/session.jsonl`;
		await Promise.all([spawn(b, b.parentCtx, "pending-a"), spawn(b, b.parentCtx, "pending-b")]);
		turnEnd(b);

		await b.lifecycle.get("session_shutdown")!({ type: "session_shutdown", reason: "switch" });
		expect(b.pi.sendMessage).not.toHaveBeenCalled();
	});

	it("ignores late background completion after quit teardown so stale pi is never touched", async () => {
		vi.useFakeTimers();
		const runs = controllableRuns();
		const b = await boot();
		await spawn(b, b.parentCtx, "late-after-quit");

		await b.lifecycle.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" });
		b.pi.events.emit.mockClear();
		b.pi.appendEntry.mockClear();
		b.pi.sendMessage.mockClear();

		runs.settle("late-after-quit");
		await vi.advanceTimersByTimeAsync(0);

		expect(b.pi.events.emit).not.toHaveBeenCalled();
		expect(b.pi.appendEntry).not.toHaveBeenCalled();
		expect(b.pi.sendMessage).not.toHaveBeenCalled();
	});
});

describe("router:outcome forwarding", () => {
	it("forwards sanitized usage, finite timestamp, and messageRef while preserving existing fields", async () => {
		const emitted: any[] = [];
		const b = await boot();
		b.pi.events.emit.mockImplementation((channel: string, payload: unknown) => {
			if (channel === "router:outcome") emitted.push(payload);
		});

		const messages = [
			{
				provider: "openai",
				model: "gpt-4o-mini",
				stopReason: "stop",
				timestamp: 1_700_000_000_000,
				usage: {
					input: 100,
					output: 25,
					cacheRead: 10,
					cacheWrite: 5,
					totalTokens: 140,
					cost: { total: 0.0012, extraSecret: 99 },
					extraField: "strip-me",
				},
			},
			{
				provider: "openai",
				model: "gpt-4o-mini",
				stopReason: "error",
				errorMessage: "rate limit",
				timestamp: Number.NaN,
				usage: {
					input: Number.POSITIVE_INFINITY,
					output: 12,
					cacheRead: undefined,
					cacheWrite: 3,
					totalTokens: undefined,
					cost: { total: Number.NaN },
				},
			},
			{
				provider: "anthropic",
				model: "claude-haiku-4-5",
				stopReason: "stop",
			},
			{
				provider: "anthropic",
				model: "claude-haiku-4-5",
				stopReason: "stop",
				usage: {},
			},
			{
				provider: "anthropic",
				model: "claude-haiku-4-5",
				stopReason: "stop",
				timestamp: -1,
				usage: {
					input: -10,
					output: -5,
					cacheRead: -2,
					cacheWrite: -1,
					totalTokens: -18,
					cost: { total: -0.5 },
				},
			},
		];

		vi.mocked(runAgent).mockImplementationOnce(async (_c: any, _t: any, _p: any, opts: any) => {
			for (const msg of messages) opts.onAssistantMessage?.(msg);
			return {
				responseText: "ok",
				session: { dispose: vi.fn(), messages: [] },
				aborted: false,
				steered: false,
			} as any;
		});

		await spawn(b, b.parentCtx, "outcome-test");
		await vi.waitFor(() => expect(emitted).toHaveLength(5));

		expect(emitted[0]).toEqual({
			provider: "openai",
			model: "gpt-4o-mini",
			stopReason: "stop",
			errorMessage: undefined,
			timestamp: 1_700_000_000_000,
			usage: {
				input: 100,
				output: 25,
				cacheRead: 10,
				cacheWrite: 5,
				totalTokens: 140,
				cost: { total: 0.0012 },
			},
			messageRef: messages[0],
		});
		expect(emitted[0].messageRef).toBe(messages[0]);

		expect(emitted[1]).toEqual({
			provider: "openai",
			model: "gpt-4o-mini",
			stopReason: "error",
			errorMessage: "rate limit",
			usage: {
				input: 0,
				output: 12,
				cacheRead: 0,
				cacheWrite: 3,
				totalTokens: 15,
			},
			messageRef: messages[1],
		});
		expect(emitted[1]).not.toHaveProperty("timestamp");
		expect(emitted[1].usage).not.toHaveProperty("cost");

		expect(emitted[2]).toEqual({
			provider: "anthropic",
			model: "claude-haiku-4-5",
			stopReason: "stop",
			errorMessage: undefined,
			messageRef: messages[2],
		});
		expect(emitted[2]).not.toHaveProperty("timestamp");
		expect(emitted[2]).not.toHaveProperty("usage");

		expect(emitted[3]).toEqual({
			provider: "anthropic",
			model: "claude-haiku-4-5",
			stopReason: "stop",
			errorMessage: undefined,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
			},
			messageRef: messages[3],
		});

		expect(emitted[4]).toEqual({
			provider: "anthropic",
			model: "claude-haiku-4-5",
			stopReason: "stop",
			errorMessage: undefined,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
			},
			messageRef: messages[4],
		});
		expect(emitted[4]).not.toHaveProperty("timestamp");
		expect(emitted[4].usage).not.toHaveProperty("cost");
	});
});
