import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { onTestFinished, test } from "vitest";
import planMode from "../src/plan-mode.ts";
import type { ImplementationPlanRetention } from "../src/settings.ts";
import { restorePlanModeState } from "../src/state.ts";
import { createPlanContext, createPlanPi } from "./fixtures/support.ts";

const PLAN = "# Retained plan\n\n1. Keep the complete handoff.";
const STATE_ENTRY_TYPE = "plan-mode-state";

function stateEntry(data: Record<string, unknown>) {
	return { type: "custom", customType: STATE_ENTRY_TYPE, data };
}

function latestState(mock: ReturnType<typeof createPlanPi>) {
	return mock.entries.filter((entry) => entry.customType === "plan-mode-state").at(-1)?.data as {
		activeImplementation?: {
			id: string;
			plan: string;
			retention?: ImplementationPlanRetention;
		};
	};
}

async function beginImplementation(retention: ImplementationPlanRetention) {
	const mock = createPlanPi({ activeTools: ["read", "edit"] });
	planMode(mock.pi, {
		readSettings: async () => ({
			kind: "loaded" as const,
			settings: {
				thinkingLevel: "inherit" as const,
				implementationPlanRetention: retention,
			},
		}),
	});
	const context = createPlanContext();
	await mock.handlers.get("session_start")?.[0]?.({}, context.ctx);
	await mock.commands.get("plan")?.handler("start", context.ctx);
	const complete = [...mock.tools.values()].find((tool) => tool.name === "plan_mode_complete")?.execute as
		| ((...args: unknown[]) => Promise<unknown>)
		| undefined;
	assert.ok(complete);
	await complete("complete", { plan: PLAN }, undefined, undefined, context.ctx);
	await mock.commands.get("plan")?.handler("implement", context.ctx);
	return { mock, context, handoff: mock.sentUserMessages.at(-1)?.content ?? "" };
}

test("active implementation state captures retention and legacy state restores as keep", () => {
	const legacy = restorePlanModeState(
		[
			stateEntry({
				enabled: false,
				awaitingAction: false,
				activeImplementation: {
					id: "legacy-implementation",
					plan: PLAN,
					source: "plan_mode_complete",
					startedAt: 42,
				},
			}),
		],
		STATE_ENTRY_TYPE,
	);
	assert.equal(legacy.activeImplementation?.retention, "keep");

	const explicit = restorePlanModeState(
		[
			stateEntry({
				enabled: false,
				awaitingAction: false,
				activeImplementation: {
					id: "implementation-1",
					plan: PLAN,
					source: "plan_mode_complete",
					startedAt: 42,
					retention: "clear-after-first-run",
				},
			}),
		],
		STATE_ENTRY_TYPE,
	);
	assert.equal(explicit.activeImplementation?.retention, "clear-after-first-run");
});

test("keep leaves the accepted plan active after context and settlement", async () => {
	const { mock, context, handoff } = await beginImplementation("keep");
	assert.equal(latestState(mock).activeImplementation?.retention, "keep");
	const transformed = (await mock.handlers.get("context_with_system")?.[0]?.(
		{ messages: [{ role: "user", content: handoff }] },
		context.ctx,
	)) as { messages: Array<{ content?: unknown }> };
	assert.match(JSON.stringify(transformed.messages), /Retained plan/);
	await mock.handlers.get("agent_settled")?.[0]?.({}, context.ctx);
	assert.equal(latestState(mock).activeImplementation?.retention, "keep");
	assert.equal(context.statuses.get("plan-mode"), "plan implementing");
});

test("conversation-history implementation uses a short prompt without active-plan injection", async () => {
	const { mock, context, handoff } = await beginImplementation("clear-on-start");
	const contextHook = mock.handlers.get("context_with_system")?.[0];
	assert.ok(contextHook);
	assert.equal(handoff, "Implement the plan.");
	assert.equal(latestState(mock).activeImplementation, undefined);
	assert.equal(context.statuses.get("plan-mode"), undefined);

	const older = (await contextHook({ messages: [{ role: "user", content: "Older queued work" }] }, context.ctx)) as {
		messages: unknown[];
	};
	assert.doesNotMatch(JSON.stringify(older.messages), /Retained plan/);

	const planCall = {
		role: "assistant",
		content: [
			{
				type: "toolCall",
				id: "complete-plan",
				name: "plan_mode_complete",
				arguments: { plan: PLAN },
			},
		],
	};
	const planResult = {
		role: "toolResult",
		toolCallId: "complete-plan",
		toolName: "plan_mode_complete",
		content: [{ type: "text", text: `**Proposed Plan**\n\n${PLAN}` }],
		details: { version: 1, source: "plan_mode_complete", plan: PLAN },
	};
	const messages = [planCall, planResult, { role: "user", content: handoff }];
	for (let call = 0; call < 2; call += 1) {
		const transformed = (await contextHook({ messages }, context.ctx)) as { messages: unknown[] };
		assert.match(JSON.stringify(transformed.messages[0]), /CONTRACT v1: NORMAL/u);
		assert.deepEqual(transformed.messages.slice(1), messages);
		assert.doesNotMatch(JSON.stringify(transformed.messages), /plan-mode-implementation-context/);
	}
	await mock.handlers.get("agent_settled")?.[0]?.({}, context.ctx);
	assert.equal(latestState(mock).activeImplementation, undefined);
});

