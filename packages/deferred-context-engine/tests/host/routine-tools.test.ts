/**
 * Routine operational tools stay in the real parent loadout without a discovery round trip, while
 * rarely used monitor and quota tools stay deferred until `search_tools` promotes them.
 */
import { join } from "node:path";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { toolCall } from "@nredd/pi-test-lib/faux";
import type { Harness } from "@nredd/pi-test-lib/harness";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { Type } from "typebox";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDevTools } from "../../../dev-tools/src/index.ts";
import { runTools } from "../../../dev-tools/tests/fixtures/session.ts";
import { jsonFile } from "../../../preset/tests/host/agents-support.ts";
import { defaultConfig } from "../../../session-kit/src/config.ts";
import { createSessionKit } from "../../../session-kit/src/index.ts";
import { configFor, nativeToolChanges } from "../../../session-kit/tests/fixtures/session.ts";
import { complete, GoalStack, goalStates, outcomes, tool } from "../../../session-kit/tests/host/goal-support.ts";
import { isolateStackHome, loadExtension, startStack } from "../../../subagents/tests/host/support.ts";
import { createSubscriptionRouter } from "../../../subscription-router/src/index.ts";

const ROUTINE_TOOLS = [
	"git_status",
	"git_worktree_list",
	"git_diff",
	"git_log",
	"git_show",
	"git_commit",
	"ssh_exec",
	"resource_snapshot",
] as const;

/** Owner policy (#291): used in under 1% of parent sessions, so promoted on demand. */
const DEFERRED_TOOLS = ["monitor_start", "monitor_read", "monitor_stop", "subscription_usage"] as const;

let home: ReturnType<typeof isolateStackHome>;
let h: Harness;

beforeAll(async () => {
	home = isolateStackHome();
	jsonFile(join(home.root, "agent/deferred-tools.json"), {
		promotionLifetime: "session",
		alwaysActive: ["search_tools", ...ROUTINE_TOOLS],
		// `goal_update` is pinned here but must stay state-dependent: see the goal lifetime test below.
		neverDefer: ["search_tools", "goal_update", ...ROUTINE_TOOLS],
	});
	h = await startStack({
		cwd: home.root,
		factories: [
			createDevTools(),
			createSessionKit({ config: configFor("goal", "monitor"), agentDir: join(home.root, "agent") }),
			createSubscriptionRouter(),
			await loadExtension("deferred-context-engine"),
		],
	});
});

afterAll(async () => {
	try {
		if (h) await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	} finally {
		h?.cleanup();
		home?.cleanup();
	}
});

type ProviderContext = { messages: Parameters<typeof getCurrentTools>[0] };

/** Tool names in the schema the actual provider boundary received. */
function toolNames(ctx: ProviderContext): string[] {
	return getCurrentTools(ctx.messages).map((t) => t.name);
}

/** Observe the schemas sent to the actual provider boundary without calling discovery. */
async function observeTools(harness: Harness, prompt: string): Promise<string[]> {
	let names: string[] = [];
	harness.setResponses([
		(ctx) => {
			names = toolNames(ctx);
			return fauxAssistantMessage("OBSERVED");
		},
	]);
	await harness.session.prompt(prompt);
	return names;
}

const parentTools = () => observeTools(h, "inspect routine tools");

it("keeps routine tools available in a fresh parent session and after a real parent turn", async () => {
	// This first provider request deliberately occurs before any `search_tools` call.
	const fresh = await parentTools();
	expect(fresh).toEqual(expect.arrayContaining([...ROUTINE_TOOLS]));
	for (const name of DEFERRED_TOOLS) expect(fresh).not.toContain(name);
	const afterTurn = await parentTools();
	expect(afterTurn).toEqual(expect.arrayContaining([...ROUTINE_TOOLS]));
	for (const name of DEFERRED_TOOLS) expect(afterTurn).not.toContain(name);
});

it.each([
	["monitor tools", "monitor start background process", ["monitor_start", "monitor_read", "monitor_stop"]],
	["subscription_usage", "subscription quota usage windows", ["subscription_usage"]],
])("promotes deferred %s through search_tools", async (_label, query, names) => {
	const [searched] = await runTools(h, [{ name: "search_tools", args: { query, kind: "tool" } }]);
	expect(searched?.isError, searched?.text).toBe(false);
	for (const name of names) expect(searched?.text).toContain(name);
	expect(await parentTools()).toEqual(expect.arrayContaining([...names, ...ROUTINE_TOOLS]));
});

