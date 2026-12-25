import assert from "node:assert/strict";
import { createTuiHarness } from "@narumitw/pi-tui-kit/testing";
import { onTestFinished, test, vi } from "vitest";
import planMode, { completePlanArguments } from "../src/plan-mode.ts";
import { restorePlanModeState } from "../src/state.ts";
import { createCustomSelectorHarness, createPlanContext, createPlanPi } from "./fixtures/support.ts";
import { renderMockWidget } from "./fixtures/widget-support.ts";

const PLAN = `# Saved implementation plan

1. Preserve the plan in this session.
2. Implement it later.`;
const STATE_ENTRY_TYPE = "plan-mode-state";
const STABLE_READ_EDIT_TOOLS = ["read", "edit", "plan_mode_question", "plan_mode_complete"];
const MODEL = { provider: "test-provider", id: "test-model" };
const AVAILABLE_MODEL_REGISTRY = {
	getApiKeyAndHeaders: async () => ({ ok: true as const }),
};

function stateEntry(data: Record<string, unknown>) {
	return { type: "custom", customType: STATE_ENTRY_TYPE, data };
}

function latestState(entries: readonly { data: unknown }[]) {
	return entries.at(-1)?.data as
		| {
				enabled?: boolean;
				latestPlan?: string;
				savedPlan?: { plan?: string; source?: string };
				activeImplementation?: { plan?: string };
		  }
		| undefined;
}

async function completePlan(mock: ReturnType<typeof createPlanPi>, ctx: ReturnType<typeof createPlanContext>["ctx"]) {
	const complete = [...mock.tools.values()].find((candidate) => candidate.name === "plan_mode_complete")?.execute as
		| ((...args: unknown[]) => Promise<unknown>)
		| undefined;
	assert.ok(complete);
	await complete("complete", { plan: PLAN }, undefined, undefined, ctx);
}

test("saved Plan state restores from the active branch and rejects malformed values", () => {
	const savedPlan = { plan: PLAN, source: "plan_mode_complete" };
	const restored = restorePlanModeState(
		[stateEntry({ enabled: false, awaitingAction: false, savedPlan })],
		STATE_ENTRY_TYPE,
	) as ReturnType<typeof restorePlanModeState> & { savedPlan?: unknown };
	assert.deepEqual(restored.savedPlan, savedPlan);
	assert.equal(restored.enabled, false);
	assert.equal(restored.latestPlan, undefined);
	assert.equal(restored.activeImplementation, undefined);

	for (const invalidSavedPlan of [
		undefined,
		null,
		{},
		{ plan: " \n", source: "plan_mode_complete" },
		{ plan: "x".repeat(50_001), source: "plan_mode_complete" },
		{ plan: PLAN, source: "unknown" },
	]) {
		const invalid = restorePlanModeState(
			[stateEntry({ enabled: false, awaitingAction: false, savedPlan: invalidSavedPlan })],
			STATE_ENTRY_TYPE,
		) as ReturnType<typeof restorePlanModeState> & { savedPlan?: unknown };
		assert.equal(invalid.savedPlan, undefined);
	}

	const activeImplementation = {
		id: "implementation-1",
		plan: "# Active implementation",
		source: "plan_mode_complete",
		startedAt: 42,
	};
	const mixed = restorePlanModeState(
		[
			stateEntry({
				enabled: false,
				awaitingAction: false,
				activeImplementation,
				savedPlan,
			}),
		],
		STATE_ENTRY_TYPE,
	) as ReturnType<typeof restorePlanModeState> & { savedPlan?: unknown };
	assert.deepEqual(mixed.activeImplementation, { ...activeImplementation, retention: "keep" });
	assert.equal(mixed.savedPlan, undefined);
});

