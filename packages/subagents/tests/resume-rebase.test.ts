/** Rebase boundary: resumes share the spawn's bounded turn-cap observer and settle without a forced report turn. */
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getGraceTurns, resumeAgent, setGraceTurns } from "../src/agent-runner.ts";
import { attachChildMonitors, createChildMonitorTracker } from "../src/child-monitors.ts";

/** A controllable session boundary; the observer and report implementation are real. */
function controlledSession() {
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	let tools = ["read"];
	const fake = {
		messages: [] as AgentSession["messages"],
		agent: { beforeToolCall: undefined as AgentSession["agent"]["beforeToolCall"] },
		subscribe: vi.fn((listener: (event: AgentSessionEvent) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		}),
		prompt: vi.fn(async (_prompt: string) => {}),
		steer: vi.fn(async (_message: string) => {}),
		abort: vi.fn(async () => {}),
		waitForIdle: vi.fn(async () => {}),
		getActiveToolNames: () => tools,
		setActiveToolsByName: (names: string[]) => {
			tools = [...names];
		},
	};
	return {
		fake,
		session: fake as unknown as AgentSession,
		listeners,
		emit(event: unknown) {
			for (const listener of [...listeners]) listener(event as AgentSessionEvent);
		},
		message(text: string, stopReason = "stop") {
			fake.messages.push({ role: "assistant", content: [{ type: "text", text }], stopReason } as never);
		},
	};
}

describe("resumed turn-cap settlement after the ca93a52 rebase", () => {
	let previousGrace: number;
	beforeEach(() => {
		previousGrace = getGraceTurns();
		setGraceTurns(1);
	});
	afterEach(() => setGraceTurns(previousGrace));

	/** A teaser that keeps looping through its tool-use handoff past the cap and the grace turn. */
	function loopingTeaser(run: ReturnType<typeof controlledSession>) {
		run.fake.prompt.mockImplementation(async () => {
			run.message("teaser", "toolUse");
			run.emit({ type: "turn_end" });
			run.emit({ type: "turn_end" });
		});
	}

	it("settles incomplete without another prompt, leaving hooks and scope alone, and emits physical usage/activity", async () => {
		const run = controlledSession();
		const priorHook = vi.fn();
		run.fake.agent.beforeToolCall = priorHook;
		const onTurnEnd = vi.fn();
		const onModelCall = vi.fn();
		const onTextDelta = vi.fn();
		const onAssistantUsage = vi.fn();
		const usage = { input: 2, output: 3, cacheWrite: 0, cacheRead: 4, cost: { total: 0.01 } };
		run.fake.prompt.mockImplementation(async () => {
			run.emit({ type: "message_start", message: { role: "assistant" } });
			run.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "teaser" } });
			run.emit({ type: "message_end", message: { role: "assistant", provider: "physical", model: "model-b", usage } });
			run.message("teaser", "toolUse");
			run.emit({ type: "turn_end" });
			run.emit({ type: "turn_end" });
		});

		const result = await resumeAgent(run.session, "continue", {
			type: "general-purpose",
			maxTurns: 1,
			onTurnEnd,
			onModelCall,
			onTextDelta,
			onAssistantUsage,
		});

		expect(result).toMatchObject({
			text: "teaser",
			steered: true,
			aborted: true,
			failure: "The agent reached its turn limit without a complete report.",
		});
		expect(run.fake.prompt).toHaveBeenCalledTimes(1);
		expect(run.fake.abort).toHaveBeenCalledTimes(1);
		expect(onTurnEnd.mock.calls.map(([count]) => count)).toEqual([1, 2]);
		expect(onModelCall.mock.calls.map(([event]) => event.type)).toEqual(["start", "delta", "end"]);
		expect(onTextDelta).toHaveBeenCalledWith("teaser", "teaser");
		expect(onAssistantUsage).toHaveBeenCalledExactlyOnceWith(
			{ input: 2, output: 3, cacheWrite: 0, cacheRead: 4, cost: 0.01 },
			expect.objectContaining({ provider: "physical", model: "model-b" }),
		);
		expect(run.fake.agent.beforeToolCall).toBe(priorHook);
		expect(run.fake.getActiveToolNames()).toEqual(["read"]);
		expect(run.listeners.size).toBe(0);
	});

	it("hard-aborts a resumed run that is still looping at the last grace turn, once", async () => {
		const run = controlledSession();
		loopingTeaser(run);
		const result = await resumeAgent(run.session, "continue", { type: "general-purpose", maxTurns: 1 });
		expect(result.aborted).toBe(true);
		expect(run.fake.abort).toHaveBeenCalledTimes(1);
		expect(run.fake.prompt).toHaveBeenCalledTimes(1);
		expect(run.listeners.size).toBe(0);
	});

	it("never mistakes a previous invocation's answer for a successful report", async () => {
		const run = controlledSession();
		run.message("OLD ANSWER");
		run.fake.prompt.mockImplementation(async () => {
			run.emit({ type: "turn_end" });
			run.emit({ type: "turn_end" });
		});
		expect(await resumeAgent(run.session, "continue", { type: "general-purpose", maxTurns: 1 })).toMatchObject({
			text: "",
			steered: true,
			aborted: true,
		});
		expect(run.fake.prompt).toHaveBeenCalledTimes(1);
	});

	it("forwards a caller abort that lands during the capped prompt and removes its listener", async () => {
		const run = controlledSession();
		const controller = new AbortController();
		const remove = vi.spyOn(controller.signal, "removeEventListener");
		loopingTeaser(run);
		run.fake.prompt.mockImplementationOnce(async () => {
			run.message("teaser", "toolUse");
			run.emit({ type: "turn_end" });
			controller.abort();
		});
		expect(
			await resumeAgent(run.session, "continue", { type: "general-purpose", maxTurns: 1, signal: controller.signal }),
		).toMatchObject({ text: "teaser", aborted: true });
		expect(run.fake.abort).toHaveBeenCalledTimes(1);
		expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
		expect(run.listeners.size).toBe(0);
	});

	it("starts each continuation with a fresh counter and a fresh soft-limit latch", async () => {
		const run = controlledSession();
		run.fake.prompt.mockImplementation(async () => {
			run.message("finished report");
			run.emit({ type: "turn_end" });
		});
		const onTurnEnd = vi.fn();
		for (let i = 0; i < 2; i++) {
			expect(
				await resumeAgent(run.session, "continue", { type: "general-purpose", maxTurns: 1, onTurnEnd }),
			).toMatchObject({ aborted: false, steered: true });
		}
		expect(onTurnEnd.mock.calls.map(([count]) => count)).toEqual([1, 1]);
		expect(run.fake.steer).toHaveBeenCalledTimes(2);
		expect(run.fake.abort).not.toHaveBeenCalled();
		expect(run.listeners.size).toBe(0);
	});

	it("evaluates planPolicy on attached child monitors during resume and revokes liveRun on settle", async () => {
		const run = controlledSession();
		const tracker = createChildMonitorTracker();
		attachChildMonitors(run.session, tracker);
		let liveDecision: string | undefined;
		run.fake.prompt.mockImplementationOnce(async () => {
			liveDecision = tracker.admitToolCall("monitor_start", { argv: ["make", "check"] }, process.cwd());
		});

		await resumeAgent(run.session, "continue", {
			type: "general-purpose",
			planPolicy: () => undefined,
		});

		expect(liveDecision).toBe("Plan mode blocks 'monitor_start' in subagents.");
		expect(tracker.admitToolCall("monitor_start", { argv: ["make", "check"] }, process.cwd())).toContain("not active");
	});
});
