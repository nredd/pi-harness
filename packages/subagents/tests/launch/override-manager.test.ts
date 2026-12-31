import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { selectModel } from "../../src/model-selection.ts";
import { setModelTiers } from "../../src/model-tiers.ts";
import { OverridePolicy } from "../../src/override-policy.ts";
import { resetBudgetForTests, setBudgetPolicy } from "../../src/process-budget.ts";
import { flush } from "../fixtures/boot-extension.ts";
import { bootLaunchStack, expectHeld, heldTool, warmLaunchStack } from "../fixtures/launch-stack.ts";

beforeAll(() => warmLaunchStack());

async function protectedStack() {
	const stack = await bootLaunchStack();
	const overrides = new OverridePolicy(true);
	Object.assign(stack.manager, { overrides });
	overrides.bind(stack.context);
	return stack;
}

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
	const inspect = () => stack.commands.get("agents").handler("overrides", stack.context);
	const editor = vi.mocked(stack.context.ui.editor);
	await inspect();
	expect(editor.mock.calls.at(-1)?.[1]).toContain("No override decisions");
	const result = await stack.agent({ schedule: "5m", thinking: "max", prompt: "secret assignment" });
	expect(result.content[0].text).toContain("recurring schedule");
	expect(stack.select).not.toHaveBeenCalled();
	await inspect();
	const audit = editor.mock.calls.at(-1)?.[1];
	expect(audit).toContain("recurring schedule");
	expect(audit).not.toContain("secret assignment");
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
	const confirm = () => manager.overrides.approve("root", type, "go", { thinking: "low" }, selection);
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
		const overrideClaim = await manager.overrides.approve("rpc", type, "go", { model: "test/one" }, selection);
		const id = manager.spawn(pi, context, type, "go", {
			description: "review",
			modelSelection: selection,
			overrideClaim,
		});
		expect(manager.getRecord(id)?.baselineModel).toBeNull();
	},
);
