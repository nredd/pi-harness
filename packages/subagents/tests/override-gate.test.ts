/**
 * The one-off `model`/`thinking` gate (#2120) at each launch and continuation path.
 * `scenarios/override-approval-e2e.test.ts` covers the real root -> worker -> reviewer chain.
 */
import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { setAgentModels } from "../src/model-resolver.ts";
import { setModelTiers } from "../src/model-tiers.ts";
import { createNestedSubagentTools } from "../src/nested-tools.ts";
import { OverridePolicy } from "../src/override-policy.ts";
import { bootPi } from "./fixtures/boot-extension.ts";
import { bootLaunchStack, expectHeld, heldTool, warmLaunchStack } from "./fixtures/launch-stack.ts";
import { OWNED_TRANSCRIPT } from "./fixtures/writer-claim.ts";

beforeAll(() => warmLaunchStack());

const WORKER = "general-purpose";
const models = ["session", "x", "one-off"].map((id) => ({ provider: "test", id, name: id }));

/** A launch stack that requires approval, over a synthetic registry whose availability a test can change. */
async function gated(enabled = true, rememberAgents = false) {
	const stack = await bootLaunchStack({ rememberAgents, globalSettings: { requireOverrideApproval: enabled } });
	// Imported here: the launch stack's runner double must register before anything loads the runner.
	const { resumeAgent, runAgent } = await import("../src/agent-runner.ts");
	const available = [...models];
	const registry = {
		find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
		getAll: () => models,
		getAvailable: () => available,
	};
	Object.assign(stack.context, { modelRegistry: registry, model: models[0] });
	// The router answers every admission; `quota.blocked` reports a known reset instead.
	const quota = { blocked: false, asked: 0 };
	onTestFinished(
		stack.pi.events.on("router:rpc:admit", (data: unknown) => {
			const { requestId } = data as { requestId: string };
			quota.asked++;
			const reply = quota.blocked ? { ok: false, resetAt: stack.clock.now() + 60_000 } : { ok: true };
			stack.pi.events.emit(`router:rpc:admit:reply:${requestId}`, { success: true, data: reply });
		}),
	);
	const starts = () => vi.mocked(runAgent).mock.calls.length + vi.mocked(resumeAgent).mock.calls.length;
	const approve = () => stack.select.mockResolvedValue("Approve once");
	/** One background launch, run to completion. */
	const finished = async (params: object = {}) => {
		const gate = stack.holdAt(heldTool);
		await stack.agent({ run_in_background: true, ...params });
		const record = stack.manager.getRecord(await expectHeld(gate))!;
		gate.release();
		await record.promise;
		return record;
	};
	/** The real nested `Agent` tool of `parentAgentId`. */
	const nested = (parentAgentId: string, params: object, model = models[2]) =>
		createNestedSubagentTools({
			manager: stack.manager,
			pi: stack.pi,
			parentAgentId,
			depth: 1,
			maxSubagentDepth: 3,
			allowedSubagents: "all",
			configCwd: stack.context.cwd,
			projectTrusted: true,
		})
			.find((tool) => tool.name === "Agent")!
			.execute(
				"nested",
				{ subagent_type: WORKER, description: "child", prompt: "work", ...params },
				undefined,
				undefined,
				{ ...stack.context, model },
			) as Promise<{ isError?: boolean; content: { text: string }[] }>;
	/** A nested launch that reaches the runner, run to completion. */
	const child = async (parentAgentId: string, params: object = {}) => {
		const gate = stack.holdAt(heldTool);
		const launch = nested(parentAgentId, params);
		await expectHeld(gate);
		gate.release();
		await launch;
		return vi.mocked(runAgent).mock.calls.at(-1)![3].modelSelection.model;
	};
	return { ...stack, child, available, quota, starts, approve, finished, nested, runAgent };
}

const continuation = /model or thinking override refused: an overridden run can't be continued\. Start a new agent/;

