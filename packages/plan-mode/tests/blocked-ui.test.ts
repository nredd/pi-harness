import assert from "node:assert/strict";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { test } from "vitest";
import { withBlockedUi, withBlockedUiContext } from "../src/blocked-ui.ts";
import planMode from "../src/plan-mode.ts";
import { askPlanModeQuestions } from "../src/question-tool.ts";
import { chooseReadyPlanAction } from "../src/ready-plan-chooser.ts";
import {
	createCustomSelectorHarness,
	createPlanContext,
	createPlanPi,
	showPlanModeMenu,
	showReadyPlanMenu,
} from "./fixtures/support.ts";

test("withBlockedUi defaults blockedKind and blocked while preserving explicit caller options", async () => {
	const calls: Array<{ method: string; opts: unknown }> = [];
	const base = createPlanContext({
		mode: "tui",
		hasUI: true,
		select: async (_title: string, _options: string[], opts?: unknown) => {
			calls.push({ method: "select", opts });
			return "a";
		},
		confirm: async (_title: string, _body: string, opts?: unknown) => {
			calls.push({ method: "confirm", opts });
			return true;
		},
		input: async (_title: string, _placeholder?: string, opts?: unknown) => {
			calls.push({ method: "input", opts });
			return "value";
		},
		custom: async (_factory: unknown, opts?: unknown) => {
			calls.push({ method: "custom", opts });
			return "done";
		},
	});

	const wrapped = withBlockedUi(base.ctx.ui, "permission", "Plan action required");
	assert.equal(await wrapped.select("Pick", ["a"]), "a");
	assert.equal(await wrapped.select("Pick", ["a"], { blockedKind: "question", timeout: 50 }), "a");
	assert.equal(await wrapped.confirm("Sure?", "Body"), true);
	assert.equal(await wrapped.confirm("Sure?", "Body", { blockedKind: "question" }), true);
	assert.equal(await wrapped.input("Name"), "value");
	assert.equal(await wrapped.input("Name", "ph", { blockedKind: "question" }), "value");
	assert.equal(await wrapped.custom(() => ({ render: () => [], invalidate() {} })), "done");
	assert.equal(
		await wrapped.custom(() => ({ render: () => [], invalidate() {} }), {
			overlay: true,
			blocked: { kind: "question", message: "Custom" },
		}),
		"done",
	);

	wrapped.notify("hello", "info");
	assert.deepEqual(base.notifications, [{ message: "hello", level: "info" }]);

	assert.deepEqual(calls, [
		{ method: "select", opts: { blockedKind: "permission" } },
		{ method: "select", opts: { blockedKind: "question", timeout: 50 } },
		{ method: "confirm", opts: { blockedKind: "permission" } },
		{ method: "confirm", opts: { blockedKind: "question" } },
		{ method: "input", opts: { blockedKind: "permission" } },
		{ method: "input", opts: { blockedKind: "question" } },
		{ method: "custom", opts: { blocked: { kind: "permission", message: "Plan action required" } } },
		{ method: "custom", opts: { overlay: true, blocked: { kind: "question", message: "Custom" } } },
	]);
});

test("withBlockedUiContext wraps ctx.ui while keeping other context properties intact", async () => {
	let capturedOpts: unknown;
	const base = createPlanContext({
		mode: "rpc",
		hasUI: true,
		select: async (_title: string, _options: string[], opts?: unknown) => {
			capturedOpts = opts;
			return "x";
		},
	});
	const wrappedCtx = withBlockedUiContext(base.ctx, "question", "Plan question");
	assert.equal(wrappedCtx.mode, "rpc");
	assert.equal(wrappedCtx.hasUI, true);
	assert.equal(await wrappedCtx.ui.select("Pick", ["x"]), "x");
	assert.deepEqual(capturedOpts, { blockedKind: "question" });
});