test("plan save exits Plan mode, restores runtime state, and takes nothing out of the history", async () => {
	const mock = createPlanPi({ activeTools: ["read", "edit"], thinkingLevel: "low" });
	planMode(mock.pi, {
		readSettings: async () => ({
			kind: "loaded" as const,
			settings: { thinkingLevel: "medium" as const },
		}),
	});
	const context = createPlanContext({ hasUI: true });
	await mock.handlers.get("session_start")?.[0]?.({}, context.ctx);
	await mock.commands.get("plan")?.handler("start", context.ctx);
	assert.equal(mock.thinkingLevel, "medium");
	await completePlan(mock, context.ctx);

	await mock.commands.get("plan")?.handler("save", context.ctx);

	assert.equal(context.statuses.get("plan-mode"), "plan saved");
	assert.match(renderMockWidget(context.widgets.get("plan-mode-plan")).join("\n"), /plan saved/i);
	assert.deepEqual(mock.pi.getActiveTools(), ["read", "edit", "plan_mode_question", "plan_mode_complete"]);
	assert.equal(mock.thinkingLevel, "low");
	assert.equal(mock.sentUserMessages.length, 0);
	assert.match(context.notifications.at(-1)?.message ?? "", /saved for later/i);
	assert.deepEqual(latestState(mock.entries)?.savedPlan, {
		plan: PLAN,
		source: "plan_mode_complete",
	});
	assert.equal(latestState(mock.entries)?.enabled, false);
	assert.equal(latestState(mock.entries)?.latestPlan, undefined);
	assert.equal(latestState(mock.entries)?.activeImplementation, undefined);

	const contextHook = mock.handlers.get("context_with_system")?.[0];
	assert.ok(contextHook);
	const history = [
		{
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "complete-1",
					name: "plan_mode_complete",
					arguments: { plan: PLAN },
				},
			],
		},
		{
			role: "toolResult",
			toolCallId: "complete-1",
			toolName: "plan_mode_complete",
			content: [{ type: "text", text: PLAN }],
			details: { version: 1, source: "plan_mode_complete", plan: PLAN },
		},
		{ role: "custom", customType: "proposed-plan", content: PLAN },
		{ role: "user", content: "Unrelated work" },
	];
	const transformed = (await contextHook({ messages: history }, context.ctx)) as { messages: unknown[] };
	assert.match(JSON.stringify(transformed.messages[0]), /CONTRACT v1: NORMAL/u);
	// Only the display copy that older versions saved is left out.
	assert.deepEqual(
		transformed.messages.slice(1),
		history.filter((message) => !("customType" in message)),
	);

	const entriesBeforeRepeat = mock.entries.length;
	await mock.commands.get("plan")?.handler("save", context.ctx);
	assert.equal(mock.entries.length, entriesBeforeRepeat);
	assert.equal(context.statuses.get("plan-mode"), "plan saved");
	assert.match(context.notifications.at(-1)?.message ?? "", /no completed plan/i);
});

test("user-opened ready menu exposes Save for later", async () => {
	const mock = createPlanPi({ activeTools: ["read", "edit"] });
	planMode(mock.pi, { readSettings: async () => ({ kind: "missing" as const }) });
	// Ctrl+C closes the chooser the proposal opens; the digit runs Save in the one /plan reopens.
	const keys = ["\u0003", "6"];
	const context = createPlanContext({
		mode: "tui",
		hasUI: true,
		custom: async (factory: unknown) => {
			const harness = createCustomSelectorHarness(factory);
			assert.equal(harness.isPiTuiKitScreen, false);
			harness.handleInput(keys.shift() as string);
			return harness.resultPromise;
		},
		select: async () => assert.fail("/plan must reopen the chooser, not a selector"),
	});
	await mock.commands.get("plan")?.handler("start", context.ctx);
	await completePlan(mock, context.ctx);
	await mock.handlers.get("agent_settled")?.[0]?.({}, context.ctx);
	assert.equal(context.statuses.get("plan-mode"), "plan ready");

	await mock.commands.get("plan")?.handler("", context.ctx);
	assert.deepEqual(keys, []);
	assert.equal(context.statuses.get("plan-mode"), "plan saved");
	assert.equal(latestState(mock.entries)?.savedPlan?.plan, PLAN);
});

test("an RPC host keeps the ready selector under one short status line", async () => {
	const mock = createPlanPi({ activeTools: ["read", "edit"] });
	planMode(mock.pi, { readSettings: async () => ({ kind: "missing" as const }) });
	const titles: string[] = [];
	const context = createPlanContext({
		mode: "rpc",
		hasUI: true,
		custom: async () => assert.fail("RPC cannot draw the chooser"),
		select: async (title: string, options: string[]) => {
			titles.push(title);
			assert.deepEqual(
				options.filter((option) => option !== "Close"),
				[
					"Show latest proposed plan",
					"Implement here",
					"Start fresh and implement",
					"Export plan…",
					"Edit plan…",
					"Save for later",
					"Stay in Plan mode",
					"Discard plan and exit",
				],
			);
			return titles.length === 1 ? undefined : "Save for later";
		},
	});
	await mock.commands.get("plan")?.handler("start", context.ctx);
	await completePlan(mock, context.ctx);
	await mock.handlers.get("agent_settled")?.[0]?.({}, context.ctx);
	assert.equal(context.statuses.get("plan-mode"), "plan ready");

	await mock.commands.get("plan")?.handler("", context.ctx);
	assert.deepEqual(titles, [
		"Proposed plan ready",
		"Proposed plan ready\nPlan ready. /plan settings lists the allowed tools.",
	]);
	assert.equal(context.statuses.get("plan-mode"), "plan saved");
	assert.equal(latestState(mock.entries)?.savedPlan?.plan, PLAN);
});

