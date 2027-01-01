import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { setAgentModels } from "../src/model-resolver.ts";
import {
	admitModelSelection,
	type ModelSelection,
	type ModelSelectionRequest,
	selectModel,
} from "../src/model-selection.ts";
import { setModelTiers, setRouterTiers } from "../src/model-tiers.ts";
import { createNestedSubagentTools } from "../src/nested-tools.ts";
import { resolveStorePath, ScheduleStore } from "../src/schedule-store.ts";
import { bootLaunchStack, expectHeld, heldTool, warmLaunchStack } from "./fixtures/launch-stack.ts";
import { OWNED_TRANSCRIPT } from "./fixtures/writer-claim.ts";

beforeAll(() => warmLaunchStack());

const WORKER = "general-purpose";

/** A runs on an approved override while its configured route is `route`; `blocked` refs are over quota. */
async function overriddenParent(route: string, resolution = {}) {
	const stack = await bootLaunchStack({ globalSettings: { requireOverrideApproval: true } });
	const { manager, pi, context, select } = stack;
	const { runAgent } = await import("../src/agent-runner.ts");
	const models = ["session", "x", "y", "one-off"].map((id) => ({ provider: "test", id, name: id }));
	const registry = {
		find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
		getAll: () => models,
		getAvailable: () => models,
	};
	Object.assign(context, { modelRegistry: registry, model: models[0] });
	const blocked = new Set<string>();
	const admitted: string[] = [];
	const stop = pi.events.on("router:rpc:admit", (data: unknown) => {
		const { requestId, model } = data as { requestId: string; model: string };
		admitted.push(model);
		// A known reset lets a blocked background launch park.
		const reply = blocked.has(model) ? { ok: false, resetAt: stack.clock.now() + 60_000 } : { ok: true };
		pi.events.emit(`router:rpc:admit:reply:${requestId}`, { success: true, data: reply });
	});
	setModelTiers({ pair: ["test/x", "test/y"], gone: ["test/missing"] }, resolution);
	setAgentModels({ [WORKER]: route });
	onTestFinished(() => {
		stop();
		setModelTiers(undefined, undefined);
		setAgentModels(undefined);
	});
	const { overrides } = manager;
	select.mockResolvedValue("Approve once");

	const selection = selectModel({
		agentType: WORKER,
		paramModel: "test/one-off",
		parentModel: context.model,
		registry: context.modelRegistry,
		cwd: context.cwd,
	});
	if (typeof selection === "string") throw new Error(selection);
	const overrideClaim = await overrides.approve(
		{ caller: "root", type: WORKER, prompt: "go", selection },
		{ model: "test/one-off" },
	);
	const gate = stack.holdAt(heldTool);
	const parentId = manager.spawn(pi, context, WORKER, "go", {
		description: "A",
		modelSelection: selection,
		overrideClaim,
		isBackground: true,
	});
	await expectHeld(gate);
	setAgentModels(undefined);
	// A's session runs on the one-off model, which its descendants see as `ctx.model`.
	const childContext = { ...context, model: models[3] };

	/** Launch from `parent` through its real nested `Agent` tool and report what the runner was handed. */
	async function nested(parent: string, params: object = {}) {
		const agent = createNestedSubagentTools({
			manager,
			pi,
			parentAgentId: parent,
			depth: manager.getRecord(parent)!.depth!,
			maxSubagentDepth: 5,
			allowedSubagents: "all",
			configCwd: context.cwd,
			projectTrusted: true,
		}).find((tool) => tool.name === "Agent")!;
		const child = stack.holdAt(heldTool);
		const before = vi.mocked(runAgent).mock.calls.length;
		const result = agent.execute(
			"nested",
			{ subagent_type: WORKER, description: "child", prompt: "work", run_in_background: true, ...params },
			undefined,
			undefined,
			childContext,
		);
		const answer = (await result) as { isError?: boolean; content: { text: string }[] };
		if (answer.isError) return { id: "", model: undefined, text: answer.content[0]!.text, options: undefined };
		const id = await expectHeld(child);
		const options = vi.mocked(runAgent).mock.calls[before]![3];
		return { id, model: options.modelSelection.model?.id, text: answer.content[0]!.text, options };
	}
	return { stack, manager, parentId, nested, blocked, admitted };
}

