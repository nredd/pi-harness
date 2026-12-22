import assert from "node:assert/strict";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { test } from "vitest";
import planMode from "../src/plan-mode.ts";
import { createPlanContext, createPlanPi } from "./fixtures/support.ts";

test("active implementation menus require UI at the public command boundary", async () => {
	for (const hasUI of [false, true]) {
		const mock = createPlanPi({ activeTools: ["read"] });
		let loads = 0;
		planMode(mock.pi, {
			readSettings: async () => ({ kind: "missing" as const }),
			loadInteractiveUi: async () => {
				loads += 1;
				return import("../src/interactive-ui.ts");
			},
		});
		const branch = [
			{
				type: "custom",
				customType: "plan-mode-state",
				data: {
					enabled: false,
					awaitingAction: false,
					activeImplementation: {
						id: "active",
						plan: "# Active plan",
						source: "plan_mode_complete",
						startedAt: 1,
						retention: "keep",
					},
				},
			},
		];
		const context = createPlanContext({
			mode: "rpc",
			hasUI,
			sessionManager: { getBranch: () => branch, getEntries: () => branch },
			select: async (_title: string, choices: string[]) => {
				assert.ok(choices.includes("Show active implementation plan"));
				return "Show active implementation plan";
			},
		});
		await mock.handlers.get("session_start")?.[0]?.({ reason: "resume" }, context.ctx);
		if (hasUI) {
			await mock.commands.get("plan")?.handler("", context.ctx);
			assert.equal(loads, 1);
			assert.match(context.notifications.at(-1)?.message ?? "", /# Active plan/u);
			assert.deepEqual(mock.sentMessages, []);
		} else {
			await assert.rejects(
				async () => mock.commands.get("plan")?.handler("", context.ctx),
				/interactive \/plan menu is unavailable/u,
			);
			assert.equal(loads, 0);
			assert.deepEqual(mock.sentMessages, []);
		}
	}
});

test("disabled tool admission bypasses policy resolution before and after a workflow", async () => {
	const mock = createPlanPi({ activeTools: ["read"] });
	planMode(mock.pi, { readSettings: async () => ({ kind: "missing" as const }) });
	const context = createPlanContext({ hasUI: true });
	const allTools = mock.pi.getAllTools;
	let policyReads = 0;
	const unavailableRegistry = () => {
		policyReads += 1;
		throw new Error("registry unavailable");
	};
	try {
		mock.pi.getAllTools = unavailableRegistry;
		const call = mock.handlers.get("tool_call")?.[0];
		assert.ok(call);
		assert.equal(await call({ toolName: "read", input: {} }, context.ctx), undefined);
		assert.equal(policyReads, 0);
		mock.pi.getAllTools = allTools;
		await mock.commands.get("plan")?.handler("start", context.ctx);
		assert.equal(await call({ toolName: "read", input: {} }, context.ctx), undefined);
		await mock.commands.get("plan")?.handler("off", context.ctx);
		mock.pi.getAllTools = unavailableRegistry;
		assert.equal(await call({ toolName: "read", input: {} }, context.ctx), undefined);
		assert.equal(policyReads, 0);
		assert.equal(context.statuses.get("plan-mode"), undefined);
	} finally {
		mock.pi.getAllTools = allTools;
	}
});

/** The real menus drop a stale action. This one runs it, so the implement guard answers alone. */
test("implementing from an open menu after a run clears its plan warns without sending a handoff", async () => {
	const mock = createPlanPi({ activeTools: ["read"] });
	const context = createPlanContext({ mode: "rpc", hasUI: true });
	planMode(mock.pi, {
		readSettings: async () => ({ kind: "missing" as const }),
		loadInteractiveUi: async () => ({
			...(await import("../src/interactive-ui.ts")),
			showReadyPlanMenu: async (_ctx, menu) => {
				await mock.handlers.get("before_agent_start")?.[0]?.({ prompt: "revise the proposal" }, context.ctx);
				assert.equal(menu.isCurrent(), false);
				await menu.implementHere();
			},
		}),
	});
	await mock.commands.get("plan")?.handler("start", context.ctx);
	const complete = [...mock.tools.values()].find((tool) => tool.name === "plan_mode_complete")?.execute;
	assert.equal(typeof complete, "function");
	await (complete as (...args: unknown[]) => Promise<unknown>)(
		"ready",
		{ plan: "# Initial plan" },
		undefined,
		undefined,
		context.ctx,
	);
	await mock.commands.get("plan")?.handler("", context.ctx);
	assert.equal(
		context.notifications.at(-1)?.message,
		"Plan mode disabled. No proposed plan is available to implement.",
	);
	assert.deepEqual(mock.sentUserMessages, []);
	const state = mock.entries.at(-1)?.data as { enabled: boolean; latestPlan?: string };
	assert.equal(state.enabled, true);
	assert.equal(state.latestPlan, undefined);
});

/** The chooser `/plan` reopens is current only while a plan is ready, like the one a proposal opens. */
test("a chooser reopened by /plan restores no reminder and runs no action once a run clears its plan", async () => {
	for (const choice of [undefined, "implement-here", "save", "exit"] as const) {
		const mock = createPlanPi({ activeTools: ["read"] });
		planMode(mock.pi, { readSettings: async () => ({ kind: "missing" as const }) });
		let opened = 0;
		const context = createPlanContext({
			mode: "tui",
			hasUI: true,
			custom: async () => {
				opened += 1;
				// The open chooser is the readiness cue, until an extension-sent user message starts a run.
				assert.equal(context.widgets.get("plan-mode-plan"), undefined);
				await mock.handlers.get("before_agent_start")?.[0]?.({ prompt: "revise the proposal" }, context.ctx);
				return choice;
			},
		});
		await mock.commands.get("plan")?.handler("start", context.ctx);
		const complete = [...mock.tools.values()].find((tool) => tool.name === "plan_mode_complete")?.execute;
		await (complete as (...args: unknown[]) => Promise<unknown>)(
			"ready",
			{ plan: "# Initial plan" },
			undefined,
			undefined,
			context.ctx,
		);
		assert.ok(context.widgets.get("plan-mode-plan"), "the ready plan shows its reminder");
		const notices = context.notifications.length;
		await mock.commands.get("plan")?.handler("", context.ctx);

		assert.equal(opened, 1, String(choice));
		assert.equal(context.widgets.get("plan-mode-plan"), undefined, String(choice));
		assert.deepEqual(context.notifications.slice(notices), [], String(choice));
		assert.deepEqual(mock.sentUserMessages, [], String(choice));
		const state = mock.entries.at(-1)?.data as { enabled: boolean; latestPlan?: string; savedPlan?: unknown };
		assert.equal(state.enabled, true, String(choice));
		assert.equal(state.latestPlan, undefined, String(choice));
		assert.equal(state.savedPlan, undefined, String(choice));
	}
});

type PlanStateEntry = {
	enabled: boolean;
	latestPlan?: string;
	savedPlan?: unknown;
	declinedPlans: number;
	planDeclined?: boolean;
};

/** A TUI host whose choosers stay open until the test answers them, as stock stacks its dialogs. */
async function createReadyPlanHost(editor?: () => Promise<string>) {
	const mock = createPlanPi({ activeTools: ["read"] });
	planMode(mock.pi, { readSettings: async () => ({ kind: "missing" as const }) });
	const choosers: ReturnType<typeof deferred<string | undefined>>[] = [];
	let opened = deferred();
	const context = createPlanContext({
		mode: "tui",
		hasUI: true,
		...(editor ? { editor } : {}),
		custom: () => {
			const chooser = deferred<string | undefined>();
			choosers.push(chooser);
			opened.resolve();
			return chooser.promise;
		},
	});
	const complete = [...mock.tools.values()].find((tool) => tool.name === "plan_mode_complete")?.execute as (
		...args: unknown[]
	) => Promise<unknown>;
	const propose = (plan: string) => complete("ready", { plan }, undefined, undefined, context.ctx);
	const nextChooser = () => {
		opened = deferred();
		return opened.promise;
	};
	/** Runs a handler that opens a chooser; resolves, once it is on screen, to when the handler returns. */
	const open = async (run: () => unknown) => {
		const onScreen = nextChooser();
		const closed = Promise.resolve(run());
		await onScreen;
		return { closed };
	};
	const reopen = () => open(() => mock.commands.get("plan")?.handler("", context.ctx));
	const settle = () => open(() => mock.handlers.get("agent_settled")?.[0]?.({}, context.ctx));
	const startRun = () => mock.handlers.get("before_agent_start")?.[0]?.({ prompt: "revise it" }, context.ctx);
	const state = () => mock.entries.at(-1)?.data as PlanStateEntry;
	await mock.commands.get("plan")?.handler("start", context.ctx);
	await propose("# Plan A");
	return { mock, context, choosers, nextChooser, propose, reopen, settle, startRun, state };
}

/**
 * A chooser stays mounted across a run, so the plan that run proposes must not inherit its rows,
 * even when it is the same text again.
 */
test("a chooser /plan left open lands nothing on the plan a later run proposes", async () => {
	for (const proposed of ["# Plan B", "# Plan A"]) {
		for (const choice of [undefined, "stay", "implement-here", "save", "exit"] as const) {
			const label = `${proposed} ${choice}`;
			const host = await createReadyPlanHost();
			const stale = await host.reopen();
			await host.startRun();
			await host.propose(proposed);
			const entries = host.mock.entries.length;
			const notices = host.context.notifications.length;

			host.choosers[0]?.resolve(choice);
			await stale.closed;

			assert.equal(host.mock.entries.length, entries, label);
			assert.deepEqual(host.context.notifications.slice(notices), [], label);
			assert.deepEqual(host.mock.sentUserMessages, [], label);
			const state = host.state();
			assert.equal(state.enabled, true, label);
			assert.equal(state.latestPlan, proposed, label);
			assert.equal(state.savedPlan, undefined, label);
			assert.equal(state.declinedPlans, 0, label);
			assert.equal(state.planDeclined, false, label);
			assert.ok(host.context.widgets.get("plan-mode-plan"), `${label}: the new plan keeps its reminder`);
		}
	}
});

/** An edit replaces the plan without retiring the chooser that opened the editor. */
test("a chooser /plan opened reopens on the plan edited from it and still acts on it", async () => {
	const host = await createReadyPlanHost(async () => "# Plan A, edited");
	const reopened = await host.reopen();
	const edited = host.nextChooser();
	host.choosers[0]?.resolve("edit");
	await edited;
	assert.equal(host.state().latestPlan, "# Plan A, edited");

	host.choosers[1]?.resolve("stay");
	await reopened.closed;
	assert.equal(host.state().declinedPlans, 1);
	assert.equal(host.choosers.length, 2);
});

/** Stock keeps the earlier chooser under the one the new plan opens: it must be inert, not a second live one. */
test("the chooser a new plan opens is the only live one over a chooser /plan left open", async () => {
	const host = await createReadyPlanHost();
	const stale = await host.reopen();
	await host.startRun();
	await host.propose("# Plan B");
	const live = await host.settle();
	assert.equal(host.context.widgets.get("plan-mode-plan"), undefined, "the open chooser is the readiness cue");

	host.choosers[0]?.resolve("stay");
	await stale.closed;
	assert.equal(host.context.widgets.get("plan-mode-plan"), undefined, "no reminder under the live chooser");
	assert.equal(host.state().declinedPlans, 0);

	host.choosers[1]?.resolve("stay");
	await live.closed;
	assert.ok(host.context.widgets.get("plan-mode-plan"), "dismissing the live chooser restores the reminder");
	assert.equal(host.state().declinedPlans, 1);
	assert.equal(host.state().latestPlan, "# Plan B");
	assert.equal(host.choosers.length, 2);
});

/** `/plan` presents the plan anew, so a chooser it is run over is retired and a settling run adds none. */
test("a second /plan retires the chooser it opens over and is not presented again when the run settles", async () => {
	const host = await createReadyPlanHost();
	const first = await host.reopen();
	const second = await host.reopen();
	await host.mock.handlers.get("agent_settled")?.[0]?.({}, host.context.ctx);
	assert.equal(host.choosers.length, 2);

	host.choosers[0]?.resolve("exit");
	await first.closed;
	assert.equal(host.state().enabled, true);
	assert.equal(host.state().latestPlan, "# Plan A");
	assert.equal(host.context.widgets.get("plan-mode-plan"), undefined);

	host.choosers[1]?.resolve("stay");
	await second.closed;
	assert.equal(host.state().declinedPlans, 1);
	assert.ok(host.context.widgets.get("plan-mode-plan"));
	await host.mock.handlers.get("agent_settled")?.[0]?.({}, host.context.ctx);
	assert.equal(host.choosers.length, 2);
});

/** The planning menu offers no plan actions, so a plan proposed under it is not declined or discarded by it. */
test("the planning menu /plan opened runs no action on a plan proposed while it is open", async () => {
	for (const label of ["Request final plan", "Stay in Plan mode", "Exit Plan mode"]) {
		const mock = createPlanPi({ activeTools: ["read"] });
		planMode(mock.pi, { readSettings: async () => ({ kind: "missing" as const }) });
		const context = createPlanContext({
			mode: "rpc",
			hasUI: true,
			select: async (_title: string, choices: string[]) => {
				assert.ok(choices.includes(label), label);
				const complete = [...mock.tools.values()].find((tool) => tool.name === "plan_mode_complete")?.execute;
				await (complete as (...args: unknown[]) => Promise<unknown>)(
					"ready",
					{ plan: "# Plan A" },
					undefined,
					undefined,
					context.ctx,
				);
				return label;
			},
		});
		await mock.commands.get("plan")?.handler("start", context.ctx);
		const notices = context.notifications.length;
		await mock.commands.get("plan")?.handler("", context.ctx);

		assert.deepEqual(context.notifications.slice(notices), [], label);
		assert.deepEqual(mock.sentUserMessages, [], label);
		const state = mock.entries.at(-1)?.data as PlanStateEntry;
		assert.equal(state.enabled, true, label);
		assert.equal(state.latestPlan, "# Plan A", label);
		assert.equal(state.declinedPlans, 0, label);
	}
});

/** A blocked runtime application has no pending-admission marker, but still owns queued inputs. */
test("failed runtime persistence keeps queued prompts protected after the application settles", async () => {
	let releaseModel!: () => void;
	let modelStarted!: () => void;
	const started = new Promise<void>((resolve) => {
		modelStarted = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		releaseModel = resolve;
	});
	const branch = [
		{
			type: "custom",
			customType: "plan-mode-state",
			data: {
				enabled: false,
				awaitingAction: false,
				pendingImplementationRuntime: { version: 1, model: { provider: "fixture", modelId: "target" } },
			},
		},
	];
	const mock = createPlanPi();
	const setModel = mock.pi.setModel;
	mock.pi.setModel = async (model) => {
		modelStarted();
		await gate;
		return setModel(model);
	};
	planMode(mock.pi, { readSettings: async () => ({ kind: "missing" as const }) });
	const context = createPlanContext({
		hasUI: true,
		sessionManager: { getBranch: () => branch, getEntries: () => branch, getEntry: () => undefined },
		modelRegistry: {
			find: () => ({ provider: "fixture", id: "target" }),
			getApiKeyAndHeaders: async () => ({ ok: true as const }),
		},
	});
	await mock.handlers.get("session_start")?.[0]?.({ reason: "new" }, context.ctx);
	const appendEntry = mock.pi.appendEntry;
	mock.pi.appendEntry = () => {
		throw new Error("disk full");
	};
	const input = mock.handlers.get("input")?.[0];
	assert.ok(input);
	const leading = Promise.resolve(input({ text: "implement", source: "rpc" }, context.ctx));
	await started;
	const follower = Promise.resolve(input({ text: "preserve this queued prompt", source: "rpc" }, context.ctx));
	releaseModel();
	assert.deepEqual(await Promise.all([leading, follower]), [{ action: "handled" }, { action: "handled" }]);
	const beforeTree = mock.handlers.get("session_before_tree")?.[0];
	assert.ok(beforeTree);
	assert.deepEqual(await beforeTree({ preparation: { targetId: "other" } }, context.ctx), { cancel: true });
	assert.match(context.notifications.at(-1)?.message ?? "", /admit the pending prompts before changing branches/u);
	mock.pi.appendEntry = appendEntry;
	await mock.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, context.ctx);
	const recovered = mock.sentMessages.filter(
		({ message }) => (message as { customType?: string }).customType === "plan-mode-recovered-input",
	);
	assert.equal(recovered.length, 1);
	assert.equal((recovered[0]?.message as { content?: string } | undefined)?.content, "preserve this queued prompt");
	assert.deepEqual(mock.sentUserMessages, []);
});