test("first-run ignores older settlement and clears only after its handoff context settles", async () => {
	const { mock, context, handoff } = await beginImplementation("clear-after-first-run");
	await mock.handlers.get("agent_settled")?.[0]?.({}, context.ctx);
	assert.equal(latestState(mock).activeImplementation?.retention, "clear-after-first-run");

	const contextHook = mock.handlers.get("context_with_system")?.[0];
	assert.ok(contextHook);
	const firstImplementationContext = (await contextHook(
		{ messages: [{ role: "user", content: handoff }] },
		context.ctx,
	)) as { messages: unknown[] };
	assert.match(JSON.stringify(firstImplementationContext.messages), /Retained plan/);
	assert.equal(context.statuses.get("plan-mode"), "plan implementing");
	await mock.handlers.get("agent_end")?.[0]?.({ messages: [] }, context.ctx);
	assert.equal(latestState(mock).activeImplementation?.retention, "clear-after-first-run");

	await mock.handlers.get("agent_settled")?.[0]?.({}, context.ctx);
	assert.equal(latestState(mock).activeImplementation, undefined);
	assert.equal(context.statuses.get("plan-mode"), undefined);
});

test("an armed older implementation cannot clear a superseding implementation", async () => {
	const { mock, context, handoff } = await beginImplementation("clear-after-first-run");
	const contextHook = mock.handlers.get("context_with_system")?.[0];
	assert.ok(contextHook);
	await contextHook({ messages: [{ role: "user", content: handoff }] }, context.ctx);
	const firstId = latestState(mock).activeImplementation?.id;

	await mock.commands.get("plan")?.handler("start", context.ctx);
	const complete = [...mock.tools.values()].find((tool) => tool.name === "plan_mode_complete")?.execute as
		| ((...args: unknown[]) => Promise<unknown>)
		| undefined;
	assert.ok(complete);
	await complete("replacement", { plan: "# Replacement plan" }, undefined, undefined, context.ctx);
	await mock.commands.get("plan")?.handler("implement", context.ctx);
	const secondId = latestState(mock).activeImplementation?.id;
	assert.notEqual(secondId, firstId);

	await mock.handlers.get("agent_settled")?.[0]?.({}, context.ctx);
	assert.equal(latestState(mock).activeImplementation?.id, secondId);
	const secondHandoff = mock.sentUserMessages.at(-1)?.content ?? "";
	await contextHook({ messages: [{ role: "user", content: secondHandoff }] }, context.ctx);
	await mock.handlers.get("agent_settled")?.[0]?.({}, context.ctx);
	assert.equal(latestState(mock).activeImplementation, undefined);
});

test("the ready chooser leaves retention details to the implementation menu", async () => {
	for (const [retention, preview] of [
		["clear-on-start", "Off; use conversation history only"],
		["clear-after-first-run", "Through the first implementation run"],
		["keep", "Until /plan exit"],
	] as const) {
		let menuTitle = "";
		const mock = createPlanPi({ activeTools: ["read"] });
		planMode(mock.pi, {
			readSettings: async () => ({
				kind: "loaded" as const,
				settings: {
					thinkingLevel: "inherit" as const,
					implementationPlanRetention: retention,
				},
			}),
		});
		const context = createPlanContext({
			hasUI: true,
			select: async (title: string) => {
				menuTitle = title;
				return "Stay in Plan mode";
			},
		});
		await mock.handlers.get("session_start")?.[0]?.({}, context.ctx);
		await mock.commands.get("plan")?.handler("start", context.ctx);
		const complete = [...mock.tools.values()].find((tool) => tool.name === "plan_mode_complete")?.execute as
			| ((...args: unknown[]) => Promise<unknown>)
			| undefined;
		assert.ok(complete);
		await complete("complete", { plan: PLAN }, undefined, undefined, context.ctx);
		await mock.handlers.get("agent_settled")?.[0]?.({}, context.ctx);
		assert.match(menuTitle, /^Plan ready/u);
		assert.doesNotMatch(menuTitle, new RegExp(preview.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "i"));
	}
});