describe("a finished overridden run", () => {
	it("is not resumed, steered or mentioned back to life, and nothing is touched", async () => {
		const stack = await gated();
		stack.approve();
		const record = await stack.finished({ thinking: "max" });
		const { runId, toolCallId, joinMode } = record;
		for (const run_in_background of [false, true]) {
			const result = await stack.agent({ resume: record.id, prompt: "next", run_in_background });
			expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(continuation) }] });
		}
		await expect(stack.manager.resume(record.id, "direct")).rejects.toThrow(continuation);
		const steered = await stack.execute("steer_subagent", { agent_id: record.id, message: "again" });
		expect(steered.content[0].text).toMatch(continuation);
		await stack.mention(`@${record.handle} again`);
		expect(stack.context.ui.notify).toHaveBeenCalledWith(expect.stringMatching(continuation), "warning");
		expect(record).toMatchObject({ status: "completed", runId, toolCallId, joinMode });
		expect(stack.starts()).toBe(1);
		expect(stack.select).toHaveBeenCalledOnce();
	});

	it("is not reopened after eviction, and stays marked for a restart", async () => {
		const stack = await gated();
		stack.approve();
		const record = await stack.finished({ thinking: "max" });
		expect(stack.pi.appendEntry).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({ id: record.id, overridden: true }),
		);
		stack.clock.advance(61 * 60_000);
		const result = await stack.agent({ resume: record.id, prompt: "next", run_in_background: true });
		expect(result.content[0].text).toMatch(continuation);
		await stack.mention(`@${record.handle} again`);
		expect(stack.context.ui.notify).toHaveBeenCalledWith(expect.stringMatching(continuation), "warning");
		expect(stack.manager.tombstoneById(record.id)?.overridden).toBe(true);
		expect(stack.starts()).toBe(1);
	});

	it("is not reopened by a new manager restored from the saved record", async () => {
		const stack = await gated(true, true);
		stack.approve();
		const record = await stack.finished({ thinking: "max" });
		await stack.lifecycle.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" }, stack.context);
		// Make the runner double's transcript one a restart accepts, so only the override stops the reopen.
		const cwd = stack.context.cwd;
		const parentFile = join(cwd, "parent.jsonl");
		writeFileSync(parentFile, "");
		const header = JSON.stringify({ type: "session", parentSession: parentFile, cwd });
		writeFileSync(record.sessionFile!, OWNED_TRANSCRIPT.replace('{"type":"session"}', header));
		utimesSync(record.sessionFile!, new Date(0), new Date(0));
		const rows = vi.mocked(stack.pi.appendEntry).mock.calls.map(([customType, data]: unknown[]) => ({
			type: "custom",
			customType,
			data: { ...(data as object), sessionCwd: cwd, sessionDir: cwd },
		}));
		const { createSubagentsExtension } = await import("../src/index.ts");
		const next = bootPi({}, { deliverEvents: true });
		createSubagentsExtension({ clock: stack.clock })(next.pi);
		const sessionManager = { ...stack.context.sessionManager, getBranch: () => rows, getSessionFile: () => parentFile };
		const context = { ...stack.context, sessionManager };
		await next.lifecycle.get("session_start")!({ type: "session_start", reason: "startup" }, context);
		onTestFinished(() => next.lifecycle.get("session_shutdown")!({ reason: "quit" }, context));
		const params = { resume: record.id, prompt: "next", description: "d", subagent_type: WORKER };
		const result = await next.tools
			.get("Agent")
			.execute("restart", { ...params, run_in_background: true }, undefined, undefined, context);
		expect(result.content[0].text).toMatch(continuation);
		expect(stack.starts()).toBe(1);
	});

	it.each([false, true])("is continued as usual when approval is off (evicted: %s)", async (evicted) => {
		const stack = await gated(false);
		const record = await stack.finished();
		record.overridden = true;
		if (evicted) stack.clock.advance(61 * 60_000);
		const gate = stack.holdAt(heldTool);
		const resumed = stack.agent({ resume: record.id, prompt: "next", run_in_background: true });
		await expectHeld(gate);
		gate.release();
		expect((await resumed).isError).not.toBe(true);
		expect(stack.starts()).toBe(2);
	});

	it("can still be steered while it runs", async () => {
		const stack = await gated();
		stack.approve();
		const gate = stack.holdAt(heldTool);
		await stack.agent({ run_in_background: true, thinking: "low" });
		const id = await expectHeld(gate);
		const steer = vi.fn(async () => {});
		Object.assign(stack.manager.getRecord(id)!.session!, { steer });
		await stack.execute("steer_subagent", { agent_id: id, message: "narrow it" });
		expect(steer).toHaveBeenCalledExactlyOnceWith("narrow it");
		gate.release();
	});
});