it.each(["nested", "rpc", "reopen"])("refuses a %s tier that becomes unavailable during admission", async (path) => {
	const { stack, manager, parentId, nested, admitted } = await overriddenParent("test/session", { routerTiers: true });
	// The router previews a member but returns no resolved model at admission.
	setRouterTiers({ portable: [{ model: "test/x" }] });
	const refusal = /stale queued dispatch/;
	if (path === "nested") {
		expect((await nested(parentId, { model: "@portable" })).text).toMatch(refusal);
	} else if (path === "rpc") {
		await stack.busHandlers.get("subagents:rpc:spawn")!({
			requestId: "tier",
			type: WORKER,
			prompt: "work",
			options: { model: "@portable" },
		});
		expect(stack.emitted).toContainEqual({
			event: "subagents:rpc:spawn:reply:tier",
			payload: { success: false, error: expect.stringMatching(refusal) },
		});
	} else {
		const sessionFile = join(stack.context.cwd, "spent.jsonl");
		writeFileSync(sessionFile, OWNED_TRANSCRIPT);
		manager.rememberTombstone({
			id: "spent",
			handle: "spent",
			type: WORKER,
			description: "spent override",
			completedAt: 0,
			sessionFile,
			overrideRequest: { model: "test/one-off" },
		});
		setAgentModels({ [WORKER]: "@portable" });
		Object.assign(stack.context, { model: undefined });
		expect((await stack.agent({ resume: "spent" })).content[0].text).toMatch(refusal);
	}
	expect(admitted).toEqual(["router/portable"]);
	expect((await import("../src/agent-runner.ts")).runAgent).toHaveBeenCalledTimes(1);
});

it.each([true, false])(
	"refuses an approved nested tier before probing its inherited baseline (baseline blocked: %s)",
	async (baselineBlocked) => {
		const { parentId, nested, blocked, admitted, stack } = await overriddenParent("@pair", { routerTiers: true });
		setRouterTiers({ portable: [{ model: "test/x" }] });
		if (baselineBlocked) blocked.add("test/x").add("test/y");
		expect((await nested(parentId, { model: "@portable" })).text).toMatch(/stale queued dispatch/);
		expect(admitted).toEqual(["router/portable"]);
		expect(stack.scheduler.list()).toEqual([]);
		expect((await import("../src/agent-runner.ts")).runAgent).toHaveBeenCalledTimes(1);
	},
);

it("allows member failover within both approved and configured tiers", async () => {
	const { parentId, nested, blocked } = await overriddenParent("test/session");
	blocked.add("test/x");
	expect((await nested(parentId, { model: "@pair" })).model).toBe("y");
	setAgentModels({ [WORKER]: "@pair" });
	expect((await nested(parentId)).model).toBe("y");
});

it.each(["inherited", "own"].flatMap((tier) => ["root", "binding"].map((change) => ({ tier, change }))))(
	"probes no further member of the $tier tier once the root changes during baseline admission ($change)",
	async ({ tier, change }) => {
		const inherited = tier === "inherited";
		const { parentId, nested, blocked, admitted, stack } = await overriddenParent(inherited ? "@pair" : "test/session");
		blocked.add("test/x");
		onTestFinished(
			stack.pi.events.on("router:rpc:admit", () => {
				if (change === "root") stack.context.sessionManager.getSessionId = () => "changed";
				else setModelTiers({ pair: ["test/x", "test/one-off"] }, {});
			}),
		);
		const params = inherited ? { thinking: "low" } : { model: "@pair" };
		expect((await nested(parentId, params)).text).toMatch(/stale queued dispatch/);
		expect(admitted).toEqual(["test/x"]);
		expect((await import("../src/agent-runner.ts")).runAgent).toHaveBeenCalledTimes(1);
	},
);

