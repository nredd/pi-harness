import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../../src/agent-manager.ts";
import { registerAgents } from "../../src/agent-types.ts";
import { realClock } from "../../src/clock.ts";
import { registerRpcHandlers } from "../../src/cross-extension-rpc.ts";
import { createTopLevelLaunch } from "../../src/launch/top-level.ts";
import { type OverrideClaim, OverridePolicy } from "../../src/override-policy.ts";
import { bootPi, ctx as context } from "../fixtures/boot-extension.ts";

const model = { provider: "selection-test", id: "explicit", name: "explicit", api: "test" };
const ctx: ExtensionContext = context({
	cwd: process.cwd(),
	model,
	modelRegistry: {
		find: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
		getAll: () => [model],
		getAvailable: () => [model],
	},
});
const pi: ExtensionAPI = bootPi().pi;
const claim: OverrideClaim = { request: {} };

function setup(enabled = true) {
	const manager = new AgentManager();
	const policy = new OverridePolicy(enabled);
	vi.spyOn(manager, "overrides", "get").mockReturnValue(policy);
	vi.spyOn(manager, "spawn").mockReturnValue("agent-1");
	vi.spyOn(manager, "awaitStartup").mockResolvedValue(undefined);
	vi.spyOn(policy, "approve").mockResolvedValue(claim);
	vi.spyOn(policy, "selectionFailed");
	vi.spyOn(policy, "refuse").mockReturnValue(new Error("Override refused."));
	const launch = createTopLevelLaunch({
		pi,
		manager,
		clock: realClock,
		agentActivity: new Map(),
		reloadCustomAgents: vi.fn(),
		savedSessionChecker: vi.fn(),
		getDefaultJoinMode: vi.fn(),
		joinTurnGroup: vi.fn(),
		eventFields: vi.fn(),
		widget: { markRunning: vi.fn(), ensureTimer: vi.fn(), update: vi.fn() },
		fleet: { ensureTimer: vi.fn(), update: vi.fn() },
	});
	return { manager: vi.mocked(manager, true), ...launch };
}

const spawned = (manager: AgentManager) => vi.mocked(manager.spawn).mock.calls[0]![4];

beforeEach(() => registerAgents(new Map()));
afterEach(() => vi.restoreAllMocks());

describe("synchronous top-level spawn", () => {
	it.each([
		["model", { model: "selection-test/explicit" }, { model: "selection-test/explicit" }],
		["thinkingLevel", { thinkingLevel: "off" }, { thinking: "off" }],
		["a forged claim", { model, overrideClaim: claim }, { model: "selection-test/explicit" }],
	])("refuses %s while approval is required", (_name, options, params) => {
		const { manager, spawnTopLevel } = setup();
		expect(() => spawnTopLevel(pi, ctx, "general-purpose", "x", options)).toThrow("Override refused.");
		expect(manager.overrides.refuse).toHaveBeenCalledExactlyOnceWith(
			params,
			expect.stringContaining("subagents:rpc:spawn"),
			{ caller: "registry", type: "general-purpose" },
		);
		expect(manager.spawn).not.toHaveBeenCalled();
	});

	it.each([null, " "])("starts an unset launch (%j) and strips a forged claim", (thinkingLevel) => {
		const { manager, spawnTopLevel } = setup();
		spawnTopLevel(pi, ctx, "general-purpose", "x", { model: " ", thinkingLevel, overrideClaim: claim });
		expect(spawned(manager)).not.toHaveProperty("overrideClaim");
	});

	it("keeps overrides working when the policy is off", () => {
		const { manager, spawnTopLevel } = setup(false);
		spawnTopLevel(pi, ctx, "general-purpose", "x", { thinkingLevel: "high" });
		expect(spawned(manager).thinkingLevel).toBe("high");
	});
});

