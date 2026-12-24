import { describe, expect, it } from "vitest";
import {
	ACTIONABLE_CAP,
	DEFER_LIMIT,
	decide,
	defer,
	eventId,
	humanInput,
	materialEvent,
	pill,
	reconcile,
	recordDecision,
	resume,
	shouldBeArmed,
	startAssignment,
	stop,
	suspend,
	unblock,
} from "../../src/watchdog/state.ts";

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
		state = resume(state);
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
		expect(state.stall).toBeUndefined();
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

	it("suspends on a provider stop and only explicit resume resumes", () => {
		let state = suspend(materialEvent(startAssignment("assignment"), "w:1"));
		expect(suspend(state)).toBe(state);
		expect(decide(state)).toBe("quiet");
		state = reconcile(state, { assignment: "assignment", epoch: 1, result: "actionable" });
		expect(decide(state)).toBe("quiet");
		state = resume(state);
		expect(resume(state)).toBe(state);
		expect(decide(state)).toBe("nudge");
		const stopped = stop(state);
		expect(materialEvent(stopped, "late")).toBe(stopped);
		expect(resume(stopped)).toBe(stopped);
		expect(decide(stopped)).toBe("quiet");
	});

	it("resets the nudge debt on a fresh receipt but still stalls an ignored nudge", () => {
		let state = reconcile(startAssignment("assignment"), { assignment: "assignment", epoch: 0, result: "actionable" });
		state = recordDecision(state, "nudge");
		state = reconcile(state, { assignment: "assignment", epoch: 0, result: "actionable" });
		expect(decide(state)).toBe("nudge");
		state = recordDecision(state, "nudge");
		expect(decide(state)).toBe("stall");
	});

	it("is armed exactly while a nudge or stall is pending and the re-check budget remains", () => {
		expect(shouldBeArmed(undefined)).toBe(false);
		const fresh = startAssignment("assignment");
		expect(shouldBeArmed(fresh)).toBe(false);
		const changed = materialEvent(fresh, "w:1");
		expect(shouldBeArmed(changed)).toBe(true);
		expect(shouldBeArmed(recordDecision(changed, "nudge"))).toBe(true);
		expect(shouldBeArmed(recordDecision(changed, "stall"))).toBe(false);
		expect(shouldBeArmed(suspend(changed))).toBe(false);
		expect(shouldBeArmed(stop(changed))).toBe(false);
		expect(shouldBeArmed(reconcile(changed, { assignment: "assignment", epoch: 1, result: "owner_wait" }))).toBe(false);
	});

	it("bounds blocked re-checks and restores the budget when unblocked", () => {
		let state = materialEvent(startAssignment("assignment"), "w:1");
		expect(unblock(state)).toBe(state);
		for (let i = 0; i < DEFER_LIMIT; i++) state = defer(state);
		expect(shouldBeArmed(state)).toBe(false);
		state = unblock(state);
		expect(state.deferrals).toBe(0);
		expect(shouldBeArmed(state)).toBe(true);
		const stalled = defer(recordDecision(recordDecision(state, "nudge"), "stall"));
		expect(resume(stalled).deferrals).toBe(0);
	});

	it("does not count actionable receipts that answer no nudge", () => {
		let state = startAssignment("assignment");
		for (let i = 0; i < 3; i++) {
			state = reconcile(state, { assignment: "assignment", epoch: 0, result: "actionable" });
			expect(decide(state)).toBe("nudge");
		}
		expect(state.actionables).toBe(0);
	});

	it("stalls after the cap of nudges answered with actionable, and a material event clears that stall", () => {
		const report = (state: ReturnType<typeof startAssignment>) =>
			reconcile(state, { assignment: "assignment", epoch: state.epoch, result: "actionable" });
		let state = report(startAssignment("assignment"));
		for (let i = 0; i < ACTIONABLE_CAP; i++) {
			expect(decide(state)).toBe("nudge");
			state = report(recordDecision(state, "nudge"));
		}
		expect(decide(state)).toBe("stall");
		state = recordDecision(state, "stall");
		expect(state.stall).toBe("cap");
		expect(decide(state)).toBe("quiet");
		const changed = materialEvent(state, "w:1");
		expect(changed.stall).toBeUndefined();
		expect(decide(changed)).toBe("nudge");
		expect(decide(humanInput(state, eventId.input(1)))).toBe("nudge");
		expect(decide(report(resume(state)))).toBe("nudge");
		// A wait receipt in between resets the run of answered nudges.
		let waiting = report(recordDecision(report(startAssignment("assignment")), "nudge"));
		waiting = reconcile(waiting, { assignment: "assignment", epoch: 0, result: "owner_wait" });
		expect(waiting.actionables).toBe(0);
	});

	it("restarts the actionable count and nudge debt on an explicit resume of a live assignment", () => {
		const report = (state: ReturnType<typeof startAssignment>) =>
			reconcile(state, { assignment: "a", epoch: 0, result: "actionable" });
		const answered = report(recordDecision(report(startAssignment("a")), "nudge"));
		expect(answered.actionables).toBe(1);
		const restarted = resume(answered);
		expect(restarted.actionables).toBe(0);
		expect(resume(restarted)).toBe(restarted);
		expect(resume(recordDecision(report(startAssignment("a")), "nudge")).nudges).toBe(0);
	});

	it("keeps an ignored-nudge stall through later material events", () => {
		let state = recordDecision(materialEvent(startAssignment("assignment"), "w:1"), "nudge");
		expect(decide(state)).toBe("stall");
		state = recordDecision(state, "stall");
		expect(state.stall).toBe("ignored");
		const later = materialEvent(state, "w:2");
		expect(later.stall).toBe("ignored");
		expect(decide(later)).toBe("quiet");
	});

	it("ignores empty events or quiet decisions", () => {
		const state = startAssignment("assignment");
		expect(materialEvent(state, "")).toBe(state);
		expect(recordDecision(state, "quiet")).toBe(state);
	});
});

describe("orchestrator footer pill", () => {
	const active = startAssignment("assignment");
	const answer = (result: "actionable" | "owner_wait" | "external_wait" | "complete") =>
		reconcile(active, { assignment: "assignment", epoch: 0, result });
	const ignored = recordDecision(recordDecision(materialEvent(active, "w:1"), "nudge"), "stall");

	it.each([
		["no assignment", undefined, undefined],
		["stopped", stop(active), undefined],
		["stopped while stalled and suspended", stop(suspend(ignored)), undefined],
		["complete", answer("complete"), undefined],
		["suspended", suspend(active), ["◇ orchestrator: paused", "muted"]],
		["suspended with a stall", suspend(ignored), ["◇ orchestrator: paused", "muted"]],
		["suspended while owner_wait", suspend(answer("owner_wait")), ["◇ orchestrator: paused", "muted"]],
		["stalled", ignored, ["◆ orchestrator: stalled", "warning"]],
		[
			"stalled after owner_wait",
			{ ...answer("owner_wait"), stall: "cap" as const },
			["◆ orchestrator: stalled", "warning"],
		],
		["owner_wait", answer("owner_wait"), ["◆ orchestrator: needs you", "warning"]],
		["external_wait", answer("external_wait"), ["◆ orchestrator", "accent"]],
		["actionable", answer("actionable"), ["◆ orchestrator", "accent"]],
		["active", active, ["◆ orchestrator", "accent"]],
	])("%s", (_name, state, expected) => {
		expect(pill(state)).toEqual(expected && { label: expected[0], color: expected[1] });
	});
});
