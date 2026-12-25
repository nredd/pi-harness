/**
 * Agent tool wiring for `resume` + `run_in_background` (#214).
 *
 * The manager-level mechanics live in agent-manager.test.ts; what this file
 * pins down is what the TOOL hands the manager, which is where a detached
 * resume can quietly diverge from a detached spawn.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.ts", async () => {
	const actual = await vi.importActual<typeof import("../src/agent-runner.ts")>("../src/agent-runner.ts");
	return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

vi.mock("../src/output-file.ts", async () => {
	const actual = await vi.importActual<typeof import("../src/output-file.ts")>("../src/output-file.ts");
	return {
		...actual,
		createOutputFilePath: vi.fn(() => "/tmp/fake-subagent.output"),
		writeInitialEntry: vi.fn((path: string) => path),
		ensureOutputFile: vi.fn(),
		streamToOutputFile: vi.fn(() => vi.fn()),
	};
});

import { resumeAgent, runAgent } from "../src/agent-runner.ts";
import { createOutputFilePath, ensureOutputFile, streamToOutputFile, writeInitialEntry } from "../src/output-file.ts";
import { bootPi, startSession } from "./fixtures/boot-extension.ts";
import subagentsExtension from "./fixtures/home-extension.ts";

function makeCtx(cwd: string) {
	return {
		hasUI: false,
		ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
		cwd,
		model: undefined,
		modelRegistry: { find: vi.fn(), getAvailable: vi.fn(() => []) },
		sessionManager: { getSessionId: vi.fn(() => "session-1"), getBranch: vi.fn(() => []) },
		getSystemPrompt: vi.fn(() => "parent"),
	} as any;
}

/** Flatten a tool result's content blocks to plain text. */
function resultText(result: any): string {
	const content = result?.content;
	if (Array.isArray(content)) return content.map((c: any) => c?.text ?? "").join("\n");
	return String(content ?? result?.text ?? JSON.stringify(result));
}

/** Pull the agent id out of a background spawn/resume tool result. */
function agentIdOf(result: any): string {
	const id = /Agent ID: (\S+)/.exec(resultText(result))?.[1];
	if (!id) throw new Error(`no agent id in result: ${JSON.stringify(result)}`);
	return id;
}