test("print and JSON reject bare /plan on a ready plan and keep it ready", async () => {
	for (const mode of ["print", "json"] as const) {
		const mock = createPlanPi({ activeTools: ["read", "edit"] });
		planMode(mock.pi, { readSettings: async () => ({ kind: "missing" as const }) });
		const context = createPlanContext({ mode, hasUI: false });
		await mock.commands.get("plan")?.handler("start", context.ctx);
		await completePlan(mock, context.ctx);
		await mock.handlers.get("agent_settled")?.[0]?.({}, context.ctx);
		const before = context.notifications.length;

		await assert.rejects(
			mock.commands.get("plan")?.handler("", context.ctx) as Promise<unknown>,
			/^Error: The interactive \/plan menu is unavailable in print and JSON modes\. Use \/plan start to enter, or \/plan implement, \/plan save, \/plan export, or \/plan exit for a ready plan\. \/plan <prompt> declines a ready plan and continues planning\.$/u,
		);

		// The route is refused before the status line: nothing here names `/plan settings`.
		assert.equal(context.notifications.length, before);
		assert.equal(context.statuses.get("plan-mode"), "plan ready");
	}
});

test("saved Plan management can show, implement, clear, or cancel", async () => {
	for (const scenario of [
		{ mode: "rpc", selection: "Show saved plan", expected: "saved" },
		{ mode: "rpc", selection: "Implement here", expected: "history" },
		{ mode: "tui", selection: "Clear saved plan", expected: "cleared" },
		{ mode: "tui", selection: undefined, expected: "saved" },
	] as const) {
		const savedEntry = stateEntry({
			enabled: false,
			awaitingAction: false,
			savedPlan: { plan: PLAN, source: "plan_mode_complete" },
		});
		const mock = createPlanPi({ activeTools: ["read", "edit"] });
		planMode(mock.pi, { readSettings: async () => ({ kind: "missing" as const }) });
		const context = createPlanContext({
			mode: scenario.mode,
			model: MODEL,
			modelRegistry: AVAILABLE_MODEL_REGISTRY,
			sessionManager: {
				getSessionId: () => "test-session",
				getBranch: () => [savedEntry],
				getEntries: () => [savedEntry],
			},
			select: async (title: string, options: string[]) => {
				assert.match(title, /Plan reinjection: Off; use conversation history only/i);
				assert.deepEqual(
					options.filter((option) => option !== "Close"),
					[
						"Show saved plan",
						"Implement here",
						"Start fresh and implement",
						"Export plan…",
						"Edit plan…",
						"Settings",
						"Clear saved plan",
					],
				);
				return scenario.selection;
			},
		});
		await mock.handlers.get("session_start")?.[0]?.({}, context.ctx);
		const entriesBeforeMenu = mock.entries.length;
		await mock.commands.get("plan")?.handler("", context.ctx);

		if (scenario.expected === "saved") {
			assert.equal(context.statuses.get("plan-mode"), "plan saved");
			if (scenario.selection) {
				assert.match(context.notifications.at(-1)?.message ?? "", /Saved Plan.*Saved implementation plan/is);
				assert.equal(
					mock.sentMessages.some(({ message }) => (message as { customType?: string }).customType === "proposed-plan"),
					false,
				);
			} else {
				assert.equal(mock.entries.length, entriesBeforeMenu);
			}
			await mock.handlers.get("session_shutdown")?.[0]?.({}, context.ctx);
			assert.equal(latestState(mock.entries)?.savedPlan?.plan, PLAN);
		} else if (scenario.expected === "history") {
			assert.equal(context.statuses.get("plan-mode"), undefined);
			assert.match(String(mock.sentUserMessages.at(-1)?.content ?? ""), /Saved implementation plan/);
			assert.equal(latestState(mock.entries)?.savedPlan, undefined);
			assert.equal(latestState(mock.entries)?.activeImplementation, undefined);
		} else {
			assert.equal(context.statuses.get("plan-mode"), undefined);
			assert.equal(latestState(mock.entries)?.savedPlan, undefined);
		}
	}
});