it.each([
	{ baselineBlocked: true, extraDepth: false },
	{ baselineBlocked: false, extraDepth: false },
	{ baselineBlocked: false, extraDepth: true },
])(
	"refuses an unavailable inherited tier before probing its baseline ($baselineBlocked, $extraDepth)",
	async ({ baselineBlocked, extraDepth }) => {
		const { parentId, nested, blocked, admitted, stack } = await overriddenParent("@pair", { routerTiers: true });
		setRouterTiers({ portable: [{ model: "test/x" }] });
		setAgentModels({ [WORKER]: "@portable" });
		const b = await nested(parentId, { model: "test/one-off" });
		setAgentModels(undefined);
		const parent = extraDepth ? await nested(b.id, { model: "test/one-off" }) : b;
		if (baselineBlocked) blocked.add("test/x").add("test/y");
		expect((await nested(parent.id, { thinking: "low" })).text).toMatch(/stale queued dispatch/);
		const title = stack.select.mock.lastCall![0];
		expect(JSON.parse(title.slice(title.indexOf("\n") + 1))).toMatchObject({ route: { tier: "portable" } });
		expect(admitted).toEqual(["router/portable"]);
		expect(stack.scheduler.list()).toEqual([]);
		expect((await import("../src/agent-runner.ts")).runAgent).toHaveBeenCalledTimes(extraDepth ? 3 : 2);
	},
);

it("probes no retargeted member of a stale ancestor behind an unchanged tier", async () => {
	const { parentId, nested, admitted } = await overriddenParent("@pair", { routerTiers: true });
	setRouterTiers({ portable: [{ model: "test/x" }] });
	setAgentModels({ [WORKER]: "@portable" });
	const b = await nested(parentId, { model: "test/one-off" });
	setAgentModels(undefined);
	setModelTiers({ pair: ["test/y"] }, { routerTiers: true });
	setRouterTiers({ portable: [{ model: "test/x" }] });
	// `@portable` returns no resolved model, so the child falls back to A's route.
	expect((await nested(b.id)).model).toBe("y");
	expect(admitted).toEqual(["router/portable", "test/y"]);
});

it.each(["confirmation", "admission"].flatMap((during) => [0, 1, 2].map((depth) => ({ during, depth }))))(
	"refuses an inherited tier retargeted during $during (depth: $depth)",
	async ({ during, depth }) => {
		const { parentId, nested, admitted, stack } = await overriddenParent("@pair");
		let parent = parentId;
		for (let level = 0; level < depth; level++) parent = (await nested(parent, { model: "test/one-off" })).id;
		const retarget = () => setModelTiers({ pair: ["test/y"] }, {});
		if (during === "confirmation") {
			stack.select.mockImplementationOnce(async () => {
				retarget();
				return "Approve once";
			});
		} else onTestFinished(stack.pi.events.on("router:rpc:admit", retarget));
		expect((await nested(parent, { thinking: "low" })).text).toMatch(/override refused|stale queued dispatch/);
		// Confirmation leaves nothing to probe; a probe already sent is not repeated.
		expect(admitted).toEqual(during === "confirmation" ? [] : ["test/x"]);
	},
);

it.each([0, 1])("admits only the current members of a retargeted inherited tier (depth: %s)", async (depth) => {
	const { parentId, nested, admitted } = await overriddenParent("@pair");
	let parent = parentId;
	for (let level = 0; level < depth; level++) parent = (await nested(parent, { model: "test/one-off" })).id;
	setModelTiers({ pair: ["test/y"] }, {});
	expect((await nested(parent, { thinking: "low" })).model).toBe("y");
	expect(admitted).toEqual(["test/y"]);
});

it("resolves every ancestor route again, and refuses one that no longer resolves", async () => {
	const { stack } = await overriddenParent("@pair");
	const { modelRegistry: registry, cwd, model: parentModel } = stack.context;
	const route = (definitionModel?: string, parentBaseline?: ModelSelectionRequest): ModelSelectionRequest => ({
		agentType: WORKER,
		definitionModel,
		parentBaseline,
		parentModel,
		registry,
		cwd,
	});
	const select = (request: ModelSelectionRequest) => {
		const selection = selectModel(request);
		if (typeof selection === "string") throw new Error(selection);
		return selection;
	};
	// A removed tier is an error under the strict policy, at every depth.
	const inherited = route(undefined, route("@pair"));
	setModelTiers({ own: ["test/y"] }, { onUnmapped: "error" });
	// A route of its own does not depend on the ancestor, nor does anything inheriting from it.
	const reviewer = route("test/y", inherited);
	expect(select(reviewer).parentBaseline).toBeUndefined();
	expect(select(route(undefined, reviewer)).model?.id).toBe("y");
	// A tier of its own depends on the ancestor only once it has to fall back.
	expect(await admitModelSelection(select(route("@own", inherited)), registry, stack.pi.events)).toBeUndefined();
	const stranded = select(route("@own", inherited));
	const signedOut = { ...registry, getAvailable: () => [] };
	await expect(admitModelSelection(stranded, signedOut, stack.pi.events)).rejects.toThrow(/@pair is unmapped/);
	expect(selectModel(route(undefined, inherited))).toMatch(/@pair is unmapped/);
});