/** Public-event host fixture with a deterministic model-application barrier. */
function createDestination() {
	const started = deferred<void>();
	const release = deferred<void>();
	const mock = createPlanPi();
	const setModel = mock.pi.setModel;
	mock.pi.setModel = async (model) => {
		started.resolve();
		await release.promise;
		return setModel(model);
	};
	planMode(mock.pi, { readSettings: async () => ({ kind: "missing" as const }) });
	const branch = [
		{
			type: "custom",
			customType: "plan-mode-state",
			data: {
				enabled: false,
				awaitingAction: false,
				pendingImplementationRuntime: { version: 1, model: { provider: "fixture", modelId: "target" } },
			},
		},
	];
	const context = createPlanContext({
		sessionManager: { getBranch: () => branch, getEntries: () => branch },
		modelRegistry: {
			find: () => ({ provider: "fixture", id: "target" }),
			getApiKeyAndHeaders: async () => ({ ok: true as const }),
		},
	});
	const input = mock.handlers.get("input")?.[0];
	const start = mock.handlers.get("session_start")?.[0];
	const shutdown = mock.handlers.get("session_shutdown")?.[0];
	const agentStart = mock.handlers.get("agent_start")?.[0];
	assert.ok(input && start && shutdown && agentStart);
	return { mock, context, started, release, input, start, shutdown, agentStart };
}

