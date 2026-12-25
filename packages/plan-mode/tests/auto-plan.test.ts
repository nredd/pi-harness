import assert from "node:assert/strict";
import type { ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { test } from "vitest";
import { PLAN_MODE_STATE_SNAPSHOT, type PlanModeLiveSnapshot } from "../src/child-policy.ts";
import {
	EXIT_PLAN_MODE_TOOL_NAME,
	extractReplanTriggers,
	formatPlanReviewPrompt,
	normalizePlanReviewRequest,
	REQUEST_PLAN_REVIEW_TOOL_NAME,
} from "../src/completion-tool.ts";
import { formatAutoImplementationHandoff } from "../src/fresh-implementation.ts";
import { createModeContractMessage, modeContractContent, modeContractFromMessage } from "../src/mode-contract.ts";
import { PLAN_APPROVED_EVENT, type PlanApprovedPayload } from "../src/plan-approval.ts";
import planMode, { buildAutoPlanModePrompt } from "../src/plan-mode.ts";
import { AUTO_HANDOFF_MESSAGE_TYPE, AUTO_REVIEW_MESSAGE_TYPE } from "../src/presentation.ts";
import { restorePlanModeState } from "../src/state.ts";
import { toolPolicyLabel } from "../src/tool-selection.ts";
import { builtinTool, createPlanContext, createPlanPi, extensionTool } from "./fixtures/support.ts";
import { nativeTool } from "./fixtures/tool-exposure-support.ts";

type ToolCallHook = (...args: unknown[]) => Promise<ToolCallEventResult | undefined>;

function querySnapshot(
	bus: ReturnType<typeof createPlanPi>["bus"],
	sessionId?: string,
): PlanModeLiveSnapshot | undefined {
	let reply: PlanModeLiveSnapshot | undefined;
	bus.emit(PLAN_MODE_STATE_SNAPSHOT, {
		version: 1,
		...(sessionId !== undefined ? { sessionId } : {}),
		reply: (snap: PlanModeLiveSnapshot | undefined) => {
			reply = snap;
		},
	});
	return reply;
}

test("formatAutoImplementationHandoff includes request_plan_review instructions and optional Re-plan if triggers", () => {
	const plan = "# Plan\n\nImplement X.";
	const withoutTriggers = formatAutoImplementationHandoff(plan);
	assert.match(withoutTriggers, /request_plan_review\(\{ reason, summary \}\)/);
	assert.doesNotMatch(withoutTriggers, /\n\nRe-plan if:\n/);
	assert.ok(withoutTriggers.endsWith(plan));

	const withEmptyTriggers = formatAutoImplementationHandoff(plan, []);
	assert.equal(withEmptyTriggers, withoutTriggers);

	const withTriggers = formatAutoImplementationHandoff(plan, ["Existing tests fail", "API mismatch"]);
	assert.match(withTriggers, /request_plan_review\(\{ reason, summary \}\)/);
	assert.match(withTriggers, /\n\nRe-plan if:\n- Existing tests fail\n- API mismatch\n\n# Plan/);
});

test("extractReplanTriggers parses inline, heading, bullet, and numbered triggers", () => {
	assert.deepEqual(extractReplanTriggers("# Plan\n\nJust do it."), []);
	assert.deepEqual(
		extractReplanTriggers(
			"# Plan\n\n## Re-plan if:\n\n- Tests fail unexpectedly\n* API changed\n1. Schema differs\n\n## Next\n- ignored",
		),
		["Tests fail unexpectedly", "API changed", "Schema differs"],
	);
	assert.deepEqual(extractReplanTriggers("Re-plan if: single condition\n\nMore text"), ["single condition"]);
	assert.deepEqual(extractReplanTriggers("Re-plan if:\n- item one\nplain line"), ["item one"]);
});

test("normalizePlanReviewRequest validates reason and summary", () => {
	assert.deepEqual(normalizePlanReviewRequest({ reason: "  drift ", summary: " found X " }), {
		ok: true,
		reason: "drift",
		summary: "found X",
	});
	assert.equal(normalizePlanReviewRequest(null).ok, false);
	assert.equal(normalizePlanReviewRequest({ reason: "", summary: "x" }).ok, false);
	assert.equal(normalizePlanReviewRequest({ reason: "x", summary: "  " }).ok, false);
	assert.match(formatPlanReviewPrompt("blocker", "tests red"), /\[plan review\]/);
});

test("plan-auto mode contract and prompt round-trip cleanly", () => {
	const prompt = buildAutoPlanModePrompt();
	assert.match(prompt, /exit_plan_mode/);
	assert.match(prompt, /Re-plan if:/);
	assert.match(prompt, /request_plan_review/);
	const msg = createModeContractMessage("plan-auto");
	assert.equal(msg.content, modeContractContent("plan-auto"));
	assert.equal(modeContractFromMessage(msg), "plan-auto");
});

test("restorePlanModeState restores auto executionMode, phase, replanTriggers, and exit_plan_mode source", () => {
	const planning = restorePlanModeState(
		[
			{
				type: "custom",
				customType: "plan-mode-state",
				data: {
					enabled: true,
					executionMode: "auto",
					phase: "review",
					replanTriggers: ["API changed"],
				},
			},
		],
		"plan-mode-state",
	);
	assert.equal(planning.enabled, true);
	assert.equal(planning.executionMode, "auto");
	assert.equal(planning.phase, "review");
	assert.deepEqual(planning.replanTriggers, ["API changed"]);

	const executing = restorePlanModeState(
		[
			{
				type: "custom",
				customType: "plan-mode-state",
				data: {
					enabled: false,
					executionMode: "auto",
					phase: "executing",
					replanTriggers: ["Schema differs"],
					activeImplementation: {
						id: "run-1",
						plan: "# Fix\n\nDo it.",
						source: EXIT_PLAN_MODE_TOOL_NAME,
						startedAt: 100,
						retention: "keep",
					},
				},
			},
		],
		"plan-mode-state",
	);
	assert.equal(executing.enabled, false);
	assert.equal(executing.executionMode, "auto");
	assert.equal(executing.phase, "executing");
	assert.equal(executing.activeImplementation?.source, EXIT_PLAN_MODE_TOOL_NAME);

	const defaultAutoPlanning = restorePlanModeState(
		[{ type: "custom", customType: "plan-mode-state", data: { enabled: true, executionMode: "auto" } }],
		"plan-mode-state",
	);
	assert.equal(defaultAutoPlanning.phase, "planning");
});

test("/plan auto full two-phase lifecycle: plan -> exit_plan_mode -> execute -> request_plan_review -> user replan -> exit", async () => {
	const defaultModel = { provider: "router", id: "default" };
	const deepModel = { provider: "router", id: "deep" };
	let currentModel = defaultModel;
	const selectedModels: Array<{ provider: string; id: string }> = [];
	const approvals: PlanApprovedPayload[] = [];
	const catalogue = [defaultModel, deepModel];

	const mock = createPlanPi({
		activeTools: ["read", "bash", "update_steps"],
		allTools: [builtinTool("read"), builtinTool("bash"), extensionTool("update_steps")],
	});
	mock.pi.setModel = async (model) => {
		currentModel = { provider: model.provider, id: model.id };
		selectedModels.push(currentModel);
		return true;
	};
	mock.bus.on(PLAN_APPROVED_EVENT, (payload) => approvals.push(payload as PlanApprovedPayload));

	planMode(mock.pi, { readSettings: async () => ({ kind: "missing" as const }) });
	const context = createPlanContext({
		hasUI: true,
		modelRegistry: {
			find: (provider: string, id: string) => catalogue.find((m) => m.provider === provider && m.id === id),
			getApiKeyAndHeaders: async () => ({ ok: true }),
			getAvailable: () => catalogue,
		},
	});
	Object.defineProperty(context.ctx, "model", { get: () => currentModel, configurable: true });
	const hook = mock.handlers.get("tool_call")?.[0] as ToolCallHook | undefined;
	const inputHook = mock.handlers.get("input")?.[0];
	const contextHook = mock.handlers.get("context_with_system")?.[0];
	const beforeAgentStart = mock.handlers.get("before_agent_start")?.[0];
	assert.ok(hook && inputHook && contextHook && beforeAgentStart);

	await mock.handlers.get("session_start")?.[0]?.({ reason: "startup" }, context.ctx);

	// Off state snapshot + mismatched sessionId + invalid query ignored.
	assert.deepEqual(querySnapshot(mock.bus), { active: false, mode: "off", phase: "idle" });
	assert.equal(querySnapshot(mock.bus, "other-session"), undefined);
	mock.bus.emit(PLAN_MODE_STATE_SNAPSHOT, { version: 2, reply: () => assert.fail("wrong version") });

	// request_plan_review is blocked while off.
	assert.equal((await hook({ toolName: REQUEST_PLAN_REVIEW_TOOL_NAME, input: {} }, context.ctx))?.block, true);
	const reviewTool = mock.tools.get(REQUEST_PLAN_REVIEW_TOOL_NAME);
	const exitTool = mock.tools.get(EXIT_PLAN_MODE_TOOL_NAME);
	assert.ok(reviewTool && exitTool);
	await assert.rejects(() => reviewTool.execute("1", { reason: "r", summary: "s" }, undefined, undefined, context.ctx));
	await assert.rejects(() => exitTool.execute("1", { plan: "# P" }, undefined, undefined, context.ctx));

	// Start /plan auto with a prompt.
	await mock.commands.get("plan")?.handler("auto Build feature X", context.ctx);
	await beforeAgentStart({ prompt: "Build feature X" }, context.ctx);
	assert.deepEqual(selectedModels.at(-1), deepModel);
	assert.equal(mock.sentUserMessages.at(-1)?.content, "Build feature X");
	assert.deepEqual(querySnapshot(mock.bus), { active: true, mode: "auto", phase: "planning" });

	// Calling /plan auto again while already active notifies without resetting.
	await mock.commands.get("plan")?.handler("auto", context.ctx);
	assert.ok(context.notifications.some((n) => n.message.includes("Auto Plan mode is already active")));

	// During planning: update_steps and request_plan_review are blocked, exit_plan_mode is allowed.
	assert.equal((await hook({ toolName: "update_steps", input: {} }, context.ctx))?.block, true);
	assert.equal((await hook({ toolName: REQUEST_PLAN_REVIEW_TOOL_NAME, input: {} }, context.ctx))?.block, true);
	assert.equal(await hook({ toolName: EXIT_PLAN_MODE_TOOL_NAME, input: { plan: "# P" } }, context.ctx), undefined);

	// context_with_system reconciles plan-auto contract.
	const ctxResult = (await contextHook({ messages: [] }, context.ctx)) as { messages: unknown[] };
	assert.equal(modeContractFromMessage(ctxResult.messages[0]), "plan-auto");

	// exit_plan_mode in auto mode approves plan, restores executor model, enters executing phase, and sends steer handoff custom message.
	const planText = "# Build Feature X\n\nImplement X.\n\n## Re-plan if:\n- Existing tests fail\n- API mismatch";
	const exitResult = await exitTool.execute("2", { plan: planText }, undefined, undefined, context.ctx);
	assert.equal(exitResult.terminate, true);
	const handoffSent = mock.sentMessages.at(-1);
	assert.equal(handoffSent?.message.customType, AUTO_HANDOFF_MESSAGE_TYPE);
	assert.deepEqual(handoffSent?.options, { triggerTurn: true, deliverAs: "steer" });
	const autoHandoff = String(handoffSent?.message.content);
	assert.match(autoHandoff, /request_plan_review\(\{ reason, summary \}\)/);
	assert.match(autoHandoff, /Re-plan if:\n- Existing tests fail\n- API mismatch/);
	assert.match(autoHandoff, /ordinary local CLI retries/i);
	await beforeAgentStart({ prompt: "execute" }, context.ctx);
	assert.deepEqual(selectedModels.at(-1), defaultModel);
	assert.equal(approvals.length, 1);
	assert.equal(approvals[0]?.plan, planText);
	assert.deepEqual(querySnapshot(mock.bus), {
		active: true,
		mode: "auto",
		phase: "executing",
		// No plan here: `clear-on-start` guarantees none, so the hand-off in the history is the only copy.
		replanTriggers: ["Existing tests fail", "API mismatch"],
	});
	// update_steps and request_plan_review are admitted during execution!
	assert.equal(await hook({ toolName: "update_steps", input: {} }, context.ctx), undefined);
	assert.equal(
		await hook({ toolName: REQUEST_PLAN_REVIEW_TOOL_NAME, input: { reason: "r", summary: "s" } }, context.ctx),
		undefined,
	);

	// request_plan_review validates input, then switches back to @deep in phase: "review" with [plan review] prompt.
	await assert.rejects(() => reviewTool.execute("3", { reason: "", summary: "s" }, undefined, undefined, context.ctx));
	const reviewResult = await reviewTool.execute(
		"4",
		{ reason: "API mismatch", summary: "Endpoint returns v2 payload" },
		undefined,
		undefined,
		context.ctx,
	);
	assert.equal(reviewResult.terminate, true);
	await beforeAgentStart({ prompt: "review" }, context.ctx);
	assert.deepEqual(selectedModels.at(-1), deepModel);
	const reviewSent = mock.sentMessages.at(-1);
	assert.equal(reviewSent?.message.customType, AUTO_REVIEW_MESSAGE_TYPE);
	assert.deepEqual(reviewSent?.options, { triggerTurn: true, deliverAs: "steer" });
	assert.match(String(reviewSent?.message.content), /\[plan review\]/);
	assert.match(String(reviewSent?.message.content), /API mismatch/);
	assert.deepEqual(querySnapshot(mock.bus)?.phase, "review");

	// Exit review back to execution, then send a new user message via input hook -> re-enters planning on @deep!
	await exitTool.execute("5", { plan: "# Revised Plan\n\nAdapt to v2." }, undefined, undefined, context.ctx);
	await beforeAgentStart({ prompt: "execute revised" }, context.ctx);
	assert.deepEqual(selectedModels.at(-1), defaultModel);
	assert.equal(querySnapshot(mock.bus)?.phase, "executing");

	// Extension-sourced input does NOT re-enter planning.
	await inputHook({ text: "internal", source: "extension" }, context.ctx);
	assert.equal(querySnapshot(mock.bus)?.phase, "executing");

	// Real user input re-enters planning on @deep.
	await inputHook({ text: "Also handle v3", source: "interactive" }, context.ctx);
	await beforeAgentStart({ prompt: "Also handle v3" }, context.ctx);
	assert.deepEqual(selectedModels.at(-1), deepModel);
	assert.equal(querySnapshot(mock.bus)?.phase, "planning");

	// When enterPlanMode fails during request_plan_review (e.g. helpers removed), it throws cleanly.
	await exitTool.execute("6", { plan: "# Plan 3\n\nContinue." }, undefined, undefined, context.ctx);
	mock.pi.setActiveTools(["read"]);
	await assert.rejects(
		() => reviewTool.execute("7", { reason: "blocked", summary: "details" }, undefined, undefined, context.ctx),
		/Unable to enter plan review mode/,
	);
	mock.pi.setActiveTools(["read", "bash", "update_steps"]);

	// /plan exit leaves auto mode completely.
	await mock.commands.get("plan")?.handler("exit", context.ctx);
	assert.deepEqual(querySnapshot(mock.bus), { active: false, mode: "off", phase: "idle" });
});

test("/plan auto without prompt and exit_plan_mode in manual mode", async () => {
	const mock = createPlanPi({ activeTools: ["read", "bash"] });
	planMode(mock.pi, {
		readSettings: async () => ({
			kind: "loaded" as const,
			settings: { thinkingLevel: "inherit" as const, implementationPlanRetention: "keep" as const },
		}),
	});
	const context = createPlanContext({ hasUI: true });
	await mock.handlers.get("session_start")?.[0]?.({ reason: "startup" }, context.ctx);

	// /plan auto without prompt enables auto planning without sending a user message.
	await mock.commands.get("plan")?.handler("auto", context.ctx);
	assert.equal(mock.sentUserMessages.length, 0);
	assert.equal(querySnapshot(mock.bus)?.mode, "auto");
	await mock.commands.get("plan")?.handler("exit", context.ctx);

	// In manual mode, exit_plan_mode behaves like plan_mode_complete.
	await mock.commands.get("plan")?.handler("start", context.ctx);
	assert.deepEqual(querySnapshot(mock.bus), { active: true, mode: "manual", phase: "planning" });
	const exitTool = mock.tools.get(EXIT_PLAN_MODE_TOOL_NAME);
	assert.ok(exitTool);
	await assert.rejects(() => exitTool.execute("1", { plan: "" }, undefined, undefined, context.ctx));
	const res = await exitTool.execute("2", { plan: "# Manual Plan\n\nStep 1." }, undefined, undefined, context.ctx);
	assert.equal(res.terminate, true);
	assert.equal(querySnapshot(mock.bus)?.planTitle, "Manual Plan");

	// Decline gate blocks exit_plan_mode too.
	await mock.handlers.get("input")?.[0]?.({ text: "change it", source: "interactive" }, context.ctx);
	await assert.rejects(() => exitTool.execute("3", { plan: "# Retry" }, undefined, undefined, context.ctx));

	// Implement transitions snapshot to manual executing.
	await mock.commands.get("plan")?.handler("implement", context.ctx);
	assert.deepEqual(querySnapshot(mock.bus), {
		active: true,
		mode: "manual",
		phase: "executing",
		planTitle: "Manual Plan",
		plan: "# Manual Plan\n\nStep 1.",
	});
});

test("/plan auto respects saved-plan guard, busy guard, and legacy restored snapshot", async () => {
	// Saved plan blocks /plan auto.
	const mock = createPlanPi({ activeTools: ["read", "bash"] });
	planMode(mock.pi, { readSettings: async () => ({ kind: "missing" as const }) });
	const context = createPlanContext({
		hasUI: true,
		sessionManager: {
			getSessionId: () => "saved-session",
			getBranch: () => [
				{
					type: "custom",
					customType: "plan-mode-state",
					data: {
						enabled: false,
						savedPlan: { plan: "# Saved\n\nWait.", source: "plan_mode_complete" },
					},
				},
			],
		},
	});
	await mock.handlers.get("session_start")?.[0]?.({ reason: "resume" }, context.ctx);
	await mock.commands.get("plan")?.handler("auto", context.ctx);
	assert.equal(querySnapshot(mock.bus)?.active, false);

	// Busy session blocks /plan auto without notifying enabled.
	const busyMock = createPlanPi({ activeTools: ["read", "bash"] });
	planMode(busyMock.pi, { readSettings: async () => ({ kind: "missing" as const }) });
	const busyCtx = createPlanContext({ hasUI: true, isIdle: () => false });
	await busyMock.handlers.get("session_start")?.[0]?.({ reason: "startup" }, busyCtx.ctx);
	await busyMock.commands.get("plan")?.handler("auto", busyCtx.ctx);
	assert.equal(querySnapshot(busyMock.bus)?.active, false);

	// Legacy enabled state without executionMode defaults to manual in state-snapshot.
	const legacyMock = createPlanPi({ activeTools: ["read", "bash"] });
	planMode(legacyMock.pi, { readSettings: async () => ({ kind: "missing" as const }) });
	const legacyCtx = createPlanContext({
		hasUI: true,
		sessionManager: {
			getSessionId: () => "legacy-session",
			getBranch: () => [{ type: "custom", customType: "plan-mode-state", data: { enabled: true } }],
		},
	});
	await legacyMock.handlers.get("session_start")?.[0]?.({ reason: "resume" }, legacyCtx.ctx);
	assert.deepEqual(querySnapshot(legacyMock.bus), { active: true, mode: "manual", phase: "planning" });
});

test("/plan auto protects mid-run user steers and slash commands, and auto-idles when all steps complete", async () => {
	const defaultModel = { provider: "router", id: "default" };
	const deepModel = { provider: "router", id: "deep" };
	let currentModel = defaultModel;
	let idle = true;
	const selectedModels: Array<{ provider: string; id: string }> = [];
	const catalogue = [defaultModel, deepModel];

	const mock = createPlanPi({
		activeTools: ["read", "bash", "update_steps"],
		allTools: [builtinTool("read"), builtinTool("bash"), extensionTool("update_steps")],
	});
	mock.pi.setModel = async (model) => {
		currentModel = { provider: model.provider, id: model.id };
		selectedModels.push(currentModel);
		return true;
	};

	planMode(mock.pi, { readSettings: async () => ({ kind: "missing" as const }) });
	const context = createPlanContext({
		hasUI: true,
		isIdle: () => idle,
		modelRegistry: {
			find: (provider: string, id: string) => catalogue.find((m) => m.provider === provider && m.id === id),
			getApiKeyAndHeaders: async () => ({ ok: true }),
			getAvailable: () => catalogue,
		},
	});
	Object.defineProperty(context.ctx, "model", { get: () => currentModel, configurable: true });
	const inputHook = mock.handlers.get("input")?.[0];
	const beforeAgentStart = mock.handlers.get("before_agent_start")?.[0];
	const exitTool = mock.tools.get(EXIT_PLAN_MODE_TOOL_NAME);
	assert.ok(inputHook && beforeAgentStart && exitTool);

	await mock.handlers.get("session_start")?.[0]?.({ reason: "startup" }, context.ctx);

	// Steps event while off (non-auto) is ignored.
	mock.bus.emit("pi-harness:steps:v1:changed", {
		sessionId: "test-session",
		steps: [{ id: "1", status: "done" }],
	});
	assert.deepEqual(querySnapshot(mock.bus), { active: false, mode: "off", phase: "idle" });

	// Enter /plan auto and exit into executing phase.
	await mock.commands.get("plan")?.handler("auto Ship upgrade", context.ctx);
	await beforeAgentStart({ prompt: "Ship upgrade" }, context.ctx);
	// Steps event while planning (state.enabled === true) is ignored.
	mock.bus.emit("pi-harness:steps:v1:changed", {
		sessionId: "test-session",
		steps: [{ id: "1", status: "done" }],
	});
	assert.equal(querySnapshot(mock.bus)?.phase, "planning");

	idle = false;
	await exitTool.execute("1", { plan: "# Upgrade\n\nDo work." }, undefined, undefined, context.ctx);
	await beforeAgentStart({ prompt: "execute" }, context.ctx);
	assert.equal(querySnapshot(mock.bus)?.phase, "executing");
	assert.match(String(context.statuses.get("plan-mode")), /plan executing/);

	// An idle footer must not imply work is running, even without a checklist.
	idle = true;
	await mock.handlers.get("agent_settled")?.[0]?.({ aborted: false }, context.ctx);
	assert.match(String(context.statuses.get("plan-mode")), /plan auto/);
	assert.equal(querySnapshot(mock.bus)?.phase, "executing");
	idle = false;
	await mock.handlers.get("agent_start")?.[0]?.({}, context.ctx);
	assert.match(String(context.statuses.get("plan-mode")), /plan executing/);

	// Mid-run user steer (!ctx.isIdle()) does NOT re-enter Plan mode.
	await inputHook({ text: "Use helper foo instead", source: "interactive" }, context.ctx);
	assert.equal(querySnapshot(mock.bus)?.phase, "executing");
	assert.deepEqual(selectedModels.at(-1), defaultModel);

	// Slash command while idle does NOT re-enter Plan mode.
	idle = true;
	await inputHook({ text: "  /steps", source: "interactive" }, context.ctx);
	assert.equal(querySnapshot(mock.bus)?.phase, "executing");
	assert.deepEqual(selectedModels.at(-1), defaultModel);

	// Invalid, mismatched, empty, or non-terminal steps payloads do NOT transition executing -> idle.
	mock.bus.emit("pi-harness:steps:v1:changed", null);
	mock.bus.emit("pi-harness:steps:v1:changed", "invalid");
	mock.bus.emit("pi-harness:steps:v1:changed", { sessionId: "other-session", steps: [{ status: "done" }] });
	mock.bus.emit("pi-harness:steps:v1:changed", { sessionId: "test-session", steps: "not-an-array" });
	mock.bus.emit("pi-harness:steps:v1:changed", { sessionId: "test-session", steps: [] });
	mock.bus.emit("pi-harness:steps:v1:changed", { sessionId: "test-session", steps: [null] });
	mock.bus.emit("pi-harness:steps:v1:changed", {
		sessionId: "test-session",
		steps: [{ status: "done" }, { status: "in_progress" }],
	});
	assert.equal(querySnapshot(mock.bus)?.phase, "executing");

	// All steps done/skipped with matching sessionId transitions executing -> idle and clears footer chip.
	mock.bus.emit("pi-harness:steps:v1:changed", {
		sessionId: "test-session",
		steps: [{ status: "done" }, { status: "skipped" }],
	});
	assert.deepEqual(querySnapshot(mock.bus), { active: false, mode: "off", phase: "idle" });
	assert.equal(context.statuses.get("plan-mode"), undefined);

	// Subsequent steps event while already auto-idle is ignored.
	mock.bus.emit("pi-harness:steps:v1:changed", { sessionId: "", steps: [{ status: "done" }] });
	assert.deepEqual(querySnapshot(mock.bus), { active: false, mode: "off", phase: "idle" });

	// Slash command while auto-idle does NOT re-enter Plan mode.
	await inputHook({ text: "/tasks", source: "interactive" }, context.ctx);
	assert.deepEqual(querySnapshot(mock.bus), { active: false, mode: "off", phase: "idle" });

	// Normal user prompt while auto-idle DOES re-enter /plan auto planning on @deep.
	await inputHook({ text: "Now add docs", source: "interactive" }, context.ctx);
	await beforeAgentStart({ prompt: "Now add docs" }, context.ctx);
	assert.deepEqual(selectedModels.at(-1), deepModel);
	assert.deepEqual(querySnapshot(mock.bus), { active: true, mode: "auto", phase: "planning" });

	// Exit into executing, test empty sessionId acceptance, then verify shutdown clears currentSessionContext safely.
	await exitTool.execute("2", { plan: "# Docs\n\nUpdate README." }, undefined, undefined, context.ctx);
	await beforeAgentStart({ prompt: "execute docs" }, context.ctx);
	assert.equal(querySnapshot(mock.bus)?.phase, "executing");
	mock.bus.emit("pi-harness:steps:v1:changed", { steps: [{ status: "done" }] });
	assert.deepEqual(querySnapshot(mock.bus), { active: false, mode: "off", phase: "idle" });

	// Re-enter, execute, shut down session, and verify steps event with no active session context is ignored.
	await inputHook({ text: "One more tweak", source: "interactive" }, context.ctx);
	await exitTool.execute("3", { plan: "# Tweak\n\nSmall edit." }, undefined, undefined, context.ctx);
	await mock.handlers.get("session_shutdown")?.[0]?.({}, context.ctx);
	mock.bus.emit("pi-harness:steps:v1:changed", { sessionId: "test-session", steps: [{ status: "done" }] });
	assert.equal(querySnapshot(mock.bus)?.phase, "executing");
});

test("/plan auto workflowGeneration guard neutralizes stale handoff/review messages and handles sendMessage errors", async () => {
	const mock = createPlanPi({
		activeTools: ["read", "bash", "edit", "write", "update_steps"],
		allTools: [
			builtinTool("read"),
			builtinTool("bash"),
			builtinTool("edit"),
			builtinTool("write"),
			extensionTool("update_steps"),
		],
	});
	planMode(mock.pi, { readSettings: async () => ({ kind: "missing" as const }) });
	const context = createPlanContext({ hasUI: true });
	const contextHook = mock.handlers.get("context_with_system")?.[0];
	const exitTool = mock.tools.get(EXIT_PLAN_MODE_TOOL_NAME);
	const reviewTool = mock.tools.get(REQUEST_PLAN_REVIEW_TOOL_NAME);
	assert.ok(contextHook && exitTool && reviewTool);

	await mock.handlers.get("session_start")?.[0]?.({ reason: "startup" }, context.ctx);
	await mock.commands.get("plan")?.handler("auto Build X", context.ctx);
	await exitTool.execute("1", { plan: "# X\n\nDo it." }, undefined, undefined, context.ctx);
	const handoffMsg = mock.sentMessages.at(-1)?.message as {
		customType: string;
		content: string;
		details: { generation: number };
	};
	assert.equal(handoffMsg.customType, AUTO_HANDOFF_MESSAGE_TYPE);
	const liveHandoff = { role: "custom", ...handoffMsg };

	// Matching generation (and legacy/detail-less handoff during executing phase) passes through unchanged.
	const liveCtx = (await contextHook({ messages: [liveHandoff] }, context.ctx)) as {
		messages: Array<{ content?: string }>;
	};
	assert.match(String(liveCtx.messages.at(-1)?.content), /Implement this approved plan/);
	const noDetailsCtx = (await contextHook({ messages: [{ ...liveHandoff, details: undefined }] }, context.ctx)) as {
		messages: Array<{ content?: string }>;
	};
	assert.match(String(noDetailsCtx.messages.at(-1)?.content), /Implement this approved plan/);

	// Once all steps finish (advancing workflowGeneration and clearing phase), the same handoff is neutralized.
	mock.bus.emit("pi-harness:steps:v1:changed", { sessionId: "test-session", steps: [{ status: "done" }] });
	const staleCtx = (await contextHook({ messages: [liveHandoff] }, context.ctx)) as {
		messages: Array<{ content?: string }>;
	};
	assert.equal(staleCtx.messages.at(-1)?.content, "[Plan mode transition superseded; no action needed.]");

	// Re-enter planning -> execute -> request_plan_review -> live review passes through, then exit -> stale review neutralized.
	await mock.commands.get("plan")?.handler("auto Build Y", context.ctx);
	await exitTool.execute("2", { plan: "# Y\n\nDo Y." }, undefined, undefined, context.ctx);
	await reviewTool.execute("3", { reason: "Scope", summary: "Need change" }, undefined, undefined, context.ctx);
	const reviewMsg = mock.sentMessages.at(-1)?.message as {
		customType: string;
		content: string;
		details: { generation: number };
	};
	assert.equal(reviewMsg.customType, AUTO_REVIEW_MESSAGE_TYPE);
	const liveReview = { role: "custom", ...reviewMsg };
	const liveReviewCtx = (await contextHook({ messages: [liveReview] }, context.ctx)) as {
		messages: Array<{ content?: string }>;
	};
	assert.match(String(liveReviewCtx.messages.at(-1)?.content), /\[plan review\]/);

	// Stale generation on review message while still in review phase is also neutralized.
	const staleGenReview = { ...liveReview, details: { ...reviewMsg.details, generation: 1 } };
	const staleGenCtx = (await contextHook({ messages: [staleGenReview] }, context.ctx)) as {
		messages: Array<{ content?: string }>;
	};
	assert.equal(staleGenCtx.messages.at(-1)?.content, "[Plan mode transition superseded; no action needed.]");

	// sendAutoTransitionMessage reports sendMessage errors without throwing.
	const realSendMessage = mock.pi.sendMessage.bind(mock.pi);
	mock.pi.sendMessage = (message, options) => {
		if (message.customType === AUTO_HANDOFF_MESSAGE_TYPE) throw new Error("queue full");
		realSendMessage(message, options);
	};
	await exitTool.execute("4", { plan: "# Z\n\nDo Z." }, undefined, undefined, context.ctx);
	assert.ok(context.notifications.some((n) => n.message.includes("queue full")));
});

test("Plan mode narrows active tools, admits tool_search, preserves mid-Plan web_enable additions, and handles missing setActiveTools", async () => {
	const toolSearch = nativeTool("tool_search", "model-only", "tool_search");
	assert.equal(toolPolicyLabel(toolSearch), "built-in read-only");
	const webEnable = extensionTool("web_enable");
	const webSearch = extensionTool("web_search");
	const codemode = nativeTool("codemode", "model-only", "codemode");

	const mock = createPlanPi({
		activeTools: ["read", "bash", "edit", "write", "codemode", "update_steps", "tool_search", "web_enable"],
		allTools: [
			builtinTool("read"),
			builtinTool("bash"),
			builtinTool("edit"),
			builtinTool("write"),
			codemode,
			extensionTool("update_steps"),
			toolSearch,
			webEnable,
			webSearch,
		],
	});
	planMode(mock.pi, {
		readSettings: async () => ({
			kind: "loaded" as const,
			settings: { thinkingLevel: "inherit" as const, defaultPlanTools: ["read", "bash"] },
		}),
	});
	const context = createPlanContext({ hasUI: true });
	const exitTool = mock.tools.get(EXIT_PLAN_MODE_TOOL_NAME);
	assert.ok(exitTool);

	await mock.handlers.get("session_start")?.[0]?.({ reason: "startup" }, context.ctx);
	await mock.commands.get("plan")?.handler("auto", context.ctx);

	// Blocked/unselected tools are hidden; admitted tools + tool_search + web_enable + helpers remain active.
	const activeInPlan = mock.pi.getActiveTools();
	assert.ok(activeInPlan.includes("read"));
	assert.ok(activeInPlan.includes("bash"));
	assert.ok(activeInPlan.includes("tool_search"));
	assert.ok(activeInPlan.includes("web_enable"));
	assert.ok(!activeInPlan.includes("edit"));
	assert.ok(!activeInPlan.includes("write"));
	assert.ok(!activeInPlan.includes("codemode"));
	assert.ok(!activeInPlan.includes("update_steps"));

	// Simulate web_enable activating web_search mid-Plan.
	mock.pi.setActiveTools([...mock.pi.getActiveTools(), "web_search"]);

	// Handoff restores pre-Plan tools AND preserves web_search activated during Plan.
	await exitTool.execute("1", { plan: "# Done\n\nShip." }, undefined, undefined, context.ctx);
	const restored = mock.pi.getActiveTools();
	assert.ok(restored.includes("edit"));
	assert.ok(restored.includes("write"));
	assert.ok(restored.includes("codemode"));
	assert.ok(restored.includes("update_steps"));
	assert.ok(restored.includes("web_search"));

	// Unavailable or throwing setActiveTools falls back safely without crashing.
	mock.pi.setActiveTools = () => {
		throw new Error("host read-only");
	};
	await mock.commands.get("plan")?.handler("auto", context.ctx);
	await mock.commands.get("plan")?.handler("exit", context.ctx);

	(mock.pi as unknown as { setActiveTools?: unknown }).setActiveTools = undefined;
	await mock.commands.get("plan")?.handler("auto", context.ctx);
	await mock.handlers.get("session_shutdown")?.[0]?.({}, context.ctx);
});

test("resumed clear-on-start auto handoff survives first context_with_system and pre-context tool activation survives exit", async () => {
	// 1. Resumed clear-on-start auto handoff must not be neutralized when clearActiveImplementation runs.
	const resumeMock = createPlanPi({ activeTools: ["read", "bash"] });
	planMode(resumeMock.pi, { readSettings: async () => ({ kind: "missing" as const }) });
	const resumeCtx = createPlanContext({
		hasUI: true,
		sessionManager: {
			getSessionId: () => "resume-auto",
			getBranch: () => [
				{
					type: "custom",
					customType: "plan-mode-state",
					data: {
						enabled: false,
						executionMode: "auto",
						phase: "executing",
						activeImplementation: {
							id: "impl-1",
							plan: "# Ship\n\nDo it.",
							source: EXIT_PLAN_MODE_TOOL_NAME,
							startedAt: 1,
							retention: "clear-on-start",
						},
					},
				},
			],
		},
	});
	await resumeMock.handlers.get("session_start")?.[0]?.({ reason: "resume" }, resumeCtx.ctx);
	assert.match(String(resumeCtx.statuses.get("plan-mode")), /plan auto/);
	const handoff = {
		role: "custom",
		customType: AUTO_HANDOFF_MESSAGE_TYPE,
		content: "Plan mode is now disabled. Implement this approved plan now.",
		display: true,
		details: { generation: 2, plan: "# Ship\n\nDo it." },
	};
	const res = (await resumeMock.handlers.get("context_with_system")?.[0]?.({ messages: [handoff] }, resumeCtx.ctx)) as {
		messages: Array<{ content?: string }>;
	};
	assert.match(String(res.messages.at(-1)?.content), /Implement this approved plan/);

	// 2. Mid-Plan activation before first context_with_system is preserved on exit even after policy re-narrowing.
	const webEnable = extensionTool("web_enable");
	const webSearch = extensionTool("web_search");
	const mock = createPlanPi({
		activeTools: ["read", "edit", "web_enable"],
		allTools: [builtinTool("read"), builtinTool("edit"), webEnable, webSearch],
	});
	planMode(mock.pi, { readSettings: async () => ({ kind: "missing" as const }) });
	const ctx = createPlanContext({ hasUI: true });
	await mock.handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx.ctx);
	await mock.commands.get("plan")?.handler("start", ctx.ctx);
	mock.pi.setActiveTools([...mock.pi.getActiveTools(), "web_search"]);
	await mock.handlers.get("context_with_system")?.[0]?.({ messages: [] }, ctx.ctx);
	await mock.commands.get("plan")?.handler("exit", ctx.ctx);
	assert.ok(mock.pi.getActiveTools().includes("edit"));
	assert.ok(mock.pi.getActiveTools().includes("web_search"));
});