describe("Agent tool — background resume wiring", () => {
	let cwd: string;
	let agentDir: string;
	let previousCwd: string;
	let previousAgentDir: string | undefined;
	/** The session the spawned agent ends up holding — prior turns already in it. */
	let session: any;

	beforeEach(({ onTestFinished }) => {
		cwd = makeTestTempDir("pi-bg-resume-cwd-", onTestFinished);
		agentDir = makeTestTempDir("pi-bg-resume-agent-", onTestFinished);
		previousCwd = process.cwd();
		previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: false }));
		mkdirSync(join(agentDir, "agents"), { recursive: true });
		process.chdir(cwd);

		session = {
			messages: [
				{ role: "user", content: "first task" },
				{ role: "assistant", content: [{ type: "text", text: "first answer" }] },
				{ role: "user", content: "tool result" },
			],
			subscribe: vi.fn(() => vi.fn()),
			steer: vi.fn(async () => {}),
			dispose: vi.fn(),
		};
		vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options: any) => {
			await Promise.resolve();
			options.onSessionCreated?.(session);
			return { responseText: "done", session, aborted: false, steered: false };
		});
		vi.mocked(resumeAgent).mockResolvedValue({ text: "resumed answer" } as any);
	});

	afterEach(() => {
		process.chdir(previousCwd);
		if (previousAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		vi.clearAllMocks();
	});

	/** Spawn a background agent and let it settle, so it holds a resumable session. */
	async function spawnSettled(tools: Map<string, any>, ctx: any, type = "general-purpose", params = {}) {
		const res = await tools
			.get("Agent")
			.execute(
				"spawn-call",
				{ prompt: "first task", description: "First task", subagent_type: type, run_in_background: true, ...params },
				undefined,
				undefined,
				ctx,
			);
		const id = agentIdOf(res);
		await new Promise((r) => setTimeout(r, 0));
		return id;
	}

	it.each([
		[40, 12],
		[3, 3],
	])("dispatches an Agent Explore spawn with requested cap %i at cap %i", async (requested, cap) => {
		const { pi, tools, lifecycle } = bootPi();
		subagentsExtension(pi);
		const ctx = makeCtx(cwd);
		try {
			await tools.get("Agent").execute(
				"spawn",
				{
					prompt: "search",
					description: "search",
					subagent_type: "Explore",
					run_in_background: false,
					max_turns: requested,
				},
				undefined,
				undefined,
				ctx,
			);
			expect(runAgent).toHaveBeenCalledWith(ctx, "Explore", "search", expect.objectContaining({ maxTurns: cap }));
		} finally {
			await lifecycle.get("session_shutdown")?.({}, ctx);
		}
	});

	it.each([
		[40, 12],
		[3, 3],
		[0, 12],
		[undefined, 12],
		[null as unknown as undefined, 12],
	])("dispatches an RPC Explore spawn with requested cap %s at cap %i", async (requested, cap) => {
		const { pi, bus, lifecycle, emitted } = bootPi({}, { deliverEvents: true });
		subagentsExtension(pi);
		await startSession(lifecycle, false);
		try {
			bus.emit("subagents:rpc:spawn", {
				requestId: "cap-test",
				type: "Explore",
				prompt: "search",
				options: { maxTurns: requested },
			});
			await vi.waitFor(() =>
				expect(emitted).toContainEqual({
					event: "subagents:rpc:spawn:reply:cap-test",
					payload: expect.objectContaining({ data: { id: expect.any(String) } }),
				}),
			);
			expect(runAgent).toHaveBeenCalledWith(
				expect.anything(),
				"Explore",
				"search",
				expect.objectContaining({ maxTurns: cap }),
			);
		} finally {
			await lifecycle.get("session_shutdown")?.({}, makeCtx(cwd));
		}
	});

	it("rejects an RPC Explore spawn with a non-finite cap even when a definition cap exists", async () => {
		const { pi, bus, lifecycle, emitted } = bootPi({}, { deliverEvents: true });
		subagentsExtension(pi);
		await startSession(lifecycle, false);
		try {
			bus.emit("subagents:rpc:spawn", {
				requestId: "invalid-cap",
				type: "Explore",
				prompt: "search",
				options: { maxTurns: Number.NaN },
			});
			await vi.waitFor(() =>
				expect(emitted).toContainEqual({
					event: "subagents:rpc:spawn:reply:invalid-cap",
					payload: { success: false, error: "maxTurns must be a finite number" },
				}),
			);
			expect(runAgent).not.toHaveBeenCalled();
		} finally {
			await lifecycle.get("session_shutdown")?.({}, makeCtx(cwd));
		}
	});

	it.each([
		[40, 12],
		[3, 3],
	])("resumes live Explore with requested cap %i at cap %i", async (requested, cap) => {
		const { pi, tools, lifecycle } = bootPi();
		subagentsExtension(pi);
		const ctx = makeCtx(cwd);
		try {
			const id = await spawnSettled(tools, ctx, "Explore");
			await tools.get("Agent").execute(
				"resume",
				{
					prompt: "continue",
					description: "continue",
					subagent_type: "general-purpose",
					resume: id,
					run_in_background: false,
					max_turns: requested,
				},
				undefined,
				undefined,
				ctx,
			);
			expect(resumeAgent).toHaveBeenCalledWith(session, "continue", expect.objectContaining({ maxTurns: cap }));
		} finally {
			await lifecycle.get("session_shutdown")?.({}, ctx);
		}
	});

	// A background spawn deliberately omits the tool-call signal — that signal
	// aborts when the parent turn is interrupted (user Esc), which must not reach
	// an agent the caller has already detached from. A detached resume that
	// forwarded it would die on Esc while background spawns from the same turn
	// kept running.
	it("does not tie the detached run to the tool-call signal", async () => {
		const { pi, tools, lifecycle } = bootPi();
		subagentsExtension(pi);
		const ctx = makeCtx(cwd);
		const id = await spawnSettled(tools, ctx);

		let runSignal: AbortSignal | undefined;
		vi.mocked(resumeAgent).mockImplementation((_s: any, _p: any, opts: any) => {
			runSignal = opts.signal;
			return new Promise(() => {}); // never settles — the run is still in flight
		});

		const toolAbort = new AbortController();
		await tools.get("Agent").execute(
			"resume-call",
			{
				prompt: "keep going",
				description: "Keep going",
				subagent_type: "general-purpose",
				resume: id,
				run_in_background: true,
			},
			toolAbort.signal,
			undefined,
			ctx,
		);

		expect(runSignal).toBeDefined();
		expect(runSignal!.aborted).toBe(false);

		// The parent turn is interrupted. The detached run must survive it.
		toolAbort.abort();
		await new Promise((r) => setTimeout(r, 0));
		expect(runSignal!.aborted).toBe(false);

		await lifecycle.get("session_shutdown")?.({}, ctx);
	});

	// The transcript path is deterministic per agent+session, so the resume lands
	// on the file the previous run wrote. writeInitialEntry truncates it.
	it("appends to the agent's existing transcript instead of truncating it", async () => {
		const { pi, tools, lifecycle } = bootPi();
		subagentsExtension(pi);
		const ctx = makeCtx(cwd);
		const id = await spawnSettled(tools, ctx);

		vi.mocked(writeInitialEntry).mockClear();
		vi.mocked(streamToOutputFile).mockClear();

		await tools.get("Agent").execute(
			"resume-call",
			{
				prompt: "keep going",
				description: "Keep going",
				subagent_type: "general-purpose",
				resume: id,
				run_in_background: true,
			},
			undefined,
			undefined,
			ctx,
		);

		// Never truncate; ensure the file exists without disturbing its contents.
		expect(writeInitialEntry).not.toHaveBeenCalled();
		expect(ensureOutputFile).toHaveBeenCalled();

		// Streaming is anchored past the turns the session already carries, so the
		// prior conversation is not re-emitted behind the resumed run.
		expect(streamToOutputFile).toHaveBeenCalledTimes(1);
		expect(vi.mocked(streamToOutputFile).mock.calls[0]![4]).toBe(3);

		await lifecycle.get("session_shutdown")?.({}, ctx);
	});

	// A transcript relocated by an ENOSPC/EROFS retry lives outside the current root; resume must
	// keep appending there rather than start an empty file elsewhere (#900).
	it("resumes onto the record's existing transcript even when it lives outside the current root", async () => {
		const { pi, tools, lifecycle } = bootPi();
		subagentsExtension(pi);
		const ctx = makeCtx(cwd);
		const relocated = join(cwd, "relocated.output");
		writeFileSync(relocated, "earlier turns\n");
		vi.mocked(createOutputFilePath).mockReturnValueOnce(relocated);
		const id = await spawnSettled(tools, ctx);
		vi.mocked(createOutputFilePath).mockClear();
		vi.mocked(ensureOutputFile).mockClear();

		await tools.get("Agent").execute(
			"resume-call",
			{
				prompt: "keep going",
				description: "Keep going",
				subagent_type: "general-purpose",
				resume: id,
				run_in_background: true,
			},
			undefined,
			undefined,
			ctx,
		);

		expect(createOutputFilePath).not.toHaveBeenCalled();
		expect(ensureOutputFile).toHaveBeenCalledWith(relocated);
		await lifecycle.get("session_shutdown")?.({}, ctx);
	});

	// A nested child answers only to its owner, and a record whose run never produced a
	// session has nothing to continue.
	it("answers not-found for another agent's child and undefined for a resume with no session", async () => {
		const { pi, tools, lifecycle } = bootPi();
		subagentsExtension(pi);
		const ctx = makeCtx(cwd);
		const id = await spawnSettled(tools, ctx);
		const manager = (globalThis as any)[Symbol.for("pi-subagents:manager")];
		const record = manager.getRecord(id);
		const resume = () =>
			tools
				.get("Agent")
				.execute(
					"resume-call",
					{ prompt: "go", description: "Go", subagent_type: "general-purpose", resume: id },
					undefined,
					undefined,
					ctx,
				);

		record.parentAgentId = "owner";
		expect(resultText(await resume())).toContain(`Agent not found: "${id}"`);
		record.parentAgentId = undefined;
		record.session = undefined;
		expect(resultText(await resume())).toContain("has no active session to resume");
		await lifecycle.get("session_shutdown")?.({}, ctx);
	});

	// Resume ignores subagent_type — the record keeps the type it was spawned
	// with — so a "created" event carrying the caller's type would re-register the
	// agent under the wrong one in cross-extension mirrors keyed by id.
	it("reports the record's own type, not the caller's ignored subagent_type", async () => {
		writeFileSync(join(agentDir, "agents", "explorer.md"), `---\ndescription: Explorer agent\n---\n\nExplore.`);
		const { pi, tools, lifecycle, emitted } = bootPi();
		subagentsExtension(pi);
		const ctx = makeCtx(cwd);
		const id = await spawnSettled(tools, ctx, "general-purpose");

		emitted.length = 0;
		const res = await tools.get("Agent").execute(
			"resume-call",
			{
				prompt: "keep going",
				description: "Different description",
				subagent_type: "explorer",
				resume: id,
				run_in_background: true,
			},
			undefined,
			undefined,
			ctx,
		);

		const created = emitted.find((e) => e.event === "subagents:created");
		expect(created).toBeDefined();
		expect(created!.payload.type).toBe("general-purpose");
		expect(created!.payload.id).toBe(id);
		expect(resultText(res)).toContain("Type: general-purpose");

		await lifecycle.get("session_shutdown")?.({}, ctx);
	});

	// Detaching hands control back while the record is still running, so nothing
	// stops the model from resuming the same agent again. The second resume must
	// be refused with a message it can act on — not started, and not reported as
	// a generic failure.
	it("refuses a second background resume while the first run is in flight", async () => {
		const { pi, tools, lifecycle } = bootPi();
		subagentsExtension(pi);
		const ctx = makeCtx(cwd);
		const id = await spawnSettled(tools, ctx);

		vi.mocked(resumeAgent).mockImplementation(() => new Promise(() => {}));
		vi.mocked(resumeAgent).mockClear();

		const params = {
			prompt: "keep going",
			description: "Keep going",
			subagent_type: "general-purpose",
			resume: id,
			run_in_background: true,
		};
		await tools.get("Agent").execute("resume-1", params, undefined, undefined, ctx);
		const second = await tools.get("Agent").execute("resume-2", params, undefined, undefined, ctx);

		expect(resumeAgent).toHaveBeenCalledTimes(1);
		const text = resultText(second);
		expect(text).toContain("still running");
		expect(text).toContain("steer_subagent");

		await lifecycle.get("session_shutdown")?.({}, ctx);
	});

	// Parallel tool calls can resume one agent twice in a turn; the refusal
	// covers a foreground resume of an in-flight run too.
	it("refuses a foreground resume while a run is in flight", async () => {
		const { pi, tools, lifecycle } = bootPi();
		subagentsExtension(pi);
		const ctx = makeCtx(cwd);
		const id = await spawnSettled(tools, ctx);

		vi.mocked(resumeAgent).mockImplementation(() => new Promise(() => {}));
		vi.mocked(resumeAgent).mockClear();

		const background = {
			prompt: "keep going",
			description: "Keep going",
			subagent_type: "general-purpose",
			resume: id,
			run_in_background: true,
		};
		await tools.get("Agent").execute("resume-1", background, undefined, undefined, ctx);
		const second = await tools
			.get("Agent")
			.execute("resume-2", { ...background, run_in_background: false }, undefined, undefined, ctx);

		expect(resumeAgent).toHaveBeenCalledTimes(1);
		expect(resultText(second)).toContain("still running");

		await lifecycle.get("session_shutdown")?.({}, ctx);
	});

	// Resume follows the same default as a fresh spawn — background — so
	// foreground is now the explicit case rather than the implicit one.
	it("still resumes in the foreground when run_in_background is false", async () => {
		const { pi, tools, lifecycle } = bootPi();
		subagentsExtension(pi);
		const ctx = makeCtx(cwd);
		const id = await spawnSettled(tools, ctx);

		vi.mocked(resumeAgent).mockResolvedValue({ text: "inline answer" } as any);
		const res = await tools.get("Agent").execute(
			"resume-call",
			{
				prompt: "keep going",
				description: "Keep going",
				subagent_type: "general-purpose",
				resume: id,
				run_in_background: false,
			},
			undefined,
			undefined,
			ctx,
		);

		// Foreground resume returns the answer inline — no background handoff text.
		expect(resultText(res)).toContain("inline answer");
		expect(resultText(res)).not.toContain("You will be notified");

		await lifecycle.get("session_shutdown")?.({}, ctx);
	});

	// #368 — the turn limit a spawn enforces must reach a resume too. Neither
	// resume branch handed the effective max_turns or a turn counter to the
	// runner, so a resumed agent ran unbounded and its widget stayed at turn 1.
	it("passes the effective turn limit and a turn counter to a background resume (#368)", async () => {
		const { pi, tools, lifecycle } = bootPi();
		subagentsExtension(pi);
		const ctx = makeCtx(cwd);
		const id = await spawnSettled(tools, ctx);

		vi.mocked(resumeAgent).mockClear();
		await tools.get("Agent").execute(
			"resume-call",
			{
				prompt: "keep going",
				description: "Keep going",
				subagent_type: "general-purpose",
				resume: id,
				run_in_background: true,
				max_turns: 7,
			},
			undefined,
			undefined,
			ctx,
		);
		await new Promise((r) => setTimeout(r, 0));

		expect(resumeAgent).toHaveBeenCalledTimes(1);
		const opts = vi.mocked(resumeAgent).mock.calls[0]![2];
		expect(opts.maxTurns).toBe(7);
		expect(typeof opts.onTurnEnd).toBe("function");

		await lifecycle.get("session_shutdown")?.({}, ctx);
	});

	it.each([false, true])(
		"keeps an explicit unlimited resume from inheriting the spawn cap (background=%s)",
		async (runInBackground) => {
			const { pi, tools, lifecycle } = bootPi();
			subagentsExtension(pi);
			const ctx = makeCtx(cwd);
			const spawned = await tools.get("Agent").execute(
				"spawn",
				{
					prompt: "first task",
					description: "first",
					subagent_type: "general-purpose",
					run_in_background: true,
					max_turns: 9,
				},
				undefined,
				undefined,
				ctx,
			);
			const id = agentIdOf(spawned);
			await new Promise((resolve) => setImmediate(resolve));
			vi.mocked(resumeAgent).mockClear();
			try {
				const result = await tools.get("Agent").execute(
					"resume",
					{
						prompt: "continue",
						description: "continue",
						subagent_type: "general-purpose",
						resume: id,
						run_in_background: runInBackground,
						max_turns: 0,
					},
					undefined,
					undefined,
					ctx,
				);
				expect(vi.mocked(resumeAgent).mock.calls[0]![2].maxTurns).toBe(0);
				if (!runInBackground) expect(result.details.maxTurns).toBeUndefined();
			} finally {
				await lifecycle.get("session_shutdown")?.({}, ctx);
			}
		},
	);

	it.each([false, true])(
		"tracks resumed text/model activity, thinking level and final physical spend (background=%s)",
		async (runInBackground) => {
			const { pi, tools, lifecycle, emitted } = bootPi();
			subagentsExtension(pi);
			const ctx = makeCtx(cwd);
			Object.assign(session, { model: { provider: "physical", id: "model-a" }, thinkingLevel: "high" });
			const id = await spawnSettled(tools, ctx, "general-purpose", { thinking: "high" });
			emitted.length = 0;
			vi.mocked(resumeAgent).mockImplementation(async (_session, _prompt, opts) => {
				expect(opts.onTextDelta).toBeTypeOf("function");
				expect(opts.onModelCall).toBeTypeOf("function");
				opts.onModelCall?.({ type: "start" });
				opts.onTextDelta?.("new answer", "new answer");
				opts.onTurnEnd?.(3);
				opts.onToolActivity?.({ type: "start", toolName: "read" });
				opts.onToolActivity?.({ type: "end", toolName: "read" });
				opts.onAssistantUsage?.(
					{ input: 7, output: 3, cacheWrite: 0, cost: 0.001 },
					{ provider: "physical", model: "model-b", thinkingLevel: "low" },
				);
				opts.onModelCall?.({ type: "end" });
				return { text: "new answer", aborted: false, steered: true };
			});
			try {
				const result = await tools.get("Agent").execute(
					"resume",
					{
						prompt: "continue",
						description: "continue",
						subagent_type: "general-purpose",
						resume: id,
						run_in_background: runInBackground,
						max_turns: 7,
					},
					undefined,
					undefined,
					ctx,
				);
				await new Promise((resolve) => setImmediate(resolve));
				expect(emitted.filter((event) => event.event === "subagents:usage").map((event) => event.payload)).toEqual([
					expect.objectContaining({
						id,
						model: "physical/model-b",
						thinking: "low",
						requestedThinking: "high",
						usage: expect.objectContaining({ totalTokens: 10 }),
					}),
				]);
				if (!runInBackground) {
					expect(result.details).toMatchObject({ turnCount: 3, maxTurns: 7, status: "steered", toolUses: 1 });
					expect(resultText(result)).toBe("new answer");
				} else {
					expect(emitted.find((event) => event.event === "subagents:completed")?.payload).toMatchObject({
						id,
						status: "steered",
					});
				}
			} finally {
				await lifecycle.get("session_shutdown")?.({}, ctx);
			}
		},
	);

	it("passes the effective turn limit to a foreground resume (#368)", async () => {
		const { pi, tools, lifecycle } = bootPi();
		subagentsExtension(pi);
		const ctx = makeCtx(cwd);
		const id = await spawnSettled(tools, ctx);

		vi.mocked(resumeAgent).mockClear();
		await tools.get("Agent").execute(
			"resume-call",
			{
				prompt: "keep going",
				description: "Keep going",
				subagent_type: "general-purpose",
				resume: id,
				run_in_background: false,
				max_turns: 7,
			},
			undefined,
			undefined,
			ctx,
		);

		expect(resumeAgent).toHaveBeenCalledTimes(1);
		expect(vi.mocked(resumeAgent).mock.calls[0]![2].maxTurns).toBe(7);

		await lifecycle.get("session_shutdown")?.({}, ctx);
	});
});