it("allows baseline failover for a thinking-only override", async () => {
	const { parentId, nested, blocked, stack } = await overriddenParent("@pair");
	blocked.add("test/x");
	expect((await nested(parentId, { thinking: "low" })).model).toBe("y");
	// The dialog discloses every member the inherited tier may fail over to.
	const title = stack.select.mock.lastCall![0];
	expect(JSON.parse(title.slice(title.indexOf("\n") + 1))).toMatchObject({
		route: { tier: "pair", members: ["test/x", "test/y"] },
	});
});

/** Launch from the root `Agent` tool; a refusal may be an error result or a thrown failure. */
async function rootLaunch(stack: Awaited<ReturnType<typeof bootLaunchStack>>, params: object) {
	try {
		const result = await stack.agent(params);
		return { isError: Boolean(result.isError), text: result.content[0].text as string };
	} catch (err) {
		return { isError: true, text: (err as Error).message };
	}
}

it.each([true, false])(
	"refuses a root tier that becomes unavailable before probing its fallback (background: %s)",
	async (background) => {
		const { stack, blocked, admitted } = await overriddenParent("test/session", { routerTiers: true });
		setRouterTiers({ portable: [{ model: "test/x" }] });
		blocked.add("test/session");
		const answer = await rootLaunch(stack, { model: "@portable", run_in_background: background });
		expect(answer).toEqual({ isError: true, text: expect.stringMatching(/override refused: .*stale/) });
		expect(admitted).toEqual(["router/portable"]);
		expect(stack.scheduler.list()).toEqual([]);
		expect((await import("../src/agent-runner.ts")).runAgent).toHaveBeenCalledTimes(1);
	},
);

it.each(["session", "route"])("refuses to park a claim whose %s changes during quota admission", async (change) => {
	const { stack, blocked } = await overriddenParent("test/session");
	setAgentModels({ [WORKER]: "test/session" });
	blocked.add("test/session");
	const { sessionManager } = stack.context;
	const { getSessionId } = sessionManager;
	onTestFinished(() => {
		sessionManager.getSessionId = getSessionId;
	});
	// Registered after the fixture's responder; the caller resumes only once both have run.
	const stop = stack.pi.events.on("router:rpc:admit", () => {
		if (change === "session") sessionManager.getSessionId = () => "another-session";
		else setAgentModels({ [WORKER]: "test/y" });
	});
	onTestFinished(stop);
	const answer = await rootLaunch(stack, { thinking: "low", run_in_background: true });
	expect(answer).toEqual({ isError: true, text: expect.stringMatching(/override refused/) });
	expect(stack.scheduler.list()).toEqual([]);
});

it.each(["edit", "disable", "unchanged"])("rechecks a scheduled tier between probes: %s", async (change) => {
	const { stack, blocked, admitted } = await overriddenParent("test/session");
	blocked.add("test/x");
	const answer = await rootLaunch(stack, { model: "@pair", schedule: "+1s", run_in_background: true });
	expect(answer.text).toContain("Scheduled");
	const job = stack.scheduler.list()[0]!;
	const store = new ScheduleStore(resolveStorePath(stack.context.cwd, stack.context.sessionManager.getSessionId()));
	const stop = stack.pi.events.on("router:rpc:admit", () => {
		if (change === "edit") store.update(job.id, { prompt: "changed" });
		if (change === "disable") store.update(job.id, { enabled: false });
	});
	onTestFinished(stop);
	stack.clock.advance(1000);
	await new Promise((resolve) => setImmediate(resolve));
	expect(admitted).toEqual(change === "unchanged" ? ["test/x", "test/y"] : ["test/x"]);
	expect((await import("../src/agent-runner.ts")).runAgent).toHaveBeenCalledTimes(change === "unchanged" ? 2 : 1);
});

