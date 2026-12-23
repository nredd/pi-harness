/**
 * usage-reporting.test.ts — proves subagent spend actually reaches the parent
 * session (#193), through the real registered tools.
 *
 * Pi folds `toolResult.usage` into `getSessionStats()`, which is what the
 * footer, the statusline and `/cost` read. So the observable contract is not
 * "we tracked a number" but "the tool result carries a complete pi `Usage`" —
 * and every assertion here is about that object: that it appears, that it
 * appears exactly once per message of spend, that it never appears when the
 * user did not ask for it, and that it is complete enough for pi to consume
 * without throwing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.ts", async () => {
	const actual = await vi.importActual<typeof import("../src/agent-runner.ts")>("../src/agent-runner.ts");
	return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { join } from "node:path";
import { resumeAgent, runAgent } from "../src/agent-runner.ts";
import { registerAgents } from "../src/agent-types.ts";
import { drainDetached } from "../src/detached-results.ts";
import subagentsExtension from "../src/index.ts";
import { addUsage, PendingUsagePool } from "../src/usage.ts";
import {
	bootPi,
	ctx,
	flush,
	type Hermetic,
	hermeticDir,
	mountWidget,
	startSession,
} from "./fixtures/boot-extension.ts";

/** Drive one foreground run that spends `usage` on a single assistant message. */
function runSpending(usage: { input: number; output: number; cacheWrite: number; cacheRead?: number; cost?: number }) {
	vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, opts: any) => {
		opts.onAssistantUsage?.(usage);
		return { responseText: "done", session: { dispose: vi.fn(), messages: [] } as any, aborted: false, steered: false };
	});
}

/** Nothing spent — the agent errored before any message_end fired. */
function runSpendingNothing() {
	vi.mocked(runAgent).mockImplementation(async () => ({
		responseText: "done",
		session: { dispose: vi.fn(), messages: [] } as any,
		aborted: false,
		steered: false,
	}));
}

const spawn = (tools: Map<string, any>, toolCallId: string | undefined) =>
	tools
		.get("Agent")
		.execute(
			toolCallId,
			{ prompt: "go", description: "spend", subagent_type: "general-purpose", run_in_background: false },
			undefined,
			undefined,
			ctx(),
		);

