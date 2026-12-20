import { createRecordingContext, createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it, vi } from "vitest";
import { SubagentTracker } from "../src/subagent-tracker.ts";

describe("SubagentTracker", () => {
	it("counts an agent from created/started until completed", () => {
		const { pi, bus } = createRecordingPi();
		const tracker = new SubagentTracker();
		tracker.attach(pi);
		bus.emit("subagents:started", { id: "a" });
		expect(tracker.runningCount()).toBe(1);
		bus.emit("subagents:completed", { id: "a" });
		expect(tracker.busy()).toBe(0);
	});
	it("holds a finished background agent as unannounced until its notice", () => {
		const { pi, bus } = createRecordingPi();
		const tracker = new SubagentTracker();
		tracker.attach(pi);
		bus.emit("subagents:created", { id: "a", isBackground: true });
		bus.emit("subagents:started", { id: "a" });
		bus.emit("subagents:completed", { id: "a" });
		expect(tracker.runningCount()).toBe(0);
		expect(tracker.busy()).toBe(1);
		tracker.announced();
		expect(tracker.busy()).toBe(0);
	});
	it("does not wait for a queued background agent stopped before it starts", () => {
		const { pi, bus } = createRecordingPi();
		const tracker = new SubagentTracker();
		tracker.attach(pi);
		bus.emit("subagents:created", { id: "queued", isBackground: true });
		expect(tracker.busy()).toBe(1);
		bus.emit("subagents:failed", { id: "queued", status: "stopped" });
		expect(tracker.busy()).toBe(0);
	});
	it("still waits for a started background agent stopped after handoff", () => {
		const { pi, bus } = createRecordingPi();
		const tracker = new SubagentTracker();
		tracker.attach(pi);
		bus.emit("subagents:started", { id: "a" });
		bus.emit("subagents:created", { id: "a", isBackground: true });
		bus.emit("subagents:failed", { id: "a", status: "stopped" });
		expect(tracker.busy()).toBe(1);
		tracker.announced();
		expect(tracker.busy()).toBe(0);
	});
	it("clears started state before the same id is queued and stopped again", () => {
		const { pi, bus } = createRecordingPi();
		const tracker = new SubagentTracker();
		tracker.attach(pi);
		bus.emit("subagents:created", { id: "a", isBackground: true });
		bus.emit("subagents:started", { id: "a" });
		bus.emit("subagents:completed", { id: "a" });
		tracker.announced();
		bus.emit("subagents:created", { id: "a", isBackground: true });
		bus.emit("subagents:failed", { id: "a", status: "stopped" });
		expect(tracker.busy()).toBe(0);
	});
	it("retains a background failure without a stopped status for notice delivery", () => {
		const { pi, bus } = createRecordingPi();
		const tracker = new SubagentTracker();
		tracker.attach(pi);
		bus.emit("subagents:created", { id: "a", isBackground: true });
		bus.emit("subagents:failed", { id: "a", status: "error" });
		expect(tracker.busy()).toBe(1);
	});
	it("never waits for a foreground agent's notice (it has none)", () => {
		const { pi, bus } = createRecordingPi();
		const tracker = new SubagentTracker();
		tracker.attach(pi);
		bus.emit("subagents:created", { id: "fg", isBackground: false });
		bus.emit("subagents:started", { id: "fg" });
		bus.emit("subagents:failed", { id: "fg" });
		expect(tracker.busy()).toBe(0);
	});
	it("fires onIdle only when the last agent finishes", () => {
		const { pi, bus } = createRecordingPi();
		const idle = vi.fn();
		const tracker = new SubagentTracker(idle);
		tracker.attach(pi);
		bus.emit("subagents:started", { id: "a" });
		bus.emit("subagents:started", { id: "b" });
		bus.emit("subagents:completed", { id: "a" });
		expect(idle).not.toHaveBeenCalled();
		bus.emit("subagents:failed", { id: "b" });
		expect(idle).toHaveBeenCalledOnce();
	});
	it("ignores payloads without an id and unsubscribes on dispose", () => {
		const { pi, bus } = createRecordingPi();
		const tracker = new SubagentTracker();
		tracker.attach(pi);
		bus.emit("subagents:started", {});
		bus.emit("subagents:started", null);
		bus.emit("subagents:created", { isBackground: true });
		bus.emit("subagents:completed", { id: 7 });
		expect(tracker.busy()).toBe(0);
		bus.emit("subagents:started", { id: "a" });
		tracker.dispose();
		expect(tracker.busy()).toBe(0);
		expect(bus.listenerCount()).toBe(0);
	});
	it.each([
		["a delivered completion notice", "message_end", { message: { customType: "subagent-notification" } }, 0],
		["another custom message", "message_end", { message: { customType: "session-kit:monitor" } }, 1],
		["a plain message", "message_end", { message: { role: "assistant" } }, 1],
		["a result read", "tool_execution_end", { toolName: "get_subagent_result" }, 0],
		["another tool", "tool_execution_end", { toolName: "Agent" }, 1],
	])("gives the goal and watchdog trackers one answer for %s", async (_name, event, payload, waiting) => {
		const recording = createRecordingPi();
		// As the features build them: `/goal` passes an idle callback, the watchdog none.
		const trackers = [new SubagentTracker(vi.fn()), new SubagentTracker()];
		for (const tracker of trackers) tracker.attach(recording.pi);
		recording.bus.emit("subagents:created", { id: "a", isBackground: true });
		recording.bus.emit("subagents:started", { id: "a" });
		recording.bus.emit("subagents:completed", { id: "a" });
		expect(trackers.map((tracker) => tracker.awaitingNotice())).toEqual([1, 1]);
		await recording.dispatch(event, payload, createRecordingContext().ctx);
		expect(trackers.map((tracker) => tracker.awaitingNotice())).toEqual([waiting, waiting]);
		for (const tracker of trackers) tracker.dispose();
		expect(recording.handlers.size).toBe(0);
	});
});