test("failed ready implementation restores a manual Plan thinking level", async () => {
	const mock = createPlanPi({ activeTools: ["read", "edit"], thinkingLevel: "low" });
	planMode(mock.pi, {
		readSettings: async () => ({
			kind: "loaded" as const,
			settings: { thinkingLevel: "medium" as const },
		}),
	});
	const context = createPlanContext();
	await mock.handlers.get("session_start")?.[0]?.({}, context.ctx);
	await mock.commands.get("plan")?.handler("start", context.ctx);
	mock.pi.setThinkingLevel("high");
	await mock.handlers.get("thinking_level_select")?.[0]?.({ level: "high", previousLevel: "medium" }, context.ctx);
	await completePlan(mock, context.ctx);
	mock.pi.sendUserMessage = () => {
		throw new Error("ready handoff failed");
	};

	await mock.commands.get("plan")?.handler("implement", context.ctx);

	assert.equal(context.statuses.get("plan-mode"), "plan ready");
	assert.equal(mock.thinkingLevel, "high");
	assert.equal(latestState(mock.entries)?.latestPlan, PLAN);
	assert.match(context.notifications.at(-1)?.message ?? "", /ready handoff failed/);
});

test("saved Plan direct routes show, reject busy implementation, roll back failures, and clear", async () => {
	const tui = createTuiHarness();
	onTestFinished(() => tui.dispose());
	let idle = true;
	const savedEntry = stateEntry({
		enabled: false,
		awaitingAction: false,
		savedPlan: { plan: PLAN, source: "plan_mode_complete" },
	});
	const mock = createPlanPi({ activeTools: ["read", "edit"] });
	planMode(mock.pi);
	const context = createPlanContext({
		mode: "tui",
		hasUI: true,
		custom: tui.custom,
		isIdle: () => idle,
		model: MODEL,
		modelRegistry: AVAILABLE_MODEL_REGISTRY,
		sessionManager: {
			getSessionId: () => "test-session",
			getBranch: () => [savedEntry],
			getEntries: () => [savedEntry],
		},
	});
	await mock.handlers.get("session_start")?.[0]?.({}, context.ctx);

	const before = mock.sentMessages.length;
	for (const command of ["show", ""]) {
		let closed = false;
		const showing = mock.commands.get("plan")?.handler(command, context.ctx);
		void showing?.then(() => {
			closed = true;
		});
		await tui.waitForOpen();
		if (!command) {
			assert.match(tui.render().join("\n"), /Show saved plan/u);
			const menu = tui.resultPromise;
			tui.press("tui.select.confirm");
			await menu;
			await tui.waitForOpen();
		}
		assert.match(tui.render().join("\n"), /Saved Plan.*Saved implementation plan/is);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(closed, false, "the command waits for the viewer");
		tui.press("tui.select.cancel");
		await showing;
		assert.equal(mock.sentMessages.length, before);
		assert.equal(mock.sentUserMessages.length, 0);
	}

	mock.pi.sendUserMessage = () => {
		throw new Error("saved handoff failed");
	};
	await mock.commands.get("plan")?.handler("implement", context.ctx);
	assert.equal(context.statuses.get("plan-mode"), "plan saved");
	assert.equal(latestState(mock.entries)?.savedPlan?.plan, PLAN);
	assert.equal(latestState(mock.entries)?.activeImplementation, undefined);
	assert.match(context.notifications.at(-1)?.message ?? "", /saved handoff failed/);

	mock.pi.sendUserMessage = (text: string, options?: unknown) => {
		mock.sentUserMessages.push({ content: text, options });
	};
	idle = false;
	await mock.commands.get("plan")?.handler("implement", context.ctx);
	assert.equal(context.statuses.get("plan-mode"), "plan saved");
	assert.equal(mock.sentUserMessages.length, 0);
	assert.match(context.notifications.at(-1)?.message ?? "", /run is active.*retry/i);

	idle = true;
	await mock.commands.get("plan")?.handler("implement", context.ctx);
	assert.equal(context.statuses.get("plan-mode"), undefined);
	assert.equal(mock.sentUserMessages.at(-1)?.options, undefined);
	assert.match(String(mock.sentUserMessages.at(-1)?.content ?? ""), /Saved implementation plan/);
	assert.equal(latestState(mock.entries)?.savedPlan, undefined);
	assert.equal(latestState(mock.entries)?.activeImplementation, undefined);

	const clearMock = createPlanPi({ activeTools: ["read"] });
	planMode(clearMock.pi);
	const clearContext = createPlanContext({
		sessionManager: {
			getSessionId: () => "test-session",
			getBranch: () => [savedEntry],
			getEntries: () => [savedEntry],
		},
	});
	await clearMock.handlers.get("session_start")?.[0]?.({}, clearContext.ctx);
	await clearMock.commands.get("plan")?.handler("exit", clearContext.ctx);
	assert.equal(clearContext.statuses.get("plan-mode"), undefined);
	assert.equal(latestState(clearMock.entries)?.savedPlan, undefined);
	assert.match(clearContext.notifications.at(-1)?.message ?? "", /saved plan cleared/i);
});

