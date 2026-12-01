import { describe, expect, it } from "vitest";
import {
	acknowledge,
	decide,
	eventId,
	humanInput,
	materialEvent,
	reconcile,
	recordDecision,
	startAssignment,
	stop,
	suspend,
} from "../src/watchdog/state.ts";

describe("orchestrator watchdog state", () => {
	it("nudges an unchecked material epoch once then stalls", () => {
		let state = materialEvent(startAssignment("assignment"), "critic:1");
		expect(decide(state)).toBe("nudge");
		state = recordDecision(state, "nudge");
		state = materialEvent(state, "critic:1");
		expect(decide(state)).toBe("stall");
		state = recordDecision(state, "stall");
		expect(decide(state)).toBe("quiet");
		state = materialEvent(state, "critic:2");
		expect(decide(state)).toBe("quiet");
		state = acknowledge(state);
		expect(decide(state)).toBe("nudge");
	});

	it("stays quiet at arming and until a material change or an actionable self-report", () => {
		let state = startAssignment("assignment");
		expect(decide(state)).toBe("quiet");
		state = reconcile(state, { assignment: "assignment", epoch: 0, result: "actionable" });
		expect(decide(state)).toBe("nudge");
		state = recordDecision(state, "nudge");
		expect(decide(state)).toBe("stall");
		state = materialEvent(startAssignment("assignment"), "w:1");
		expect(decide(state)).toBe("nudge");
	});

	it("treats human input as a material event that keeps the assignment active and clears a stall", () => {
		let state = reconcile(startAssignment("assignment"), { assignment: "assignment", epoch: 0, result: "owner_wait" });
		state = humanInput(state, eventId.input(1));
		expect(state.status).toBe("active");
		expect(state.epoch).toBe(1);
		expect(decide(state)).toBe("nudge");
		expect(humanInput(state, eventId.input(1))).toBe(state);
		state = recordDecision(recordDecision(state, "nudge"), "stall");
		expect(decide(state)).toBe("quiet");
		state = humanInput(state, eventId.input(2));
		expect(state.stalled).toBe(false);
		expect(decide(state)).toBe("nudge");
	});

	it("builds distinct event identities", () => {
		expect(
			new Set([eventId.agent("a", 1), eventId.monitorMatch("a", 1, 2), eventId.monitorStop("a"), eventId.input(1)])
				.size,
		).toBe(4);
	});

	it("accepts only a receipt for the current assignment and event epoch", () => {
		let state = materialEvent(startAssignment("assignment"), "critic:1");
		state = reconcile(state, { assignment: "other", epoch: 1, result: "owner_wait" });
		state = reconcile(state, { assignment: "assignment", epoch: 0, result: "owner_wait" });
		expect(decide(state)).toBe("nudge");
		state = reconcile(state, { assignment: "assignment", epoch: 1, result: "owner_wait" });
		expect(decide(state)).toBe("quiet");
		state = materialEvent(state, "monitor:stop");
		expect(decide(state)).toBe("nudge");
		state = reconcile(state, { assignment: "assignment", epoch: 2, result: "external_wait" });
		expect(decide(state)).toBe("quiet");
		state = reconcile(state, { assignment: "assignment", epoch: 2, result: "actionable" });
		expect(decide(state)).toBe("nudge");
		state = reconcile(state, { assignment: "assignment", epoch: 2, result: "complete" });
		expect(decide(state)).toBe("quiet");
	});

	it("suspends on a provider stop and only explicit acknowledgement resumes", () => {
		let state = suspend(materialEvent(startAssignment("assignment"), "w:1"));
		expect(suspend(state)).toBe(state);
		expect(decide(state)).toBe("quiet");
		state = reconcile(state, { assignment: "assignment", epoch: 1, result: "actionable" });
		expect(decide(state)).toBe("quiet");
		state = acknowledge(state);
		expect(acknowledge(state)).toBe(state);
		expect(decide(state)).toBe("nudge");
		const stopped = stop(state);
		expect(materialEvent(stopped, "late")).toBe(stopped);
		expect(acknowledge(stopped)).toBe(stopped);
		expect(decide(stopped)).toBe("quiet");
	});

	it("rejects empty assignments and ignores empty events or quiet decisions", () => {
		expect(() => startAssignment("   ")).toThrow("assignment must not be empty");
		const state = startAssignment("assignment");
		expect(materialEvent(state, "")).toBe(state);
		expect(recordDecision(state, "quiet")).toBe(state);
	});
});
