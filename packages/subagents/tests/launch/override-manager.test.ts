import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { publishLivePi } from "../../src/detached-results.ts";
import { setScopeModelsEnabled } from "../../src/model-scope.ts";
import { selectModel } from "../../src/model-selection.ts";
import { setModelTiers } from "../../src/model-tiers.ts";
import { OverridePolicy } from "../../src/override-policy.ts";
import { resetBudgetForTests, setBudgetPolicy } from "../../src/process-budget.ts";
import { cleanupWorktree, createWorktree } from "../../src/worktree.ts";
import { flush } from "../fixtures/boot-extension.ts";
import { bootLaunchStack, expectHeld, heldTool, warmLaunchStack } from "../fixtures/launch-stack.ts";

vi.mock("../../src/worktree.ts", async (original) => ({
	...(await original<typeof import("../../src/worktree.ts")>()),
	createWorktree: vi.fn(),
	cleanupWorktree: vi.fn(),
}));

beforeAll(() => warmLaunchStack());

function protectedStack() {
	return bootLaunchStack({ globalSettings: { requireOverrideApproval: true } });
}

it("routes fresh requests from surviving workers to the new root policy", async () => {
	const { pi, manager } = await bootLaunchStack();
	expect(manager.overrides.enabled).toBe(false);
	manager.overrides.bind();
	manager.detach();
	const policy = new OverridePolicy(true);
	const withdraw = publishLivePi({ ...pi }, policy);
	onTestFinished(withdraw);
	expect(manager.overrides).toBe(policy);
});

it("does not inherit a caller-supplied context through the public registry", async () => {
	const { registry, pi, context, manager } = await protectedStack();
	const external = { ...context, model: { provider: "once", id: "big" } };
	const child = { ...external, sessionManager: { getSessionId: () => "child" } };
	expect(() => registry.spawn(pi, child, "general-purpose", "go", { description: "child" })).toThrow(
		/active root session/,
	);
	expect([...manager.records()]).toHaveLength(0);
	const id = registry.spawn({ ...pi }, external, "general-purpose", "go", { description: "root" });
	expect(manager.getRecord(id)!.modelSelection?.model).toEqual(context.model);
});

it("rejects forged selection metadata and direct overrides before creating a record", async () => {
	const { pi, context, manager } = await protectedStack();
	const options = { description: "review" };
	const spawn = (extra: object) => manager.spawn(pi, context, "general-purpose", "go", { ...options, ...extra });
	expect(() => spawn({ thinkingLevel: "off" })).toThrow(/thinking override refused/);
	expect(() => spawn({ modelSelection: { source: "definition", model: context.model } })).toThrow(
		/model override refused/,
	);
	const selection = selectModel({
		agentType: "another",
		parentModel: context.model,
		registry: context.modelRegistry,
		cwd: context.cwd,
	});
	expect(() => spawn({ modelSelection: selection })).toThrow(/model override refused/);
	expect([...manager.records()]).toHaveLength(0);
});

it.each([
	["background", true, false],
	["background", true, true],
	["foreground", false, false],
	["foreground", false, true],
] as const)("rechecks a delayed approved %s resume (%s, session switched: %s)", async (_name, background, switched) => {
	const stack = await protectedStack();
	const { manager, context, select } = stack;
	const { resumeAgent } = await import("../../src/agent-runner.ts");
	const done = stack.holdAt(heldTool);
	await stack.agent({ run_in_background: true });
	const id = await expectHeld(done);
	const record = manager.getRecord(id)!;
	done.release();
	await record.promise;
	record.overrideRequest = { thinking: "max" };
	select.mockResolvedValue("Approve once");

	// Another run holds the only slot, so the approved resume has to wait.
	onTestFinished(() => resetBudgetForTests());
	if (background) manager.setMaxConcurrent(1);
	else setBudgetPolicy({ maxActive: 1, nestedReserve: 0, maxDepth: 1 });
	const busy = stack.holdAt(heldTool);
	await stack.agent({ run_in_background: true });
	await expectHeld(busy);
	const next = stack.holdAt(heldTool);
	const resumed = stack.agent({ resume: id, prompt: "next round", run_in_background: background });
	await flush();
	expect(record.status).toBe("queued");
	if (switched) context.sessionManager.getSessionId = () => "another";
	busy.release();

	if (switched) {
		await resumed;
		await vi.waitFor(() => expect(record.status).toBe("error"));
		expect(record.error).toMatch(/thinking override refused: stale queued dispatch/);
		expect(record.budgetLease).toBeUndefined();
		expect(resumeAgent).not.toHaveBeenCalled();
	} else {
		expect(await expectHeld(next)).toBe(id);
		next.release();
		await resumed;
		await record.promise;
		expect(record.status).toBe("completed");
	}
});

