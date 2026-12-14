/** Quota settlement/retry competes with goal continuation in the actual router/kit stack. */
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { GoalStack, goalStates, nudges, tool } from "./goal-support.ts";

const QUOTA = "insufficient_quota: You exceeded your current quota";
const RETRY = "429 Too Many Requests: rate_limit_error";
const CHAIN = [
	{ provider: "spike-a", id: "sonnet-a" },
	{ provider: "spike-b", id: "terra-b" },
];

describe("router quota and goal settlement", () => {
	let stack: GoalStack;

	/** What cut R1 (#1720) promises for a terminal error: the error stands and the router did nothing at settle. */
	function expectTerminalInert(h: Awaited<ReturnType<typeof start>>["h"]) {
		const assistants = h
			.eventsOfType("message_end")
			.flatMap((e) => (e.message.role === "assistant" ? [e.message] : []));
		expect(assistants.at(-1)).toMatchObject({ stopReason: "error", errorMessage: QUOTA });
		expect(stack.usage.reads).toEqual([]);
		expect(stack.tracker.isDenied("spike-a")).toBe(false);
		expect(h.session.sessionManager.getBranch().filter((entry) => entry.type === "context_edit")).toEqual([]);
		expect(stack.notifications.filter((text) => text.startsWith("subscription-router:"))).toEqual([]);
	}
	afterEach(async () => {
		await stack?.cleanup();
	});

	/** Register physical scripted providers in the real runtime, preserving router dispatch. */
	async function start(exhausted = false) {
		stack = await GoalStack.create();
		const providers = stack.registerPhysical(CHAIN);
		stack.usage.onRefresh = (provider) => {
			if (provider === "spike-a") stack.usage.set(provider, 100);
		};
		const kit = stack.kit();
		const router = stack.router(exhausted ? CHAIN.slice(0, 1) : CHAIN, {
			exhaustion: { policy: exhausted ? "fail" : "wait" },
		});
		const h = await stack.start(
			[
				(pi) => {
					pi.registerTool({
						name: "probe",
						label: "Probe",
						description: "Exercise a tool turn before quota failure",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "tool-ran" }], details: undefined }),
					});
				},
				router,
				kit,
			],
			{
				useModelRuntimeStream: true,
				settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 }, compaction: { enabled: false } },
			},
		);
		const model = h.session.modelRuntime.getModel("router", "spike");
		if (!model) throw new Error("Missing real router/spike model");
		await h.session.setModel(model);
		const a = providers[0];
		const b = providers[1];
		if (!a || !b) throw new Error("Missing physical providers");
		return { h, a, b };
	}

	it("exhausted chain pauses goal without spin", async () => {
		const { h, a, b } = await start(true);
		a.setResponses([
			tool("probe", {}),
			...Array.from({ length: 8 }, () =>
				fauxAssistantMessage("", { stopReason: "error", errorMessage: QUOTA, timestamp: stack.clock.now() }),
			),
		]);
		await h.session.prompt("/goal finish quota work --turns 10");
		await h.session.prompt("go");
		const messages = h.eventsOfType("message_end").flatMap((e) => (e.message.role === "assistant" ? [e.message] : []));
		expect(messages.map((m) => m.provider)).toEqual(["spike-a", "spike-a"]);
		expect(messages.at(-1)?.errorMessage).toBe(QUOTA);
		expect(a.state.callCount).toBe(2);
		expect(b.state.callCount).toBe(0);
		// A terminal error is not confirmed at settle (cut R1, #1720): nothing is read, so the cache never turns exhausted.
		expectTerminalInert(h);
		expect(stack.usage.peek("spike-a")?.windows[0]?.usedPercent).not.toBe(100);
		expect(h.eventsOfType("agent_settled")).toHaveLength(1);
		expect(nudges(h)).toEqual([]);
		expect(goalStates(h).at(-1)).toMatchObject({ status: "paused", reason: "provider error", turns: 2 });
	});

	it("retry stays on the failed model before the goal pauses", async () => {
		const errorMessage = RETRY;
		const { h, a, b } = await start();
		a.setResponses([
			tool("probe", {}),
			...Array.from({ length: 8 }, () =>
				fauxAssistantMessage("", { stopReason: "error", errorMessage, timestamp: stack.clock.now() }),
			),
		]);
		const users: number[] = [];
		b.setResponses(
			Array.from({ length: 4 }, () => (ctx) => {
				users.push(ctx.messages.filter((m) => m.role === "user").length);
				return fauxAssistantMessage("RECOVERED on spike-b/terra-b");
			}),
		);
		await h.session.prompt("/goal finish quota work --turns 4");
		await h.session.prompt("go");
		const messages = h.eventsOfType("message_end").flatMap((e) => (e.message.role === "assistant" ? [e.message] : []));
		expect(messages.map((m) => m.provider)).toEqual(["spike-a", "spike-a", "spike-a"]);
		expect(messages[1]?.errorMessage).toBe(errorMessage);
		expect(stack.usage.reads).toEqual([]);
		expect(h.eventsOfType("auto_retry_start")).toHaveLength(1);
		expect(users).toEqual([]);
		expect(nudges(h)).toHaveLength(0);
		expect(goalStates(h).at(-1)).toMatchObject({ status: "paused", reason: "provider error" });
		expect(a.state.callCount).toBe(3);
		expect(b.state.callCount).toBe(0);
	});

	it("a terminal error stays on its model and pauses the goal: the router recovers nothing at settle (cut R1)", async () => {
		const { h, a, b } = await start();
		a.setResponses([
			tool("probe", {}),
			...Array.from({ length: 8 }, () =>
				fauxAssistantMessage("", { stopReason: "error", errorMessage: QUOTA, timestamp: stack.clock.now() }),
			),
		]);
		b.setResponses([fauxAssistantMessage("MUST NOT RUN")]);
		await h.session.prompt("/goal finish quota work --turns 4");
		await h.session.prompt("go");
		const messages = h.eventsOfType("message_end").flatMap((e) => (e.message.role === "assistant" ? [e.message] : []));
		expect(messages.map((m) => m.provider)).toEqual(["spike-a", "spike-a"]);
		expect(messages.at(-1)?.errorMessage).toBe(QUOTA);
		expect(a.state.callCount).toBe(2);
		expect(b.state.callCount).toBe(0);
		expectTerminalInert(h);
		expect(h.eventsOfType("auto_retry_start")).toHaveLength(0);
		expect(nudges(h)).toEqual([]);
		expect(goalStates(h).at(-1)).toMatchObject({ status: "paused", reason: "provider error" });
	});
});