test("saved Plan implementation preflight retains state on auth failure or session replacement", async () => {
	const savedEntry = stateEntry({
		enabled: false,
		awaitingAction: false,
		savedPlan: { plan: PLAN, source: "plan_mode_complete" },
	});
	const authFailure = createPlanPi({ activeTools: ["read", "edit"] });
	planMode(authFailure.pi);
	const authFailureContext = createPlanContext({
		hasUI: true,
		model: MODEL,
		modelRegistry: {
			getApiKeyAndHeaders: async () => ({ ok: false as const, error: "No test auth" }),
		},
		sessionManager: {
			getSessionId: () => "test-session",
			getBranch: () => [savedEntry],
			getEntries: () => [savedEntry],
		},
	});
	await authFailure.handlers.get("session_start")?.[0]?.({}, authFailureContext.ctx);
	await authFailure.commands.get("plan")?.handler("implement", authFailureContext.ctx);
	assert.equal(authFailureContext.statuses.get("plan-mode"), "plan saved");
	assert.equal(authFailure.sentUserMessages.length, 0);
	assert.match(authFailureContext.notifications.at(-1)?.message ?? "", /No test auth/);

	let resolveAuth!: (result: { ok: true }) => void;
	const authPending = new Promise<{ ok: true }>((resolve) => {
		resolveAuth = resolve;
	});
	const replaced = createPlanPi({ activeTools: ["read", "edit"] });
	planMode(replaced.pi);
	const replacedContext = createPlanContext({
		hasUI: true,
		model: MODEL,
		modelRegistry: { getApiKeyAndHeaders: () => authPending },
		sessionManager: {
			getSessionId: () => "test-session",
			getBranch: () => [savedEntry],
			getEntries: () => [savedEntry],
		},
	});
	await replaced.handlers.get("session_start")?.[0]?.({}, replacedContext.ctx);
	const pendingImplementation = replaced.commands.get("plan")?.handler("implement", replacedContext.ctx);
	await replaced.handlers.get("session_shutdown")?.[0]?.({}, replacedContext.ctx);
	resolveAuth({ ok: true });
	await pendingImplementation;
	assert.equal(replaced.sentUserMessages.length, 0);
	assert.equal(latestState(replaced.entries)?.savedPlan?.plan, PLAN);
});

test("saved Plan implementation stops when the branch changes as preflight returns", async () => {
	const savedEntry = stateEntry({
		enabled: false,
		awaitingAction: false,
		savedPlan: { plan: PLAN, source: "plan_mode_complete" },
	});
	let resolveAuth!: (result: { ok: true }) => void;
	const authPending = new Promise<{ ok: true }>((resolve) => {
		resolveAuth = resolve;
	});
	let authRequested!: () => void;
	const authStarted = new Promise<void>((resolve) => {
		authRequested = resolve;
	});
	const mock = createPlanPi({ activeTools: ["read", "edit"] });
	planMode(mock.pi);
	const context = createPlanContext({
		hasUI: true,
		model: MODEL,
		modelRegistry: {
			getApiKeyAndHeaders: () => {
				authRequested();
				return authPending;
			},
		},
		sessionManager: {
			getSessionId: () => "test-session",
			getBranch: () => [savedEntry],
			getEntries: () => [savedEntry],
		},
	});
	await mock.handlers.get("session_start")?.[0]?.({}, context.ctx);
	const pendingImplementation = mock.commands.get("plan")?.handler("implement", context.ctx);
	await authStarted;
	// Registered after the preflight's own await, so this runs once the preflight has returned
	// true and before `startImplementation` resumes.
	let tree: Promise<unknown> | undefined;
	const branchChanged = authPending.then(() => {
		tree = Promise.resolve(mock.handlers.get("session_tree")?.[0]?.({}, context.ctx));
	});
	resolveAuth({ ok: true });
	await branchChanged;
	await pendingImplementation;
	await tree;
	assert.equal(mock.sentUserMessages.length, 0);
	assert.equal(context.statuses.get("plan-mode"), "plan saved");
	assert.deepEqual(mock.entries, []);
});