it("continues a parked background override only after its own quota clears", async () => {
	const { stack, blocked, admitted } = await overriddenParent("test/session");
	blocked.add("test/x");
	const result = await rootLaunch(stack, { model: "test/x", run_in_background: true });
	expect(result.text).toContain("Queued");
	const gate = stack.holdAt(heldTool);
	blocked.clear();
	stack.clock.advance(Date.parse(stack.scheduler.list()[0]!.schedule) - stack.clock.now());
	const id = await expectHeld(gate);
	expect(stack.manager.getRecord(id)?.modelSelection?.model?.id).toBe("x");
	expect(admitted).toEqual(["test/x", "test/x"]);
	gate.release();
});

it("admits the baseline tier when an unconfigured child launches", async () => {
	const { parentId, nested, blocked, admitted, manager, stack } = await overriddenParent("@pair");
	expect(admitted).toEqual([]);
	blocked.add("test/x");
	const child = await nested(parentId);
	expect(child.model).toBe("y");
	expect(admitted).toEqual(["test/x", "test/y"]);
	const record = manager.getRecord(child.id)!;
	expect(record.modelTier).toBeUndefined();
	// A later confirmation previews the admitted model, not the pre-admission `x`.
	// The fixture session has no model until we supply the admitted runner selection.
	Object.assign(record.session!, { model: child.options!.modelSelection.model });
	record.overrideRequest = { thinking: "low" };
	const recheck = await manager.overrides.confirmResume(record, { prompt: "again", caller: parentId });
	expect(recheck).not.toThrow();
	expect(stack.select).toHaveBeenCalledTimes(2);
});

it("carries the pending baseline through further overrides to a grandchild", async () => {
	const { parentId, nested, blocked } = await overriddenParent("@pair");
	blocked.add("test/x");
	// B is itself overridden, so its baseline is still A's configured tier.
	const b = await nested(parentId, { model: "test/one-off" });
	expect(b.model).toBe("one-off");
	expect((await nested(b.id)).model).toBe("y");
});

it("refuses the child when every baseline member is over quota", async () => {
	const { parentId, nested, blocked, manager } = await overriddenParent("@pair");
	blocked.add("test/x").add("test/y");
	expect((await nested(parentId)).text).toMatch(/exhausted[\s\S]*was not started/);
	expect([...manager.records()].filter((record) => record.parentAgentId === parentId)).toEqual([]);
});

it("falls back to the admitted baseline when the child's own tier is unavailable", async () => {
	const { parentId, nested, blocked } = await overriddenParent("@pair");
	blocked.add("test/x");
	for (const route of ["@gone", "@unmapped"]) {
		setAgentModels({ [WORKER]: route });
		const child = await nested(parentId);
		expect(child.model).toBe("y");
		expect(child.options?.modelSelection.fallback?.used).toBe("test/y");
	}
});

it.each([true, false])(
	"admits the baseline if a child tier disappears after selection (exhausted: %s)",
	async (exhausted) => {
		const { parentId, manager, stack, blocked } = await overriddenParent("@pair");
		blocked.add("test/x");
		if (exhausted) blocked.add("test/y");
		const selection: ModelSelection = {
			source: "param",
			model: stack.context.model,
			outcome: "resolved",
			tierBinding: { kind: "static", tier: "gone", members: ["test/missing"] },
			parentBaseline: manager.getRecord(parentId)!.baselineModel!,
		};
		const block = await admitModelSelection(selection, stack.context.modelRegistry, stack.pi.events);
		if (exhausted) expect(block).toBeDefined();
		else {
			expect(block).toBeUndefined();
			expect(selection.fallback?.used).toBe("test/y");
		}
	},
);

it("admits the parent only when the child ends up on its model", async () => {
	const { parentId, nested, blocked, admitted } = await overriddenParent("@pair");
	blocked.add("test/x").add("test/y");
	setAgentModels({ [WORKER]: "test/session" });
	expect((await nested(parentId)).model).toBe("session");
	expect(admitted).toEqual([]);
	setAgentModels({ [WORKER]: "@gone" });
	expect((await nested(parentId)).text).toMatch(/exhausted[\s\S]*was not started/);
});