describe("what asks", () => {
	it("is each call on its own: two approved calls both start", async () => {
		const stack = await gated();
		stack.approve();
		await stack.finished({ thinking: "max" });
		await stack.finished({ thinking: "max" });
		expect(stack.select).toHaveBeenCalledTimes(2);
		expect(stack.starts()).toBe(2);
	});

	it.each(["", " "])("is not a blank `thinking` %j, which no launch path forwards", async (thinking) => {
		const stack = await gated();
		const registry = (globalThis as any)[Symbol.for("pi-subagents:manager")];
		const root = await stack.finished({ thinking });
		await stack.child(root.id, { thinking });
		for (const launch of [
			() => registry.spawn(stack.pi, stack.context, WORKER, "x", { thinkingLevel: thinking }),
			() =>
				stack.busHandlers.get("subagents:rpc:spawn")!({
					requestId: "blank",
					type: WORKER,
					prompt: "x",
					options: { thinkingLevel: thinking },
				}),
		]) {
			const gate = stack.holdAt(heldTool);
			await launch();
			await expectHeld(gate);
			gate.release();
		}
		expect(vi.mocked(stack.runAgent).mock.calls.map((call) => call[3].thinkingLevel)).toEqual(Array(4).fill(undefined));
		expect(stack.select).not.toHaveBeenCalled();
	});
});

describe("paths that can't carry an approval", () => {
	it("refuses a scheduled override before writing a job", async () => {
		const stack = await gated();
		const result = await stack.agent({ schedule: "+1h", model: "test/x", thinking: "max" });
		expect(result.content[0].text).toMatch(/model and thinking override refused: a scheduled launch/);
		expect(stack.scheduler.list()).toEqual([]);
		expect(stack.select).not.toHaveBeenCalled();
		expect(stack.quota.asked).toBe(0);
		expect(stack.starts()).toBe(0);
	});

	it("fails a quota-blocked override instead of parking it", async () => {
		const stack = await gated();
		stack.approve();
		stack.quota.blocked = true;
		await expect(stack.agent({ run_in_background: true, model: "test/x" })).rejects.toThrow(
			/Agent model override refused: it can't be queued for a quota reset\. Start a new agent.*was not started/s,
		);
		expect(stack.scheduler.list()).toEqual([]);
		expect(stack.starts()).toBe(0);
	});

	it("refuses the same way over the registry and RPC spawns, which can't ask", async () => {
		const stack = await gated();
		const registry = (globalThis as any)[Symbol.for("pi-subagents:manager")];
		const cases = [{ model: "test/x" }, { model: models[1] }, { thinkingLevel: "off" }];
		for (const [i, options] of cases.entries()) {
			const refusal = /override refused: this spawn can't ask the owner/;
			expect(() => registry.spawn(stack.pi, stack.context, WORKER, "x", options)).toThrow(refusal);
			await stack.busHandlers.get("subagents:rpc:spawn")!({
				requestId: `r${i}`,
				type: WORKER,
				prompt: "x",
				options,
			});
			expect(stack.emitted).toContainEqual({
				event: `subagents:rpc:spawn:reply:r${i}`,
				payload: { success: false, error: expect.stringMatching(refusal) },
			});
		}
		const child = { ...stack.context, sessionManager: { getSessionId: () => "a-child" } };
		expect(() => registry.spawn(stack.pi, child, WORKER, "x", {})).toThrow(/active root session/);
		expect(stack.starts()).toBe(0);
		expect(stack.quota.asked).toBe(0);

		// An ordinary spawn still starts, and a caller can't forge what an approval records.
		const gate = stack.holdAt(heldTool);
		const id = registry.spawn(stack.pi, stack.context, WORKER, "x", { overridden: true, baselineModel: models[2] });
		await expectHeld(gate);
		expect(stack.manager.getRecord(id)).not.toHaveProperty("overridden", true);
		expect(stack.manager.getRecord(id)?.baselineModel).toBeUndefined();
		gate.release();
	});

	it("fails closed in a worker that survives a reload", async () => {
		const stack = await gated();
		stack.approve();
		const parent = await stack.finished();
		await stack.lifecycle.get("session_shutdown")!({ type: "session_shutdown", reason: "reload" }, stack.context);
		const result = await stack.nested(parent.id, { thinking: "max" });
		expect(result.content[0]!.text).toMatch(/override refused: no trusted root UI/);
		expect(stack.select).not.toHaveBeenCalled();
		expect(stack.starts()).toBe(1);
	});
});