it("keeps routine tools active in the provider request triggered by a real child notification", async () => {
	const stack = await GoalStack.create();
	try {
		jsonFile(join(stack.home.root, "agent/deferred-tools.json"), {
			alwaysActive: ["search_tools", "Agent", "hold", ...ROUTINE_TOOLS],
			neverDefer: ["search_tools", "Agent", "hold", ...ROUTINE_TOOLS],
		});
		jsonFile(join(stack.home.root, "agent/settings.json"), { enabledModels: ["kid/child"], packages: [] });
		jsonFile(join(stack.home.root, "agent/subagents.json"), { rememberAgents: true });
		const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
		if (!child) throw new Error("Missing child provider");
		let releaseChild: (() => void) | undefined;
		const childReleased = new Promise<void>((resolve) => {
			releaseChild = resolve;
		});
		let resolveChild: (() => void) | undefined;
		const childCompleted = new Promise<void>((resolve) => {
			resolveChild = resolve;
		});
		let resolveHold: (() => void) | undefined;
		const holdEntered = new Promise<void>((resolve) => {
			resolveHold = resolve;
		});
		const notification = await stack.start(
			[
				await stack.subagents(),
				createDevTools(),
				createSessionKit({
					config: configFor("goal", "monitor"),
					agentDir: join(stack.home.root, "agent"),
					clock: stack.clock,
				}),
				stack.router([{ provider: "kid", id: "child" }]),
				await loadExtension("deferred-context-engine"),
				(pi) => {
					pi.registerTool({
						name: "hold",
						label: "Hold",
						description: "Hold the real parent tool boundary until the child completes.",
						parameters: Type.Object({}),
						execute: async () => {
							resolveHold?.();
							await childCompleted;
							return { content: [{ type: "text", text: "child completed" }], details: undefined };
						},
					});
				},
			],
			{ useModelRuntimeStream: true },
		);
		child.setResponses([
			async () => {
				await childReleased;
				resolveChild?.();
				return fauxAssistantMessage("CHILD COMPLETE");
			},
		]);
		let tools: string[] | undefined;
		notification.setResponses([
			toolCall("Agent", {
				subagent_type: "general-purpose",
				description: "notify parent",
				prompt: "finish",
				run_in_background: true,
				model: "kid/child",
			}),
			toolCall("hold", {}),
			fauxAssistantMessage("PARENT DONE"),
			(ctx) => {
				expect(ctx.messages.some((message) => JSON.stringify(message).includes("<task-notification>"))).toBe(true);
				tools = toolNames(ctx);
				return fauxAssistantMessage("OBSERVED AFTER NOTICE");
			},
		]);
		const run = notification.session.prompt("start background child");
		await holdEntered;
		releaseChild?.();
		await run;
		expect(notification.sessionManager.getBranch()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ customType: "subagents:record" }),
				expect.objectContaining({ customType: "subagent-notification" }),
			]),
		);
		expect(tools).toEqual(expect.arrayContaining([...ROUTINE_TOOLS]));
	} finally {
		await stack.cleanup();
	}
});

it.each([
	["unmodified defaultConfig()", () => ({ config: defaultConfig() })],
	["absent config file", () => ({})],
])("registers every routine tool by default with %s", async (_label, options) => {
	const defaults = isolateStackHome();
	let started: Harness | undefined;
	try {
		// Deliberately no deferred-tools pins: this proves registration, not DCE visibility.
		started = await startStack({
			cwd: defaults.root,
			factories: [
				createDevTools(),
				createSessionKit({ ...options(), agentDir: join(defaults.root, "agent") }),
				createSubscriptionRouter(),
			],
		});
		const registered = started.session.getAllTools().map((t) => t.name);
		expect(registered).toEqual(expect.arrayContaining([...ROUTINE_TOOLS, ...DEFERRED_TOOLS]));
	} finally {
		if (started) await started.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		started?.cleanup();
		await defaults.cleanup();
	}
});

