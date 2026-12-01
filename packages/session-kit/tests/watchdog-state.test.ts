import { describe, expect, it } from "vitest";
import {
	acknowledge,
	decide,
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
		state = acknowledge(state, "assignment");
		expect(decide(state)).toBe("nudge");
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

	it("suspends on human input and only the matching acknowledgement resumes", () => {
		let state = suspend(startAssignment("assignment"));
		expect(suspend(state)).toBe(state);
		expect(decide(state)).toBe("quiet");
		state = reconcile(state, { assignment: "assignment", epoch: 0, result: "actionable" });
		state = acknowledge(state, "other");
		expect(decide(state)).toBe("quiet");
		state = acknowledge(state, "assignment");
		expect(acknowledge(state, "assignment")).toBe(state);
		expect(decide(state)).toBe("nudge");
		const stopped = stop(state);
		expect(materialEvent(stopped, "late")).toBe(stopped);
		expect(acknowledge(stopped, "assignment")).toBe(stopped);
		expect(decide(stopped)).toBe("quiet");
	});

	it("rejects empty assignments and ignores empty events or quiet decisions", () => {
		expect(() => startAssignment("   ")).toThrow("assignment must not be empty");
		const state = startAssignment("assignment");
		expect(materialEvent(state, "")).toBe(state);
		expect(recordDecision(state, "quiet")).toBe(state);
	});
});