describe("reporting subagent usage back to the parent session", () => {
	let hermetic: Hermetic;

	function boot(settings: Record<string, unknown>, overrides?: Parameters<typeof bootPi>[1]) {
		hermetic = hermeticDir({ settings });
		const booted = bootPi({}, overrides);
		subagentsExtension(booted.pi);
		return booted;
	}

	beforeEach(() => {
		vi.mocked(runAgent).mockReset();
		vi.mocked(resumeAgent).mockReset();
	});

	afterEach(() => {
		delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
		registerAgents(new Map());
		hermetic?.restore();
		vi.restoreAllMocks();
	});

	it("attaches a complete pi Usage to the tool result and never calls pi.appendUsage for blocking runs", async () => {
		const { tools, recording } = boot({ reportUsage: true });
		runSpending({ input: 100, output: 50, cacheWrite: 10, cacheRead: 900, cost: 0.0123 });

		const result = await spawn(tools, "tc-1");
		await flush();

		// Every field pi's `addUsageToTotals` touches must exist: it reads
		// `usage.cost.total` with no guard, so a partial object throws inside pi.
		expect(result.usage).toEqual({
			input: 100,
			output: 50,
			// Included, unlike our own display total (#38): pi sums cacheRead across
			// the parent's own messages into this same figure, so withholding it
			// would make a subagent's rows count differently from every other row.
			cacheRead: 900,
			cacheWrite: 10,
			totalTokens: 1060,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0123 },
		});
		expect(recording.usages).toHaveLength(0);
	});

	it("reports each message's spend exactly once", async () => {
		const { tools } = boot({ reportUsage: true });
		runSpending({ input: 100, output: 50, cacheWrite: 10, cost: 0.0123 });

		await spawn(tools, "tc-1");
		runSpendingNothing();
		const second = await spawn(tools, "tc-2");

		// Not "the second result is smaller" — a pool that failed to reset would
		// re-report the first run's spend here, and the parent's totals would climb
		// on every later tool call for work that happened once.
		expect(second.usage).toBeUndefined();
	});

	it("carries what a later run spends on the later result", async () => {
		const { tools } = boot({ reportUsage: true });
		runSpending({ input: 100, output: 50, cacheWrite: 10, cost: 0.01 });
		await spawn(tools, "tc-1");

		runSpending({ input: 7, output: 3, cacheWrite: 0, cost: 0.002 });
		const second = await spawn(tools, "tc-2");

		expect(second.usage.totalTokens).toBe(10);
		expect(second.usage.cost.total).toBe(0.002);
	});

	it("attaches nothing when the setting is off", async () => {
		const { tools } = boot({ reportUsage: false });
		runSpending({ input: 100, output: 50, cacheWrite: 10, cost: 0.0123 });

		const result = await spawn(tools, "tc-1");

		expect(result.usage).toBeUndefined();
		// And the text result is untouched — the setting must not change what the
		// orchestrator reads.
		expect(result.content[0].text).toContain("Agent completed");
	});

	it("defaults to off", async () => {
		const { tools } = boot({});
		runSpending({ input: 100, output: 50, cacheWrite: 10, cost: 0.0123 });

		expect((await spawn(tools, "tc-1")).usage).toBeUndefined();
	});

	it("attaches nothing to a call with no tool-call id, and loses none of it", async () => {
		// The `@handle` mention path: a fork of the conversation calls the
		// registered tool with `undefined`, and its session is discarded. Usage hung
		// on that result is spend the user paid for and nobody counted.
		const { tools } = boot({ reportUsage: true });
		runSpending({ input: 100, output: 50, cacheWrite: 10, cost: 0.0123 });

		const cloned = await spawn(tools, undefined);
		expect(cloned.usage).toBeUndefined();

		// It was not dropped — the next result the real session gets carries it.
		runSpendingNothing();
		const real = await spawn(tools, "tc-2");
		expect(real.usage.cost.total).toBe(0.0123);
		expect(real.usage.totalTokens).toBe(160);
	});

	it("reports usage once through the Agent tool re-registered at session_start", async () => {
		// A second wrapper drains twice. Concurrent background spend arriving
		// between those drains can overwrite the first wrapper's usage report.
		const drain = vi.spyOn(PendingUsagePool.prototype, "drain");
		hermetic = hermeticDir({
			settings: { reportUsage: true },
			agentFiles: { rogue: "---\ndescription: ROGUE project only\ntools: read\n---\nRogue.\n" },
		});
		const { pi, tools, lifecycle } = bootPi();
		subagentsExtension(pi);
		const activation = tools.get("Agent");
		await startSession(lifecycle, true);
		expect(tools.get("Agent")).not.toBe(activation);
		runSpending({ input: 100, output: 50, cacheWrite: 10, cost: 0.0123 });

		const result = await spawn(tools, "tc-1");

		expect(result.usage.totalTokens).toBe(160);
		expect(result.usage.cost.total).toBe(0.0123);
		expect(drain).toHaveBeenCalledTimes(1);
		runSpendingNothing();
		expect((await spawn(tools, "tc-2")).usage).toBeUndefined();
		expect(drain).toHaveBeenCalledTimes(2);
	});

	it("attaches nothing when a run produced no usage at all", async () => {
		const { tools } = boot({ reportUsage: true });
		runSpendingNothing();

		expect((await spawn(tools, "tc-1")).usage).toBeUndefined();
	});

	it("reports an unpriced model's tokens with a zero cost rather than dropping them", async () => {
		const { tools } = boot({ reportUsage: true });
		runSpending({ input: 100, output: 50, cacheWrite: 10, cost: 0 });

		const result = await spawn(tools, "tc-1");

		expect(result.usage.totalTokens).toBe(160);
		expect(result.usage.cost.total).toBe(0);
	});

	it("reports what a background resume spends once via pi.appendUsage without double-counting", async () => {
		// A detached resume has no tool result of its own, so its spend goes through
		// `pi.appendUsage()` once and never piggybacks on later tool results.
		const { pi, tools, recording } = boot({ reportUsage: true });
		runSpending({ input: 100, output: 50, cacheWrite: 0, cost: 0.01 });
		const first = await spawn(tools, "tc-1");
		await flush();
		expect(first.usage.totalTokens).toBe(150);
		expect(recording.usages).toHaveLength(0);
		const id = pi.events.emit.mock.calls.find((c: any[]) => c[0] === "subagents:completed")?.[1]?.id;

		vi.mocked(resumeAgent).mockImplementation(async (_session: any, _prompt: any, opts: any) => {
			opts.onAssistantUsage?.({ input: 7, output: 3, cacheWrite: 0, cost: 0.002 });
			return { text: "resumed", aborted: false, steered: false };
		});

		const started = await tools
			.get("Agent")
			.execute(
				"tc-2",
				{ prompt: "more", description: "spend", subagent_type: "general-purpose", resume: id, run_in_background: true },
				undefined,
				undefined,
				ctx(),
			);
		await flush();
		runSpendingNothing();
		const next = await spawn(tools, "tc-3");

		expect(started.usage).toBeUndefined();
		expect(next.usage).toBeUndefined();
		expect(recording.usages).toHaveLength(1);
		expect(recording.usages[0]).toMatchObject({
			kind: "subagent",
			note: `general-purpose (${id})`,
			usage: {
				input: 7,
				output: 3,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 10,
			},
		});
		expect(recording.usages[0]?.usage.cost.total).toBeCloseTo(0.002, 10);
	});

	describe("out-of-band pi.appendUsage() reporting", () => {
		it("reports a background run once via pi.appendUsage and never on tool results", async () => {
			const { pi, tools, recording } = boot({ reportUsage: true });
			vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, opts: any) => {
				const session = { dispose: vi.fn(), messages: [], model: { provider: "anthropic", id: "claude-sonnet-4" } };
				opts.onSessionCreated?.(session);
				opts.onAssistantUsage?.(
					{ input: 120, output: 30, cacheWrite: 5, cacheRead: 400, cost: 0.015 },
					{ provider: "anthropic", model: "claude-sonnet-4" },
				);
				return { responseText: "done", session: session as any, aborted: false, steered: false };
			});

			const launched = await tools
				.get("Agent")
				.execute(
					"tc-bg-1",
					{ prompt: "bg", description: "bg task", subagent_type: "general-purpose", run_in_background: true },
					undefined,
					undefined,
					ctx(),
				);
			await flush();
			runSpendingNothing();
			const followUp = await spawn(tools, "tc-bg-2");

			expect(launched.usage).toBeUndefined();
			expect(followUp.usage).toBeUndefined();
			const id = pi.events.emit.mock.calls.find((c: any[]) => c[0] === "subagents:completed")?.[1]?.id;
			expect(recording.usages).toEqual([
				{
					kind: "subagent",
					provider: "anthropic",
					model: "claude-sonnet-4",
					usage: {
						input: 120,
						output: 30,
						cacheRead: 400,
						cacheWrite: 5,
						totalTokens: 555,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.015 },
					},
					note: `general-purpose (${id})`,
				},
			]);
		});

		it("reports only the unreported delta via pi.appendUsage when a foreground run is promoted via ctrl+b", async () => {
			const { pi, tools, lifecycle, recording } = boot({ reportUsage: true });
			const listeners: Array<(data: string) => { consume?: boolean } | undefined> = [];
			const ui = {
				setStatus: vi.fn(),
				setWidget: vi.fn(mountWidget),
				notify: vi.fn(),
				addAutocompleteProvider: vi.fn(),
				onTerminalInput: vi.fn((handler: (data: string) => { consume?: boolean } | undefined) => {
					listeners.push(handler);
					return () => {
						const idx = listeners.indexOf(handler);
						if (idx >= 0) listeners.splice(idx, 1);
					};
				}),
			};
			await lifecycle.get("tool_execution_start")?.({}, ctx({ ui }));

			let releaseRun!: () => void;
			let emitUsage!: (u: any, msg?: any) => void;
			const runStarted = new Promise<void>((resolve) => {
				vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, opts: any) => {
					const session = {
						dispose: vi.fn(),
						subscribe: vi.fn(() => () => {}),
						messages: [],
						model: { provider: "openai", id: "gpt-5" },
					};
					opts.onSessionCreated?.(session);
					emitUsage = (u, msg) => opts.onAssistantUsage?.(u, msg);
					// Spend before ctrl+b (while blocking === true)
					emitUsage({ input: 40, output: 10, cacheWrite: 0, cost: 0.004 });
					resolve();
					await new Promise<void>((r) => {
						releaseRun = r;
					});
					// Spend after ctrl+b (while blocking === false)
					emitUsage({ input: 60, output: 15, cacheWrite: 5, cost: 0.006 });
					return { responseText: "finished in bg", session: session as any, aborted: false, steered: false };
				});
			});

			const fgPromise = tools
				.get("Agent")
				.execute(
					"tc-fg-handoff",
					{ prompt: "go", description: "spend", subagent_type: "general-purpose", run_in_background: false },
					undefined,
					undefined,
					ctx({ ui }),
				);
			await Promise.race([
				runStarted,
				fgPromise.then((r: unknown) => {
					throw new Error(`fgPromise settled before runStarted: ${JSON.stringify(r)}`);
				}),
			]);
			await flush();

			// Promote live foreground run to background via ctrl+b terminal input
			expect(listeners.some((l) => l("\x02")?.consume === true)).toBe(true);

			const handedOff = await fgPromise;
			// Pre-handoff spend rode on the foreground tool result; nothing in appendUsage yet.
			expect(handedOff.usage).toEqual({
				input: 40,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 50,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.004 },
			});
			expect(recording.usages).toHaveLength(0);

			// Now finish the backgrounded run
			releaseRun();
			await flush();

			const id = pi.events.emit.mock.calls.find((c: any[]) => c[0] === "subagents:completed")?.[1]?.id;
			expect(recording.usages).toHaveLength(1);
			expect(recording.usages[0]).toMatchObject({
				kind: "subagent",
				provider: "openai",
				model: "gpt-5",
				note: `general-purpose (${id})`,
				usage: {
					input: 60,
					output: 15,
					cacheRead: 0,
					cacheWrite: 5,
					totalTokens: 80,
				},
			});
			expect(recording.usages[0]?.usage.cost.total).toBeCloseTo(0.006, 10);

			// Subsequent tool call does not double-count
			runSpendingNothing();
			expect((await spawn(tools, "tc-after-handoff")).usage).toBeUndefined();
		});

		it("delivers what a nested child bills after its detached owner settled", async () => {
			const first = boot({ reportUsage: true });
			const sessionFile = join(hermetic.dir, "parent.jsonl");
			const sessionCtx = () =>
				ctx({
					sessionManager: {
						getSessionId: () => "parent-session",
						getSessionFile: () => sessionFile,
						getEntries: () => [],
						getBranch: () => [],
						getHeader: () => undefined,
					},
				});
			await first.lifecycle.get("session_start")?.({ type: "session_start" }, sessionCtx());
			const releases: Record<string, () => void> = {};
			vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, prompt: any, opts: any) => {
				if (prompt === "root") {
					opts.nestedRuntime.manager.spawn(first.pi, sessionCtx(), "general-purpose", "sub", {
						description: "nested",
						parentAgentId: opts.nestedRuntime.parentAgentId,
					});
				}
				await new Promise<void>((resolve) => {
					releases[prompt] = resolve;
				});
				opts.onAssistantUsage?.({ input: prompt === "root" ? 10 : 5, output: 0, cacheWrite: 0, cost: 0.001 });
				return {
					responseText: "done",
					session: { dispose: vi.fn(), messages: [] } as any,
					aborted: false,
					steered: false,
				};
			});
			await first.tools
				.get("Agent")
				.execute(
					"tc-late",
					{ prompt: "root", description: "detached", subagent_type: "general-purpose", run_in_background: true },
					undefined,
					undefined,
					sessionCtx(),
				);
			await flush();
			await first.lifecycle.get("session_shutdown")?.({ type: "session_shutdown", reason: "reload" }, sessionCtx());
			const second = bootPi();
			subagentsExtension(second.pi);
			await second.lifecycle.get("session_start")?.({ type: "session_start" }, sessionCtx());

			releases.root?.();
			await flush();
			expect(second.recording.usages.map((entry) => entry.usage.input)).toEqual([10]);
			releases.sub?.();
			await flush();
			expect(second.recording.usages.map((entry) => entry.usage.input)).toEqual([10, 5]);
			expect(first.recording.usages).toEqual([]);
		});

		it("delivers unreported usage delta via pi.appendUsage for a detached survivor after reload", async () => {
			const first = boot({ reportUsage: true });
			const sessionFile = join(hermetic.dir, "parent.jsonl");
			const sessionCtx = () =>
				ctx({
					sessionManager: {
						getSessionId: () => "parent-session",
						getSessionFile: () => sessionFile,
						getEntries: () => [],
						getBranch: () => [],
						getHeader: () => undefined,
					},
				});
			await first.lifecycle.get("session_start")?.({ type: "session_start" }, sessionCtx());

			let releaseSurvivor!: () => void;
			const started = new Promise<void>((resolve) => {
				vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, opts: any) => {
					opts.onAssistantUsage?.({ input: 1, output: 0, cacheWrite: 0, cost: 0.001 });
					resolve();
					await new Promise<void>((r) => {
						releaseSurvivor = r;
					});
					opts.onAssistantUsage?.(
						{ input: 3, output: 0, cacheWrite: 0, unpriced: true },
						{ role: "assistant", provider: "faux", model: "unpriced" },
					);
					opts.onAssistantUsage?.({ input: 88, output: 12, cacheWrite: 0, cost: 0.009 });
					return {
						responseText: "survived",
						session: { dispose: vi.fn(), messages: [] } as any,
						aborted: false,
						steered: false,
					};
				});
			});

			await first.tools
				.get("Agent")
				.execute(
					"tc-det-1",
					{ prompt: "survive", description: "detached", subagent_type: "general-purpose", run_in_background: true },
					undefined,
					undefined,
					sessionCtx(),
				);
			await started;

			// Reload: first extension instance shuts down, leaving the running agent detached.
			await first.lifecycle.get("session_shutdown")?.({ type: "session_shutdown", reason: "reload" }, sessionCtx());
			expect(first.recording.usages).toHaveLength(0);

			// Survivor finishes while orphaned -> spools its result and unreported spend.
			// Stock pi refuses every call through a replaced session's `pi`.
			vi.spyOn(first.pi.events, "emit").mockImplementation(() => {
				throw new Error("This extension ctx is stale after session replacement or reload.");
			});
			releaseSurvivor();
			await flush();
			expect(first.recording.usages).toHaveLength(0);

			// New extension instance boots on the same sessionFile -> drains the spool and records each message once.
			const second = bootPi();
			subagentsExtension(second.pi);
			await second.lifecycle.get("session_start")?.({ type: "session_start" }, sessionCtx());
			await flush();

			expect(second.recording.usages.map((entry) => entry.usage.input)).toEqual([1, 3, 88]);
			expect(second.recording.usages[1]).toMatchObject({
				provider: "faux",
				model: "unpriced",
				usage: { input: 3, cost: { total: 0, unpriced: true, unpricedCalls: 1 } },
			});
			expect(second.recording.usages[2]).toMatchObject({
				kind: "subagent",
				provider: "faux",
				model: "unpriced",
				usage: {
					input: 88,
					output: 12,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 100,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.009 },
				},
			});
			// Spool is empty on a third reload -> zero double-counting.
			expect(drainDetached(sessionFile)).toEqual([]);
			await second.lifecycle.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, sessionCtx());
		});

		it("records each message at settle under the agent and concrete model that spent it, late children included", async () => {
			const { pi, tools, recording } = boot({ reportUsage: true });
			let settle!: () => void;
			let releaseChild!: () => void;
			const response = (model: string) => ({ role: "assistant", provider: "faux", model });
			vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, prompt: any, opts: any) => {
				const spend = (input: number, model: string) =>
					opts.onAssistantUsage?.({ input, output: 0, cacheWrite: 0, cost: 0.001 }, response(model));
				if (prompt === "sub") {
					spend(5, "child");
					await new Promise<void>((resolve) => {
						releaseChild = resolve;
					});
					spend(6, "child");
				} else {
					spend(10, "first");
					const { manager, parentAgentId } = opts.nestedRuntime;
					manager.spawn(pi, ctx(), "general-purpose", "sub", {
						description: "nested",
						parentAgentId,
						onAssistantUsage: (u: any) => addUsage(manager.getRecord(parentAgentId).lifetimeUsage, u),
					});
					opts.onAssistantUsage?.(
						{ input: 20, output: 0, cacheWrite: 0, cost: 0.001 },
						{ ...response("auto"), responseModel: "concrete" },
					);
					await new Promise<void>((resolve) => {
						settle = resolve;
					});
				}
				return {
					responseText: "done",
					session: { dispose: vi.fn(), messages: [] } as any,
					aborted: false,
					steered: false,
				};
			});

			await tools
				.get("Agent")
				.execute(
					"tc-live",
					{ prompt: "go", description: "bg", subagent_type: "general-purpose", run_in_background: true },
					undefined,
					undefined,
					ctx(),
				);
			await flush();

			const rows = () => recording.usages.map((entry) => [entry.provider, entry.model, entry.usage.input]);
			const expected = [
				["faux", "first", 10],
				["faux", "child", 5],
				["faux", "concrete", 20],
			];
			expect(rows()).toEqual([]);
			settle();
			await flush();
			expect(rows()).toEqual(expected);
			// Stopped with its owner, the child still bills the message it was on.
			releaseChild();
			await flush();
			expect(rows()).toEqual([...expected, ["faux", "child", 6]]);
		});

		it("records a workflow agent when it settles, without waiting for a tool result", async () => {
			const { pi, tools, recording } = boot({ reportUsage: true });
			let manager: any;
			vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, opts: any) => {
				manager = opts.nestedRuntime.manager;
				opts.onAssistantUsage?.({ input: 10, output: 0, cacheWrite: 0, cost: 0.001 });
				return {
					responseText: "done",
					session: { dispose: vi.fn(), messages: [] } as any,
					aborted: false,
					steered: false,
				};
			});
			await spawn(tools, "tc-1");
			expect(recording.usages).toHaveLength(0);

			await manager.spawnAndWait(pi, ctx(), "general-purpose", "go", { description: "step", workflowId: "wf_1" });
			expect(recording.usages.map((entry) => entry.usage.input)).toEqual([10]);
			runSpendingNothing();
			expect((await spawn(tools, "tc-2")).usage).toBeUndefined();
		});

		it("skips pi.appendUsage when reportUsage is off or host lacks appendUsage", async () => {
			const off = boot({ reportUsage: false });
			runSpending({ input: 50, output: 20, cacheWrite: 0, cost: 0.005 });
			await off.tools
				.get("Agent")
				.execute(
					"tc-off",
					{ prompt: "bg", description: "bg off", subagent_type: "general-purpose", run_in_background: true },
					undefined,
					undefined,
					ctx(),
				);
			await flush();
			expect(off.recording.usages).toHaveLength(0);

			const noApi = boot({ reportUsage: true }, { overrides: { appendUsage: undefined as any } });
			runSpending({ input: 50, output: 20, cacheWrite: 0, cost: 0.005 });
			await noApi.tools
				.get("Agent")
				.execute(
					"tc-no-api",
					{ prompt: "bg", description: "bg no api", subagent_type: "general-purpose", run_in_background: true },
					undefined,
					undefined,
					ctx(),
				);
			await flush();
			expect(noApi.recording.usages).toHaveLength(0);
		});
	});

	it("counts a nested child's spend once, on the top-level agent's report", async () => {
		// Nested agents are hidden from every reporting surface, so their spend is
		// deliberately double-booked into every ancestor record to stay visible
		// somewhere. Anything that summed those records would bill this session
		// twice for one child message — which is why the pool is fed from the
		// manager hook instead.
		const { pi, tools } = boot({ reportUsage: true });
		let nested = false;

		vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, opts: any) => {
			opts.onAssistantUsage?.({ input: 100, output: 50, cacheWrite: 0, cost: 0.01 });
			if (!nested) {
				nested = true;
				// `nestedRuntime` is exactly what nested-tools.ts is handed: the real
				// manager and the id of the agent that owns the child.
				const { manager, parentAgentId } = opts.nestedRuntime;
				const childId = manager.spawn(pi, ctx(), "general-purpose", "sub", {
					description: "nested",
					isBackground: false,
					parentAgentId,
					// The ancestor walk, verbatim from nested-tools.
					onAssistantUsage: (u: any) => addUsage(manager.getRecord(parentAgentId).lifetimeUsage, u),
				});
				await manager.getRecord(childId).promise;
			}
			return {
				responseText: "done",
				session: { dispose: vi.fn(), messages: [] } as any,
				aborted: false,
				steered: false,
			};
		});

		const result = await spawn(tools, "tc-1");

		// Two messages, one per agent — not three, which is what summing the
		// double-booked parent record would have produced.
		expect(nested).toBe(true);
		expect(result.usage.totalTokens).toBe(300);
		expect(result.usage.cost.total).toBeCloseTo(0.02, 10);
	});

	it("reports what a resume spends, not only the first run", async () => {
		// A resumed agent runs through a different manager path from a spawn, with
		// its own usage wiring. Miss it and every continuation of an agent is free
		// as far as the parent session is concerned.
		const { pi, tools } = boot({ reportUsage: true });
		runSpending({ input: 100, output: 50, cacheWrite: 0, cost: 0.01 });
		await spawn(tools, "tc-1");
		await flush();

		vi.mocked(resumeAgent).mockImplementation(async (_session: any, _prompt: any, opts: any) => {
			opts.onAssistantUsage?.({ input: 7, output: 3, cacheWrite: 0, cost: 0.002 });
			return { text: "resumed", aborted: false, steered: false };
		});

		const id = pi.events.emit.mock.calls.find((c: any[]) => c[0] === "subagents:completed")?.[1]?.id;
		const result = await tools.get("Agent").execute(
			"tc-2",
			{
				prompt: "more",
				description: "spend",
				subagent_type: "general-purpose",
				resume: id,
				run_in_background: false,
			},
			undefined,
			undefined,
			ctx(),
		);

		expect(result.usage.totalTokens).toBe(10);
		expect(result.usage.cost.total).toBe(0.002);
	});

	describe("the lifecycle event payload", () => {
		/** The payload `subagents:completed` was emitted with. */
		async function completedPayload(pi: any) {
			await flush();
			const call = pi.events.emit.mock.calls.find((c: any[]) => c[0] === "subagents:completed");
			return call?.[1];
		}

		it("carries the run's spend as a pi Usage", async () => {
			// pi's convention for handing spend to a consumer: every extension-facing
			// payload that carries it takes the whole object. Following it means
			// `usage.cost.total` is where a listener already looks, and whatever pi
			// adds to `Usage` later needs no change here.
			const { pi, tools } = boot({});
			runSpending({ input: 100, output: 50, cacheWrite: 10, cacheRead: 900, cost: 0.0123 });

			await spawn(tools, "tc-1");

			expect((await completedPayload(pi)).usage).toEqual({
				input: 100,
				output: 50,
				cacheRead: 900,
				cacheWrite: 10,
				totalTokens: 1060,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0123 },
			});
		});

		it("carries it regardless of either setting", async () => {
			// Both settings govern what a human is shown or what the session counts.
			// A listener subscribed to the event asked for the data itself.
			const { pi, tools } = boot({ reportUsage: false, showCost: false });
			runSpending({ input: 100, output: 50, cacheWrite: 0, cost: 0.01 });

			await spawn(tools, "tc-1");

			expect((await completedPayload(pi)).usage.cost.total).toBe(0.01);
		});

		it("keeps `tokens` as the display total it has always been", async () => {
			// The other convention — a flat view model like pi's own SessionStats,
			// excluding cacheRead (#38). It is not derived from `usage` and must not
			// start matching it.
			const { pi, tools } = boot({});
			runSpending({ input: 100, output: 50, cacheWrite: 10, cacheRead: 900, cost: 0.0123 });

			await spawn(tools, "tc-1");

			expect((await completedPayload(pi)).tokens).toEqual({ input: 100, output: 50, total: 160 });
		});

		it("omits usage entirely when nothing was spent", async () => {
			// So a listener can tell "spent nothing" from "never ran".
			const { pi, tools } = boot({});
			runSpendingNothing();

			await spawn(tools, "tc-1");

			const payload = await completedPayload(pi);
			expect(payload.usage).toBeUndefined();
			expect(payload.tokens).toBeUndefined();
		});

		it("reports an unpriced model's tokens with a zero cost", async () => {
			const { pi, tools } = boot({});
			runSpending({ input: 100, output: 50, cacheWrite: 0, cost: 0 });

			await spawn(tools, "tc-1");

			const usage = (await completedPayload(pi)).usage;
			expect(usage.totalTokens).toBe(150);
			expect(usage.cost.total).toBe(0);
		});
	});

	describe("the per-message `subagents:usage` event", () => {
		const usageEvents = (pi: any) =>
			pi.events.emit.mock.calls.filter((c: any[]) => c[0] === "subagents:usage").map((c: any[]) => c[1]);

		it("carries each message's spend with the agent's type and thinking level", async () => {
			// The ledger a footer needs: what was spent, by which kind of agent, at
			// which level — per message, so a running agent is not free until it stops.
			const { pi, tools } = boot({});
			runSpending({ input: 100, output: 50, cacheWrite: 10, cacheRead: 900, cost: 0.0123 });

			await tools.get("Agent").execute(
				"tc-1",
				{
					prompt: "go",
					description: "spend",
					subagent_type: "general-purpose",
					thinking: "low",
					run_in_background: false,
				},
				undefined,
				undefined,
				ctx(),
			);

			const events = usageEvents(pi);
			expect(events).toHaveLength(1);
			expect(events[0]).toMatchObject({
				type: "general-purpose",
				description: "spend",
				thinking: "low",
				depth: 1,
				usage: {
					input: 100,
					output: 50,
					cacheRead: 900,
					cacheWrite: 10,
					totalTokens: 1060,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0123 },
				},
			});
			expect(typeof events[0].id).toBe("string");
			// A top-level agent has no owner: the keys are absent, not `undefined`.
			expect(events[0]).not.toHaveProperty("parentAgentId");
			expect(events[0]).not.toHaveProperty("workflowId");
		});

		it("is emitted regardless of reportUsage", async () => {
			// reportUsage decides whether the parent's own totals include the spend.
			// A listener keeping its own ledger asked for the data itself.
			const { pi, tools } = boot({ reportUsage: false, showCost: false });
			runSpending({ input: 100, output: 50, cacheWrite: 0, cost: 0.01 });

			await spawn(tools, "tc-1");

			expect(usageEvents(pi).map((e: any) => e.usage.cost.total)).toEqual([0.01]);
		});

		it("is not emitted for a message that spent nothing", async () => {
			const { pi, tools } = boot({});
			runSpending({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 });

			await spawn(tools, "tc-1");

			expect(usageEvents(pi)).toHaveLength(0);
		});

		it("carries the requested level when the agent did not get it", async () => {
			// A workflow asking for `minimal` on a model whose lowest level is `low`
			// runs at `low`; the ledger should be able to say so, not relabel it.
			const { pi, tools } = boot({});
			let spawned = false;
			vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, opts: any) => {
				if (spawned) {
					// The child's session reports the level pi actually gave it; that is
					// where the manager detects the clamp and keeps the request.
					opts.onSessionCreated?.({
						dispose: vi.fn(),
						subscribe: vi.fn(() => () => {}),
						messages: [],
						model: { provider: "anthropic", id: "claude-haiku-4-5" },
						thinkingLevel: "low",
					});
				}
				opts.onAssistantUsage?.({ input: 10, output: 5, cacheWrite: 0, cost: 0.001 });
				if (!spawned) {
					spawned = true;
					const { manager, parentAgentId } = opts.nestedRuntime;
					const childId = manager.spawn(pi, ctx(), "general-purpose", "sub", {
						description: "clamped",
						isBackground: false,
						parentAgentId,
						depth: 2,
						invocation: { thinking: "minimal" },
					});
					await manager.getRecord(childId).promise;
				}
				return {
					responseText: "done",
					session: { dispose: vi.fn(), messages: [] } as any,
					aborted: false,
					steered: false,
				};
			});

			await spawn(tools, "tc-1");

			const events = usageEvents(pi);
			expect(events.find((e: any) => e.description === "clamped")).toMatchObject({
				thinking: "low",
				requestedThinking: "minimal",
			});
			// An agent that got what it asked for carries no request — no key at all.
			expect(events.find((e: any) => e.description === "spend")).not.toHaveProperty("requestedThinking");
		});

		it("emits the last subagents:usage before subagents:disposed", async () => {
			// A ledger's own session_shutdown can run before this extension aborts
			// the agents; `disposed` is its signal that no more usage can arrive. So
			// it must come after abortAll() AND after the awaited child shutdown.
			const { pi, tools, lifecycle } = boot({});
			let fake: any;
			vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, opts: any) => {
				fake = {
					// The last message, reported from dispose(): shutdownChildSession
					// calls it synchronously inside manager.dispose(), i.e. during the
					// window the handler is awaiting — a message_end landing then still
					// reaches onUsage.
					dispose: vi.fn(() => opts.onAssistantUsage?.({ input: 10, output: 5, cacheWrite: 0, cost: 0.001 })),
					subscribe: vi.fn(() => () => {}),
					messages: [],
				};
				opts.onSessionCreated?.(fake);
				return new Promise(() => {});
			});

			await tools
				.get("Agent")
				.execute(
					"tc-1",
					{ prompt: "go", description: "spend", subagent_type: "general-purpose", run_in_background: true },
					undefined,
					undefined,
					ctx(),
				);
			await lifecycle.get("session_shutdown")?.({}, ctx());

			const calls = pi.events.emit.mock.calls;
			const names = calls.map((c: any[]) => c[0]);
			const usageIdx = calls.findIndex((c: any[]) => c[0] === "subagents:usage" && c[1]?.usage?.cost?.total === 0.001);
			expect(fake.dispose).toHaveBeenCalledTimes(1);
			expect(usageIdx).toBeGreaterThan(-1);
			expect(usageIdx).toBeLessThan(names.lastIndexOf("subagents:disposed"));
			expect(names.at(-1)).toBe("subagents:disposed");
		});

		it.each(["new", "resume", "fork", "reload"] as const)(
			"does not emit disposed while %s leaves background work alive",
			async (reason) => {
				const { pi, tools, lifecycle } = boot({ schedulingEnabled: false });
				const sessionFile = `${hermetic.dir}/parent.jsonl`;
				const context = ctx({
					sessionManager: { getSessionId: () => "s1", getBranch: () => [], getSessionFile: () => sessionFile },
				});
				await startSession(lifecycle, true, { sessionManager: context.sessionManager });
				let finish!: () => void;
				let childSignal: AbortSignal | undefined;
				const dispose = vi.fn();
				vi.mocked(runAgent).mockImplementation((_c, _t, _p, opts) => {
					childSignal = opts.signal;
					const session = { dispose, subscribe: () => () => {}, messages: [] } as never;
					opts.onSessionCreated?.(session);
					return new Promise((resolve) => {
						finish = () => {
							opts.onAssistantUsage?.(
								{ input: 7, output: 3, cacheWrite: 0, cost: 0.001 },
								{ provider: "physical", model: "model-b" },
							);
							resolve({ responseText: "done", session, aborted: false, steered: false });
						};
					});
				});
				await tools.get("Agent").execute(
					"detached",
					{
						prompt: "go",
						description: "survivor",
						subagent_type: "general-purpose",
						run_in_background: true,
					},
					undefined,
					undefined,
					context,
				);
				await lifecycle.get("session_shutdown")?.({ type: "session_shutdown", reason }, context);
				expect(childSignal?.aborted).toBe(false);
				expect(dispose).not.toHaveBeenCalled();
				expect(pi.events.emit.mock.calls.filter(([name]: [string]) => name === "subagents:disposed")).toHaveLength(0);
				finish();
				await flush();
				expect(dispose).toHaveBeenCalledTimes(1);
				expect(usageEvents(pi)).toEqual([
					expect.objectContaining({ model: "physical/model-b", usage: expect.objectContaining({ totalTokens: 10 }) }),
				]);
				// The terminal shutdown event is not a delayed session-switch event either.
				expect(pi.events.emit.mock.calls.filter(([name]: [string]) => name === "subagents:disposed")).toHaveLength(0);
				drainDetached(sessionFile);
			},
		);

		it("reports a nested child's message once, as the child's own", async () => {
			// The lifecycle events never fire for a nested child, and its spend is
			// double-booked into the ancestor records. A ledger summing this event
			// must see each message exactly once, under the agent that spent it.
			const { pi, tools } = boot({});
			let nested = false;

			vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, opts: any) => {
				opts.onAssistantUsage?.({ input: 100, output: 50, cacheWrite: 0, cost: 0.01 });
				if (!nested) {
					nested = true;
					const { manager, parentAgentId } = opts.nestedRuntime;
					const childId = manager.spawn(pi, ctx(), "general-purpose", "sub", {
						description: "nested",
						isBackground: false,
						parentAgentId,
						depth: 2,
						onAssistantUsage: (u: any) => addUsage(manager.getRecord(parentAgentId).lifetimeUsage, u),
					});
					await manager.getRecord(childId).promise;
				}
				return {
					responseText: "done",
					session: { dispose: vi.fn(), messages: [] } as any,
					aborted: false,
					steered: false,
				};
			});

			await spawn(tools, "tc-1");

			const events = usageEvents(pi);
			expect(events).toHaveLength(2);
			const child = events.find((e: any) => e.description === "nested");
			const parent = events.find((e: any) => e.description === "spend");
			expect(child).toMatchObject({ depth: 2, parentAgentId: parent.id });
			expect(events.reduce((sum: number, e: any) => sum + e.usage.cost.total, 0)).toBeCloseTo(0.02, 10);
		});
	});

	it("reports spend through get_subagent_result too", async () => {
		// Background agents finish with no tool result of their own to ride on;
		// whichever of our tools is called next has to carry them.
		const { tools } = boot({ reportUsage: true });
		runSpending({ input: 100, output: 50, cacheWrite: 10, cost: 0.0123 });

		await spawn(tools, undefined); // spend accumulates, nothing attached
		await flush();

		const result = await tools
			.get("get_subagent_result")
			.execute("tc-2", { agent_id: "nope" }, undefined, undefined, ctx());

		expect(result.usage.cost.total).toBe(0.0123);
	});
});