describe("approved tiers", () => {
	it("names the override when a nested one meets an exhausted quota", async () => {
		const stack = await gated();
		stack.approve();
		setModelTiers({ pair: ["test/x"] }, {});
		onTestFinished(() => setModelTiers(undefined, undefined));
		const parent = await stack.finished();
		stack.quota.blocked = true;
		const result = await stack.nested(parent.id, { model: "@pair" });
		expect(result.content[0]!.text).toMatch(/model or thinking override refused: it can't be queued.*was not started/s);
	});

	it.each([
		["root", { model: "@pair" }],
		["root with `thinking` alone", { thinking: "low" }],
		["nested", { model: "@pair" }],
	])("fails rather than falling back once unavailable: %s", async (name, params) => {
		const stack = await gated();
		setModelTiers({ pair: ["test/x"] }, {});
		setAgentModels({ [WORKER]: "@pair" });
		onTestFinished(() => {
			setModelTiers(undefined, undefined);
			setAgentModels(undefined);
		});
		const parent = name === "nested" ? await stack.finished({ resume: undefined, model: undefined }) : undefined;
		// The member goes away between the question and admission.
		stack.select.mockImplementation(async () => {
			stack.available.splice(1, 1);
			return "Approve once";
		});
		const before = stack.starts();
		const launch = parent ? stack.nested(parent.id, params) : stack.agent({ run_in_background: false, ...params });
		const outcome = await launch.then(
			(result) => result.content[0]!.text,
			(error: Error) => error.message,
		);
		expect(outcome).toMatch(/@pair is unavailable, and this run may not fall back/);
		expect(stack.starts()).toBe(before);
	});
});

describe("what descendants of a one-off `model` inherit", () => {
	it("is the model the launch had without it, through two nested levels", async () => {
		const stack = await gated();
		stack.approve();
		const parent = await stack.finished({ model: "test/one-off" });
		expect(parent.baselineModel).toBe(models[0]);
		expect(await stack.child(parent.id, { model: "test/x" })).toBe(models[1]);
		const childId = vi.mocked(stack.runAgent).mock.calls.at(-1)![3].agentId!;
		expect(await stack.child(childId)).toBe(models[0]);
	});

	it("is nothing when that route is an error: only a child with its own model starts", async () => {
		const stack = await gated();
		stack.approve();
		setModelTiers({}, { onUnmapped: "error" });
		setAgentModels({ [WORKER]: "@unmapped" });
		onTestFinished(() => {
			setModelTiers(undefined, undefined);
			setAgentModels(undefined);
		});
		const parent = await stack.finished({ model: "test/one-off" });
		setAgentModels(undefined);
		const refused = await stack.nested(parent.id, {});
		expect(refused.content[0]!.text).toMatch(/model override refused: no safe parent fallback/);
		setAgentModels({ [WORKER]: "test/x" });
		expect(await stack.child(parent.id)).toBe(models[1]);
		expect(stack.starts()).toBe(2);
	});
});

describe("the question", () => {
	const selection = () => ({ source: "param" as const, outcome: "resolved" as const, model: undefined });
	const route = { agentType: WORKER, parentModel: undefined, registry: {} as never, cwd: "/tmp" };
	function policy() {
		const clock = new FakeClock();
		const overrides = new OverridePolicy(true, clock);
		const select = vi.fn<(title: string, choices: string[], opts: object) => Promise<string | undefined>>();
		const root = { hasUI: true, ui: { select } } as never;
		overrides.bind(root);
		const ask = (signal?: AbortSignal, prompt = "review") =>
			overrides.approve({ caller: "root", prompt, selection: selection(), route }, { thinking: "max" }, signal);
		return { clock, overrides, select, root, ask };
	}
	const refused = /thinking override refused: denied, cancelled or timed out/;

	it("shows the fields, route, caller, target and a marked, shortened assignment", async () => {
		const { select, ask } = policy();
		select.mockResolvedValue("Approve once");
		await ask(undefined, "a".repeat(1000));
		const [title, choices] = select.mock.calls[0]!;
		expect(choices).toEqual(["Deny", "Approve once"]);
		expect(JSON.parse(title.slice(title.indexOf("\n") + 1))).toEqual({
			assignment: `${"a".repeat(400)} [truncated, 600 more characters]`,
			caller: "root",
			target: WORKER,
			route: "session default",
			model: null,
			thinking: "max",
		});
	});

	it("refuses on denial, a failed dialog and without a UI", async () => {
		const { overrides, select, ask } = policy();
		select.mockResolvedValueOnce("Deny").mockRejectedValueOnce(new Error("closed"));
		await expect(ask()).rejects.toThrow(refused);
		await expect(ask()).rejects.toThrow(refused);
		overrides.bind();
		await expect(ask()).rejects.toThrow(/no trusted root UI/);
		overrides.bind({ hasUI: false } as never);
		await expect(ask()).rejects.toThrow(/no trusted root UI/);
	});

	it.each(["cancel", "timeout", "rebind"])("refuses on %s, even if the dialog stays open", async (kind) => {
		const { clock, overrides, select, root, ask } = policy();
		select.mockReturnValue(new Promise(() => {}));
		const call = new AbortController();
		const answer = expect(ask(call.signal)).rejects.toThrow(refused);
		await vi.waitFor(() => expect(select).toHaveBeenCalled());
		if (kind === "cancel") call.abort();
		else if (kind === "timeout") await clock.advance(60_000);
		else overrides.bind(root);
		await answer;
	});

	it("shows one dialog at a time, and never opens one for a call cancelled while waiting", async () => {
		const { select, ask } = policy();
		const replies: ((choice: string) => void)[] = [];
		select.mockImplementation(() => new Promise((resolve) => replies.push(resolve)));
		const first = ask();
		const cancelled = new AbortController();
		const second = expect(ask(cancelled.signal)).rejects.toThrow(refused);
		const third = ask();
		await vi.waitFor(() => expect(select).toHaveBeenCalledOnce());
		cancelled.abort();
		await second;
		await expect(ask(AbortSignal.abort())).rejects.toThrow(refused);
		expect(select).toHaveBeenCalledOnce();
		replies[0]!("Approve once");
		await first;
		await vi.waitFor(() => expect(select).toHaveBeenCalledTimes(2));
		replies[1]!("Approve once");
		await expect(third).resolves.toEqual({ overridden: true });
	});
});
