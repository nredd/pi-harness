import { beforeAll, expect, it, vi } from "vitest";
import { selectModel } from "../../src/model-selection.ts";
import { setModelTiers } from "../../src/model-tiers.ts";
import { OverridePolicy } from "../../src/override-policy.ts";
import { bootLaunchStack, warmLaunchStack } from "../fixtures/launch-stack.ts";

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