/** Mirror core teardownCurrent -> dispose -> createRuntime, with input suspended in setModel. */
test("replacement recovers outgoing input once before the fresh runner admits its own queue", async () => {
	const outgoing = createDestination();
	const image = { type: "image" as const, data: "outgoing-image", mimeType: "image/png" };
	await outgoing.start({ reason: "new" }, outgoing.context.ctx);
	const leading = outgoing.input({ text: "implement outgoing", source: "rpc" }, outgoing.context.ctx);
	await outgoing.started.promise;
	const follower = outgoing.input({ text: "outgoing follower", images: [image], source: "rpc" }, outgoing.context.ctx);
	const shutdown = outgoing.shutdown({ reason: "new" }, outgoing.context.ctx);
	assert.deepEqual(outgoing.mock.sentMessages, [
		{
			message: {
				customType: "plan-mode-recovered-input",
				content: [{ type: "text", text: "outgoing follower" }, image],
				display: true,
				details: { source: "rpc" },
			},
			options: { triggerTurn: false },
		},
	]);
	// Shutdown is still awaiting setModel. Input dispatched now must be recovered, not queued then lost.
	const late = outgoing.input(
		{ text: "late shutdown input", images: [image], source: "extension" },
		outgoing.context.ctx,
	);
	outgoing.release.resolve();
	assert.deepEqual(await late, { action: "handled" });
	assert.deepEqual(outgoing.mock.sentMessages[1], {
		message: {
			customType: "plan-mode-recovered-input",
			content: [{ type: "text", text: "late shutdown input" }, image],
			display: true,
			details: { source: "extension" },
		},
		options: { triggerTurn: false },
	});
	assert.deepEqual(await Promise.all([leading, follower]), [{ action: "handled" }, { action: "handled" }]);
	await shutdown;
	assert.deepEqual(outgoing.mock.sentUserMessages, []);

	// Core creates a fresh extension instance only after outgoing shutdown settles.
	const incoming = createDestination();
	await incoming.start({ reason: "new" }, incoming.context.ctx);
	const incomingLeading = incoming.input({ text: "implement incoming", source: "rpc" }, incoming.context.ctx);
	await incoming.started.promise;
	const incomingFollower = incoming.input({ text: "incoming follower", source: "rpc" }, incoming.context.ctx);
	incoming.release.resolve();
	assert.deepEqual(await Promise.all([incomingLeading, incomingFollower]), [undefined, { action: "handled" }]);
	await incoming.agentStart({}, incoming.context.ctx);
	await incoming.agentStart({}, incoming.context.ctx);
	await incoming.shutdown({ reason: "quit" }, incoming.context.ctx);
	assert.deepEqual(incoming.mock.sentUserMessages, [
		{ content: "incoming follower", options: { deliverAs: "followUp", expandPromptTemplates: true } },
	]);
	assert.deepEqual(incoming.mock.sentMessages, []);
	assert.equal(outgoing.mock.sentMessages.length, 2);
});