test("saved Plan survives resume and blocks replacement workflows", async () => {
	const savedEntry = stateEntry({
		enabled: false,
		awaitingAction: false,
		savedPlan: { plan: PLAN, source: "plan_mode_complete" },
	});
	const mock = createPlanPi({ activeTools: ["read", "edit"] });
	planMode(mock.pi);
	const context = createPlanContext({
		hasUI: true,
		sessionManager: {
			getSessionId: () => "test-session",
			getBranch: () => [savedEntry],
			getEntries: () => [savedEntry],
		},
	});
	await mock.handlers.get("session_start")?.[0]?.({}, context.ctx);
	await mock.commands.get("plan")?.handler("start", context.ctx);
	await mock.commands.get("plan")?.handler("design something else", context.ctx);
	await mock.commands.get("plan")?.handler("tools", context.ctx);
	assert.equal(mock.sentUserMessages.length, 0);
	assert.deepEqual(mock.pi.getActiveTools(), STABLE_READ_EDIT_TOOLS);
	assert.equal(context.statuses.get("plan-mode"), "plan saved");
	assert.match(context.notifications.at(-1)?.message ?? "", /implement or clear/i);
	await mock.handlers.get("session_shutdown")?.[0]?.({}, context.ctx);
	assert.equal(latestState(mock.entries)?.savedPlan?.plan, PLAN);
});

test("saved Plan no-UI management is observable without changing state", async () => {
	for (const mode of ["print", "json"] as const) {
		const savedEntry = stateEntry({
			enabled: false,
			awaitingAction: false,
			savedPlan: { plan: PLAN, source: "plan_mode_complete" },
		});
		const mock = createPlanPi({ activeTools: ["read", "edit"] });
		planMode(mock.pi);
		const context = createPlanContext({
			mode,
			hasUI: false,
			sessionManager: {
				getSessionId: () => "test-session",
				getBranch: () => [savedEntry],
				getEntries: () => [savedEntry],
			},
		});
		await mock.handlers.get("session_start")?.[0]?.({}, context.ctx);
		await assert.rejects(
			mock.commands.get("plan")?.handler("", context.ctx) as Promise<unknown>,
			/\/plan start.*\/plan <prompt> declines a ready plan/i,
		);
		await assert.rejects(
			mock.commands.get("plan")?.handler("design something else", context.ctx) as Promise<unknown>,
			/implement or clear/i,
		);
		await assert.rejects(
			mock.commands.get("plan")?.handler("tools", context.ctx) as Promise<unknown>,
			/implement or clear/i,
		);
		const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		try {
			await mock.commands.get("plan")?.handler("show", context.ctx);
			assert.deepEqual(stderr.mock.calls, [[`**Saved Plan**\n\n${PLAN}\n`]]);
		} finally {
			stderr.mockRestore();
		}
		await assert.rejects(
			mock.commands.get("plan")?.handler("implement", context.ctx) as Promise<unknown>,
			/saved plan.*print|print.*saved plan/i,
		);
		assert.equal(context.statuses.get("plan-mode"), "plan saved");
		assert.deepEqual(mock.pi.getActiveTools(), STABLE_READ_EDIT_TOOLS);
		await mock.handlers.get("session_shutdown")?.[0]?.({}, context.ctx);
		assert.equal(latestState(mock.entries)?.savedPlan?.plan, PLAN);
	}
});