test("changing Settings does not retroactively change an active implementation", async () => {
	const directory = makeTestTempDir("pi-plan-retention-settings-", onTestFinished);
	const settingsPath = join(directory, "pi-plan-mode.json");
	const mock = createPlanPi({ activeTools: ["read", "edit"] });
	planMode(mock.pi, {
		settingsPath,
		readSettings: async () => ({
			kind: "loaded" as const,
			settings: {
				thinkingLevel: "inherit" as const,
				implementationPlanRetention: "keep" as const,
			},
		}),
	});
	let openedSettings = false;
	let changedSetting = false;
	const context = createPlanContext({
		hasUI: true,
		select: async (_title: string, options: string[]) => {
			if (options.includes("Settings")) {
				if (openedSettings) return undefined;
				openedSettings = true;
				return "Settings";
			}
			if (changedSetting) return undefined;
			changedSetting = true;
			return options.find((option) => option.startsWith("Plan reinjection"));
		},
	});
	await mock.handlers.get("session_start")?.[0]?.({}, context.ctx);
	await mock.commands.get("plan")?.handler("start", context.ctx);
	const complete = [...mock.tools.values()].find((tool) => tool.name === "plan_mode_complete")?.execute as
		| ((...args: unknown[]) => Promise<unknown>)
		| undefined;
	assert.ok(complete);
	await complete("complete", { plan: PLAN }, undefined, undefined, context.ctx);
	await mock.commands.get("plan")?.handler("implement", context.ctx);
	assert.equal(latestState(mock).activeImplementation?.retention, "keep");

	await mock.commands.get("plan")?.handler("", context.ctx);
	assert.equal(
		(
			JSON.parse(await readFile(settingsPath, "utf8")) as {
				implementationPlanRetention?: string;
			}
		).implementationPlanRetention,
		"clear-on-start",
	);
	assert.equal(latestState(mock).activeImplementation?.retention, "keep");
	const handoff = mock.sentUserMessages.at(-1)?.content ?? "";
	await mock.handlers.get("context_with_system")?.[0]?.(
		{ messages: [{ role: "user", content: handoff }] },
		context.ctx,
	);
	await mock.handlers.get("agent_settled")?.[0]?.({}, context.ctx);
	assert.equal(latestState(mock).activeImplementation?.retention, "keep");
});

test("restored cleanup policies re-arm safely in the replacement session", async () => {
	for (const retention of ["clear-on-start", "clear-after-first-run"] as const) {
		const restoredEntry = stateEntry({
			enabled: false,
			awaitingAction: false,
			activeImplementation: {
				id: `restored-${retention}`,
				plan: PLAN,
				source: "plan_mode_complete",
				startedAt: 42,
				retention,
			},
		});
		const mock = createPlanPi({ activeTools: ["read", "edit"] });
		planMode(mock.pi);
		const context = createPlanContext({
			sessionManager: {
				getBranch: () => [restoredEntry],
				getEntries: () => [restoredEntry],
			},
		});
		await mock.handlers.get("session_start")?.[0]?.({ reason: "resume" }, context.ctx);
		const transformed = (await mock.handlers.get("context_with_system")?.[0]?.(
			{ messages: [{ role: "user", content: "Continue after resume" }] },
			context.ctx,
		)) as { messages: unknown[] };
		// `clear-on-start` guarantees nothing, so the one an older version saved is dropped.
		if (retention === "clear-on-start") assert.doesNotMatch(JSON.stringify(transformed.messages), /Retained plan/);
		else {
			assert.match(JSON.stringify(transformed.messages), /Retained plan/);
			assert.equal(context.statuses.get("plan-mode"), "plan implementing");
			await mock.handlers.get("agent_settled")?.[0]?.({}, context.ctx);
		}
		assert.equal(latestState(mock)?.activeImplementation, undefined);
		assert.equal(context.statuses.get("plan-mode"), undefined);
	}
});

test("manual exit clears every retention policy before its automatic boundary", async () => {
	for (const retention of ["keep", "clear-on-start", "clear-after-first-run"] as const) {
		const { mock, context } = await beginImplementation(retention);
		await mock.commands.get("plan")?.handler("exit", context.ctx);
		assert.equal(latestState(mock).activeImplementation, undefined);
		assert.equal(context.statuses.get("plan-mode"), undefined);
	}
});