describe("awaitable top-level launch", () => {
	it("starts without asking when neither field is passed", async () => {
		const { manager, launchTopLevel } = setup();
		await expect(launchTopLevel(pi, ctx, "general-purpose", "x", undefined)).resolves.toBe("agent-1");
		expect(manager.overrides.approve).not.toHaveBeenCalled();
		expect(manager.awaitStartup).toHaveBeenCalledWith("agent-1");
	});

	it.each([
		["a model reference", { model: "selection-test/explicit" }, { model: "selection-test/explicit" }],
		["a model object", { model }, { model: "selection-test/explicit" }],
		["thinking alone", { thinkingLevel: "max" }, { thinking: "max" }],
	])("asks once for %s and passes the claim on", async (_name, options, params) => {
		const { manager, launchTopLevel } = setup();
		const signal = new AbortController().signal;
		await launchTopLevel(pi, ctx, "general-purpose", "review it", { ...options, signal, overrideClaim: "forged" });
		expect(manager.overrides.approve).toHaveBeenCalledExactlyOnceWith(
			{
				caller: spawned(manager).rpcCaller,
				type: "general-purpose",
				prompt: "review it",
				selection: expect.objectContaining({ model }),
			},
			params,
			signal,
		);
		expect(spawned(manager).overrideClaim).toBe(claim);
		expect(spawned(manager).modelSelection?.model).toBe(model);
	});

	it("binds identical RPC calls separately and ignores forged caller metadata", async () => {
		const { manager, launchTopLevel } = setup();
		const options = { thinkingLevel: "low", rpcCaller: "root" };
		await launchTopLevel(pi, ctx, "general-purpose", "x", options);
		await launchTopLevel(pi, ctx, "general-purpose", "x", options);
		const callers = manager.overrides.approve.mock.calls.map(([call]) => call.caller);
		expect(new Set(callers).size).toBe(2);
		for (const caller of callers) expect(caller).toMatch(/^rpc\/anonymous\//);
		expect(manager.spawn.mock.calls.map((args) => args[4].rpcCaller)).toEqual(callers);
	});

	it("uses the approved values when the caller mutates its options during the question", async () => {
		const { manager, launchTopLevel } = setup();
		const options = { thinkingLevel: "low", requiredTools: ["read"] };
		manager.overrides.approve.mockImplementation(async () => {
			options.thinkingLevel = "max";
			options.requiredTools[0] = "write";
			return claim;
		});
		await launchTopLevel(pi, ctx, "general-purpose", "x", options);
		expect(spawned(manager).thinkingLevel).toBe("low");
		expect(spawned(manager).requiredTools).toEqual(["read"]);
	});

	it("rejects a start that fails after the spawn", async () => {
		const { manager, launchTopLevel } = setup();
		manager.awaitStartup.mockRejectedValue(new Error('Cannot run with isolation: "worktree"'));
		await expect(launchTopLevel(pi, ctx, "general-purpose", "x", {})).rejects.toThrow(/isolation: "worktree"/);
	});

	it("selects a route without asking when the policy is off", async () => {
		const { manager, launchTopLevel } = setup(false);
		await launchTopLevel(pi, ctx, "general-purpose", "x", { thinkingLevel: "max", isolated: 0 });
		expect(manager.overrides.approve).not.toHaveBeenCalled();
		expect(spawned(manager)).toMatchObject({ isolated: false, modelSelection: { model } });
		expect(spawned(manager)).not.toHaveProperty("overrideClaim");
	});

	it.each([
		["a refusal", { thinkingLevel: "max" }, /denied/],
		["an unresolved model", { model: "nope/missing" }, /not found/i],
		["non-object options", "invalid", /options must be an object/],
		["an invalid signal", { signal: true }, /signal must be an AbortSignal/],
		["a malformed model", { model: 7 }, /Cannot launch agent: invalid `model` override of type number/],
		["a malformed thinking level", { thinkingLevel: 7 }, /invalid `thinkingLevel` override of type number/],
	])("starts nothing on %s", async (_name, options, message) => {
		const { manager, launchTopLevel } = setup();
		manager.overrides.approve.mockRejectedValue(new Error("Override denied."));
		await expect(launchTopLevel(pi, ctx, "general-purpose", "x", options)).rejects.toThrow(message);
		expect(manager.spawn).not.toHaveBeenCalled();
		if (_name === "an unresolved model") {
			expect(manager.overrides.selectionFailed).toHaveBeenCalledWith(
				{ model: "nope/missing" },
				{ caller: expect.stringMatching(/^rpc\/anonymous\//), type: "general-purpose", definitionModel: undefined },
				expect.stringContaining("Model not found"),
			);
		}
	});

	it("reports a refusal to the RPC caller", async () => {
		const { manager, launchTopLevel } = setup();
		manager.overrides.approve.mockRejectedValue(new Error("Override denied."));
		const handlers = new Map<string, (data: unknown) => unknown>();
		const emit = vi.fn();
		registerRpcHandlers({
			events: {
				on: (event, handler) => {
					handlers.set(event, handler);
					return () => {};
				},
				emit,
			},
			pi,
			getCtx: () => ctx,
			manager: {
				spawn: launchTopLevel,
				resolve: vi.fn(),
				abort: vi.fn(),
				steer: vi.fn(),
				markRead: vi.fn(),
				hasRecord: vi.fn(),
			},
		});
		await handlers.get("subagents:rpc:spawn")!({
			requestId: "r",
			type: "general-purpose",
			prompt: "x",
			options: { thinkingLevel: "max" },
		});
		expect(emit).toHaveBeenCalledWith("subagents:rpc:spawn:reply:r", { success: false, error: "Override denied." });
		expect(manager.spawn).not.toHaveBeenCalled();
	});
});