test("print and JSON modes can save and clear a ready plan", async () => {
	for (const mode of ["print", "json"] as const) {
		const mock = createPlanPi({ activeTools: ["read", "edit"] });
		planMode(mock.pi);
		const context = createPlanContext({ mode, hasUI: false });
		await mock.handlers.get("session_start")?.[0]?.({}, context.ctx);
		await mock.commands.get("plan")?.handler("start", context.ctx);
		await completePlan(mock, context.ctx);

		await mock.commands.get("plan")?.handler("save", context.ctx);
		assert.equal(context.statuses.get("plan-mode"), "plan saved");
		assert.equal(latestState(mock.entries)?.savedPlan?.plan, PLAN);
		assert.deepEqual(mock.pi.getActiveTools(), ["read", "edit", "plan_mode_question", "plan_mode_complete"]);

		const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		try {
			await mock.commands.get("plan")?.handler("show", context.ctx);
			assert.deepEqual(stderr.mock.calls, [[`**Saved Plan**\n\n${PLAN}\n`]]);
		} finally {
			stderr.mockRestore();
		}
		await assert.rejects(
			mock.commands.get("plan")?.handler("implement", context.ctx) as Promise<unknown>,
			/saved plan.*print|print.*saved plan/i,
		);
		assert.equal(latestState(mock.entries)?.savedPlan?.plan, PLAN);
		assert.equal(mock.sentUserMessages.length, 0);

		await mock.commands.get("plan")?.handler(mode === "json" ? "off" : "exit", context.ctx);
		assert.equal(context.statuses.get("plan-mode"), undefined);
		assert.equal(latestState(mock.entries)?.savedPlan, undefined);
	}
});

test("session shutdown disposes a saved Plan menu without a late transition", async () => {
	let menuHarness: ReturnType<typeof createCustomSelectorHarness> | undefined;
	let markStarted!: () => void;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	const savedEntry = stateEntry({
		enabled: false,
		awaitingAction: false,
		savedPlan: { plan: PLAN, source: "plan_mode_complete" },
	});
	const mock = createPlanPi({ activeTools: ["read", "edit"] });
	planMode(mock.pi);
	const context = createPlanContext({
		mode: "tui",
		sessionManager: {
			getSessionId: () => "test-session",
			getBranch: () => [savedEntry],
			getEntries: () => [savedEntry],
		},
		custom: async (factory: unknown) => {
			menuHarness = createCustomSelectorHarness(factory);
			markStarted();
			return menuHarness.resultPromise;
		},
	});
	await mock.handlers.get("session_start")?.[0]?.({}, context.ctx);
	const pendingMenu = mock.commands.get("plan")?.handler("", context.ctx);
	await started;
	await mock.handlers.get("session_shutdown")?.[0]?.({}, context.ctx);
	await pendingMenu;

	assert.ok(menuHarness);
	assert.equal(context.statuses.get("plan-mode"), undefined);
	assert.deepEqual(mock.pi.getActiveTools(), STABLE_READ_EDIT_TOOLS);
	assert.equal(latestState(mock.entries)?.savedPlan?.plan, PLAN);
	assert.equal(mock.sentMessages.length, 0);
	assert.equal(mock.sentUserMessages.length, 0);
});

test("plan save autocomplete is public and saving fails closed without a ready plan", async () => {
	assert.deepEqual(
		completePlanArguments("")?.map((item) => item.value),
		["start", "auto", "show", "finalize", "implement", "save", "settings", "export", "exit", "off", "tools"],
	);
	assert.deepEqual(
		completePlanArguments("sa")?.map((item) => item.value),
		["save"],
	);
	assert.equal(completePlanArguments("save "), null);

	const mock = createPlanPi({ activeTools: ["read"] });
	planMode(mock.pi);
	const context = createPlanContext({ hasUI: true });
	await mock.commands.get("plan")?.handler("save", context.ctx);
	assert.equal(context.statuses.get("plan-mode"), undefined);
	assert.equal(mock.sentUserMessages.length, 0);
	assert.equal(latestState(mock.entries)?.savedPlan, undefined);
	assert.match(context.notifications.at(-1)?.message ?? "", /no completed plan/i);

	const printMock = createPlanPi({ activeTools: ["read"] });
	planMode(printMock.pi);
	const printContext = createPlanContext({ mode: "print", hasUI: false });
	await assert.rejects(
		printMock.commands.get("plan")?.handler("save", printContext.ctx) as Promise<unknown>,
		/no completed plan/i,
	);
});