/** Fault injection: replacement can occur while an SDK host awaits old shutdown. */
test("shutdown rechecks its manager after awaited model application", async () => {
	const host = createDestination();
	const incoming = createPlanContext();
	await host.start({ reason: "new" }, host.context.ctx);
	const leading = host.input({ text: "implement", source: "rpc" }, host.context.ctx);
	await host.started.promise;
	const shutdown = host.shutdown({ reason: "resume" }, host.context.ctx);
	try {
		await host.start({ reason: "resume" }, incoming.ctx);
	} finally {
		host.release.resolve();
		await Promise.all([leading, shutdown]);
	}
	assert.deepEqual(host.mock.sentUserMessages, []);
	assert.deepEqual(host.mock.sentMessages, []);
	assert.equal(incoming.notifications.length, 0);
});

/** Fault injection: an SDK host retains one extension and sends another manager's shutdown. */
test("shared-instance host shutdown cannot drain or discard another manager's queued input", async () => {
	const host = createDestination();
	const other = createPlanContext();
	const image = { type: "image" as const, data: "retained-image", mimeType: "image/png" };
	await host.start({ reason: "new" }, host.context.ctx);
	const leading = host.input({ text: "implement", source: "rpc" }, host.context.ctx);
	await host.started.promise;
	const follower = host.input({ text: "retain for owner", images: [image], source: "rpc" }, host.context.ctx);
	try {
		await host.shutdown({ reason: "resume" }, other.ctx);
		assert.deepEqual(host.mock.sentMessages, []);
	} finally {
		host.release.resolve();
		await Promise.all([leading, follower]);
	}
	await host.agentStart({}, host.context.ctx);
	await host.agentStart({}, host.context.ctx);
	await host.shutdown({ reason: "quit" }, host.context.ctx);
	assert.deepEqual(host.mock.sentUserMessages, [
		{
			content: [{ type: "text", text: "retain for owner" }, image],
			options: { deliverAs: "followUp", expandPromptTemplates: true },
		},
	]);
	assert.deepEqual(host.mock.sentMessages, []);
});