it("shows local decisions without the assignment and refuses recurring overrides before prompting", async () => {
	const stack = await protectedStack();
	const inspect = () => stack.commands.get("agents").handler("audit", stack.context);
	const editor = vi.mocked(stack.context.ui.editor);
	await inspect();
	expect(editor.mock.calls.at(-1)?.[1]).toContain('"events":[]');
	const result = await stack.agent({ schedule: "5m", thinking: "max", prompt: "secret assignment" });
	expect(result.content[0].text).toContain("recurring schedule");
	expect(stack.select).not.toHaveBeenCalled();
	await inspect();
	const audit = editor.mock.calls.at(-1)?.[1];
	expect(audit).toContain("recurring schedule");
	expect(audit).not.toContain("secret assignment");
});

it("audits explicit root and RPC selection failures without leaking their diagnostics", async () => {
	const stack = await protectedStack();
	const request = { model: "synthetic/missing", thinking: "max" };
	const root = await stack.agent(request);
	expect(root.isError).toBe(true);
	await stack.busHandlers.get("subagents:rpc:spawn")!({
		requestId: "missing",
		type: "general-purpose",
		prompt: "private assignment",
		options: { model: request.model, thinkingLevel: request.thinking },
	});
	const events = stack.manager.roster.audit(stack.context.sessionManager.getSessionId());
	expect(events).toHaveLength(2);
	expect(events.map((event) => event.caller)).toEqual(["root", expect.stringMatching(/^rpc\//)]);
	for (const event of events)
		expect(event.data).toMatchObject({
			source: "param",
			thinking: "max",
			effective: "unknown",
			outcome: "selection failed",
			reason: "model not found",
		});
	expect(JSON.stringify(events)).not.toContain("synthetic/missing");
	expect(stack.select).not.toHaveBeenCalled();
	expect([...stack.manager.records()]).toHaveLength(0);
});

it("sanitizes an invalid RPC target when the registry is unavailable", async () => {
	const stack = await protectedStack();
	const registry = stack.context.modelRegistry;
	stack.context.modelRegistry = undefined;
	try {
		await stack.busHandlers.get("subagents:rpc:spawn")!({
			requestId: "invalid",
			type: 3,
			prompt: "private",
			options: { model: "synthetic/model" },
		});
		expect(stack.manager.roster.audit(stack.context.sessionManager.getSessionId()).at(-1)?.data).toMatchObject({
			reason: "registry unavailable",
			outcome: "selection failed",
			source: "param",
		});
	} finally {
		stack.context.modelRegistry = registry;
	}
});

it("records a scope refusal before root or RPC admission", async () => {
	const stack = await protectedStack();
	onTestFinished(() => setScopeModelsEnabled(false));
	const models = [
		{ provider: "synthetic", id: "blocked", name: "blocked" },
		{ provider: "synthetic", id: "allowed", name: "allowed" },
	];
	stack.context.modelRegistry.find = (provider: string, id: string) =>
		models.find((model) => provider === model.provider && id === model.id);
	stack.context.modelRegistry.getAll = () => models;
	stack.context.modelRegistry.getAvailable = () => models;
	mkdirSync(join(stack.context.cwd, ".pi"), { recursive: true });
	writeFileSync(
		join(stack.context.cwd, ".pi", "settings.json"),
		JSON.stringify({ enabledModels: ["synthetic/allowed"] }),
	);
	setScopeModelsEnabled(true);
	const result = await stack.agent({ model: "synthetic/blocked" });
	expect(result.isError).toBe(true);
	await stack.busHandlers.get("subagents:rpc:spawn")!({
		requestId: "blocked",
		type: "general-purpose",
		prompt: "do work",
		options: { model: "synthetic/blocked" },
	});
	const events = stack.manager.roster.audit(stack.context.sessionManager.getSessionId());
	expect(events.map((event) => event.caller)).toEqual(["root", expect.stringMatching(/^rpc\//)]);
	for (const event of events)
		expect(event.data).toMatchObject({
			reason: "model not in scope",
			outcome: "selection failed",
			effective: "unknown",
			source: "param",
		});
	expect(stack.select).not.toHaveBeenCalled();
	expect([...stack.manager.records()]).toHaveLength(0);
});

it("keeps each RPC start attributed to its approved invocation", async () => {
	const stack = await protectedStack();
	stack.select.mockResolvedValue("Approve once");
	const callers: string[] = [];
	for (const requestId of ["first", "second"]) {
		const gate = stack.holdAt(heldTool);
		stack.bus.emit("subagents:rpc:spawn", {
			requestId,
			type: "general-purpose",
			prompt: "rpc",
			options: { thinkingLevel: "max" },
		});
		await expectHeld(gate);
		const events = stack.manager.roster.audit(stack.context.sessionManager.getSessionId()).slice(-2);
		expect(events.map((event) => event.data)).toMatchObject([{ outcome: "approved once" }, { outcome: "started" }]);
		expect(events[0]?.caller).toMatch(/^rpc\//);
		expect(events[1]?.caller).toBe(events[0]?.caller);
		callers.push(events[0]!.caller);
		gate.release();
	}
	expect(new Set(callers).size).toBe(2);
});

it("accepts a branch definition's own default effort without consulting the global definition", async () => {
	const { manager, pi, context, select } = await protectedStack();
	const type = "general-purpose";
	const selection = selectModel({
		agentType: type,
		definitionThinking: "high",
		parentModel: context.model,
		registry: context.modelRegistry,
		cwd: context.cwd,
	});
	if (typeof selection === "string") throw new Error(selection);
	const id = manager.spawn(pi, context, type, "go", {
		description: "branch",
		thinkingLevel: "high",
		modelSelection: selection,
	});
	expect(manager.getRecord(id)?.overrideRequest).toBeUndefined();
	expect(select).not.toHaveBeenCalled();
});

it("consumes before a failed start and accepts only a new decision", async () => {
	const { pi, context, manager, select } = await protectedStack();
	const type = "general-purpose";
	const selection = selectModel({
		agentType: type,
		parentModel: context.model,
		registry: context.modelRegistry,
		cwd: context.cwd,
	});
	if (typeof selection === "string") throw new Error(selection);
	select.mockResolvedValue("Approve once");
	const confirm = () =>
		manager.overrides.approve({ caller: "root", type, prompt: "go", selection }, { thinking: "low" });
	const overrideClaim = await confirm();
	const options = { description: "read", thinkingLevel: "low" as const, overrideClaim, modelSelection: selection };
	const fail = vi.fn(() => {
		throw new Error("failed start");
	});
	const start = () => manager.spawn(pi, context, type, "go", { ...options, onPrepare: fail });
	expect(start).toThrow(/failed start/);
	expect(start).toThrow(/spent/);
	expect(fail).toHaveBeenCalledTimes(1);
	options.overrideClaim = await confirm();
	expect(start).toThrow(/failed start/);
	expect(select).toHaveBeenCalledTimes(2);
});

it.each([undefined, "@unmapped"])(
	"does not expose an override without a usable default (%s)",
	async (definitionModel) => {
		const { pi, context, manager, select } = await protectedStack();
		const type = "general-purpose";
		setModelTiers({}, { onUnmapped: "error" });
		const model = { id: "one", provider: "test", name: "one" };
		const selection = selectModel({
			agentType: type,
			definitionModel,
			parentModel: undefined,
			paramModel: "test/one",
			registry: { find: () => model, getAll: () => [model], getAvailable: () => [model] },
			cwd: context.cwd,
		});
		if (typeof selection === "string") throw new Error(selection);
		select.mockResolvedValue("Approve once");
		const overrideClaim = await manager.overrides.approve(
			{ caller: "root", type, prompt: "go", selection },
			{ model: "test/one" },
		);
		const id = manager.spawn(pi, context, type, "go", {
			description: "review",
			modelSelection: selection,
			overrideClaim,
		});
		expect(manager.getRecord(id)?.baselineModel).toBeNull();
	},
);

it.each([
	["immediate", false, false],
	["immediate", false, true],
	["queued background", true, false],
	["queued background", true, true],
] as const)("rechecks an approved %s start after its worktree copy (queued: %s, switched: %s)", async (...args) => {
	const [, queued, switched] = args;
	const stack = await protectedStack();
	const { manager, pi, context, select } = stack;
	const { runAgent } = await import("../../src/agent-runner.ts");
	const type = "general-purpose";
	const selection = selectModel({
		agentType: type,
		parentModel: context.model,
		registry: context.modelRegistry,
		cwd: context.cwd,
	});
	if (typeof selection === "string") throw new Error(selection);
	select.mockResolvedValue("Approve once");
	const overrideClaim = await manager.overrides.approve(
		{ caller: "root", type, prompt: "go", selection },
		{ thinking: "low" },
	);

	onTestFinished(() => {
		vi.mocked(createWorktree).mockReset();
		vi.mocked(cleanupWorktree).mockReset();
	});
	const copy = { path: context.cwd, workPath: context.cwd, branch: "b", baseSha: "a", repoRoot: context.cwd };
	vi.mocked(createWorktree).mockImplementation(async () => {
		if (switched) context.sessionManager.getSessionId = () => "another";
		return copy;
	});
	vi.mocked(cleanupWorktree).mockResolvedValue({ hasChanges: false });
	manager.setMaxConcurrent(1);
	const busy = stack.holdAt(heldTool);
	if (queued) {
		await stack.agent({ run_in_background: true });
		await expectHeld(busy);
	}
	const launched = queued ? 1 : 0;
	const next = queued ? undefined : busy;

	const id = manager.spawn(pi, context, type, "go", {
		description: "isolated",
		thinkingLevel: "low",
		overrideClaim,
		modelSelection: selection,
		isolation: "worktree",
		isBackground: true,
	});
	const record = manager.getRecord(id)!;
	const startup = manager.awaitStartup(id);
	const gate = queued ? stack.holdAt(heldTool) : next!;
	if (queued) busy.release();

	if (switched) {
		if (queued) {
			await vi.waitFor(() => expect(record.status).toBe("error"));
		} else {
			await expect(startup).rejects.toThrow(/stale queued dispatch/);
			expect(manager.getRecord(id)).toBeUndefined();
		}
		if (queued) expect(record.error).toMatch(/stale queued dispatch/);
		expect(cleanupWorktree).toHaveBeenCalledExactlyOnceWith(expect.anything(), context.cwd, copy, "isolated");
		expect(record.budgetLease).toBeUndefined();
		expect(runAgent).toHaveBeenCalledTimes(launched);
	} else {
		expect(await expectHeld(gate)).toBe(id);
		// The runner asks again once its own setup is done.
		const recheck = vi.mocked(runAgent).mock.calls.at(-1)![3].recheckOverride!;
		expect(recheck).not.toThrow();
		context.sessionManager.getSessionId = () => "another";
		expect(recheck).toThrow(/stale queued dispatch/);
		gate.release();
		await record.promise;
		expect(record.status).toBe("completed");
	}
});