test("chooseReadyPlanAction passes OSC 7501 permission blocked metadata to ctx.ui.custom", async () => {
	let capturedOpts: unknown;
	const context = createPlanContext({
		mode: "tui",
		hasUI: true,
		custom: async (factory: unknown, opts?: unknown) => {
			capturedOpts = opts;
			const harness = createCustomSelectorHarness(factory);
			harness.handleInput("tui.select.cancel");
			return harness.resultPromise;
		},
	});

	assert.equal(await chooseReadyPlanAction(context.ctx), "stay");
	assert.deepEqual(capturedOpts, {
		blocked: { kind: "permission", message: "Plan ready for review" },
	});
});

test("plan_mode_enter passes blockedKind permission on ctx.ui.confirm", async () => {
	const mock = createPlanPi({ activeTools: ["read", "write", "plan_mode_enter"] });
	let capturedOpts: unknown;
	const context = createPlanContext({
		mode: "tui",
		hasUI: true,
		confirm: async (_title: string, _body: string, opts?: unknown) => {
			capturedOpts = opts;
			return false;
		},
	});
	planMode(mock.pi, {
		readSettings: async () => ({ kind: "loaded", settings: { thinkingLevel: "inherit", modelPlanEntry: true } }),
	});
	for (const handler of mock.handlers.get("session_start") ?? []) {
		await handler({ reason: "startup" }, context.ctx);
	}
	const enterTool = [...mock.tools.values()].find((tool) => tool.name === "plan_mode_enter");
	assert.ok(enterTool);
	const execute = enterTool.execute as unknown as (
		id: string,
		params: { reason: string },
		signal: AbortSignal | undefined,
		update: undefined,
		ctx: ExtensionContext,
	) => Promise<unknown>;
	await execute("call-1", { reason: "Multi-file refactor" }, undefined, undefined, context.ctx);
	assert.equal((capturedOpts as { blockedKind?: string } | undefined)?.blockedKind, "permission");
});

test("plan-action-menus propagate permission blocked metadata on TUI and RPC", async () => {
	const captured: unknown[] = [];
	const tuiContext = createPlanContext({
		mode: "tui",
		hasUI: true,
		custom: async (_factory: unknown, opts?: unknown) => {
			captured.push(opts);
			return undefined;
		},
	});
	const menuCallbacks = {
		statusText: "Planning",
		planThinkingLevel: undefined,
		hasReadyPlan: false,
		implementationOutcome: () => "",
		getExportDestination: () => ({ configuredPath: "plan.md", resolvedPath: "/tmp/plan.md" }),
		show() {},
		edit: async () => {},
		finalize() {},
		implementHere() {},
		implementFresh() {},
		exportPlan: async () => false,
		save() {},
		stay() {},
		exit() {},
		signal: new AbortController().signal,
		isCurrent: () => true,
	};
	await showPlanModeMenu(tuiContext.ctx, menuCallbacks);
	assert.deepEqual(captured[0], {
		blocked: { kind: "permission", message: "Plan action required" },
	});

	const rpcCaptured: unknown[] = [];
	const rpcContext = createPlanContext({
		mode: "rpc",
		hasUI: true,
		select: async (_title: string, _options: string[], opts?: unknown) => {
			rpcCaptured.push(opts);
			return undefined;
		},
	});
	await showReadyPlanMenu(rpcContext.ctx, menuCallbacks);
	assert.equal((rpcCaptured[0] as { blockedKind?: string } | undefined)?.blockedKind, "permission");
});

test("askPlanModeQuestions propagates question blocked metadata", async () => {
	let capturedOpts: unknown;
	const context = createPlanContext({
		mode: "tui",
		hasUI: true,
		custom: async (_factory: unknown, opts?: unknown) => {
			capturedOpts = opts;
			return undefined;
		},
	});
	const result = await askPlanModeQuestions(
		[
			{
				id: "scope",
				header: "Scope",
				question: "Which scope?",
				options: [
					{ label: "Small", description: "Only one file" },
					{ label: "Full", description: "All files" },
				],
			},
		],
		context.ctx,
	);
	assert.equal(result, undefined);
	assert.deepEqual(capturedOpts, {
		blocked: { kind: "question", message: "Plan question" },
	});
});