it("does not override an explicit SessionKit monitor disable", async () => {
	const disabledHome = isolateStackHome();
	let disabled: Harness | undefined;
	try {
		jsonFile(join(disabledHome.root, "agent/deferred-tools.json"), {
			alwaysActive: ["search_tools", "monitor_start", "monitor_read", "monitor_stop"],
			neverDefer: ["search_tools", "monitor_start", "monitor_read", "monitor_stop"],
		});
		disabled = await startStack({
			cwd: disabledHome.root,
			factories: [
				createSessionKit({ config: configFor("goal"), agentDir: join(disabledHome.root, "agent") }),
				await loadExtension("deferred-context-engine"),
			],
		});
		const tools = await observeTools(disabled, "inspect disabled monitor");
		for (const name of ["monitor_start", "monitor_read", "monitor_stop"]) expect(tools).not.toContain(name);
	} finally {
		if (disabled) await disabled.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		disabled?.cleanup();
		await disabledHome.cleanup();
	}
});

it("keeps goal_update state-dependent under real SDK and deferred-tool pinning", async () => {
	const stack = await GoalStack.create();
	try {
		jsonFile(join(stack.home.root, "agent/deferred-tools.json"), {
			alwaysActive: ["search_tools", ...ROUTINE_TOOLS],
			neverDefer: ["search_tools", "goal_update", ...ROUTINE_TOOLS],
		});
		const goalHarness = await stack.start([
			createDevTools(),
			createSessionKit({
				config: configFor("goal", "monitor"),
				agentDir: join(stack.home.root, "agent"),
				clock: stack.clock,
			}),
			createSubscriptionRouter(),
			await loadExtension("deferred-context-engine"),
		]);
		// The tool only comes and goes where a model takes that without resending the history.
		for (const model of goalHarness.models) nativeToolChanges(model);
		const offered: string[][] = [];
		const observe = (ctx: ProviderContext) => {
			offered.push(toolNames(ctx));
			return fauxAssistantMessage("OBSERVED");
		};
		const forced = [tool("goal_update", { status: "complete", evidence: "forged" }), fauxAssistantMessage("denied")];
		const denied = async (expected: number, snapshots: number) => {
			goalHarness.setResponses(forced);
			await goalHarness.session.prompt("force goal_update");
			const results = outcomes(goalHarness, "goal_update");
			expect(results).toHaveLength(expected);
			expect(results.at(-1)?.isError).toBe(true);
			expect(goalStates(goalHarness)).toHaveLength(snapshots);
		};

		// No goal: hidden from the provider schema, and a forced call is denied with no state written.
		goalHarness.setResponses([observe]);
		await goalHarness.session.prompt("inactive");
		expect(offered[0]).not.toContain("goal_update");
		await denied(1, 0);

		// Active goal: exposed despite no `alwaysActive` entry, and routine tools stay available.
		// Run the actual slash command while the provider request is in flight, before settlement can nudge.
		await goalHarness.session.prompt("/goal ship it");
		goalHarness.setResponses([
			async (ctx) => {
				offered.push(toolNames(ctx));
				expect(goalStates(goalHarness).at(-1)?.status).toBe("active");
				await goalHarness.session.prompt("/goal pause");
				return fauxAssistantMessage("OBSERVED");
			},
		]);
		await goalHarness.session.prompt("active");
		expect(offered[1]).toEqual(expect.arrayContaining(["goal_update", ...ROUTINE_TOOLS]));

		// Paused goal: the real command transitions the active goal; a forced call is denied without a write.
		const paused = goalStates(goalHarness);
		expect(paused.at(-1)).toMatchObject({ status: "paused", reason: "paused by user" });
		goalHarness.setResponses([observe]);
		await goalHarness.session.prompt("paused");
		expect(offered[2]).not.toContain("goal_update");
		expect(offered[2]).toEqual(expect.arrayContaining([...ROUTINE_TOOLS]));
		await denied(2, paused.length);
		expect(goalStates(goalHarness).at(-1)?.status).toBe("paused");

		// Resume then complete: capture the actual provider schema before the real successful call.
		await goalHarness.session.prompt("/goal resume");
		goalHarness.setResponses([
			(ctx) => {
				const resumed = toolNames(ctx);
				expect(resumed).toEqual(expect.arrayContaining(["goal_update", ...ROUTINE_TOOLS]));
				return complete();
			},
			fauxAssistantMessage("done"),
		]);
		await goalHarness.session.prompt("go");
		expect(outcomes(goalHarness, "goal_update").map((o) => o.isError)).toEqual([true, true, false]);
		expect(goalStates(goalHarness).at(-1)?.status).toBe("complete");
		goalHarness.setResponses([observe]);
		await goalHarness.session.prompt("after");
		expect(offered[3]).not.toContain("goal_update");
	} finally {
		await stack.cleanup();
	}
});
