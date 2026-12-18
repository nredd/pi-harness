import { describe, expect, it } from "vitest";
import {
	__resetStepsState,
	evictStepsSession,
	getStepsSnapshot,
	getStepsState,
	setStepsState,
	sid,
} from "../src/store.ts";

describe("store", () => {
	it("extracts session id with empty-string fallback", () => {
		expect(sid({ sessionManager: { getSessionId: () => "sess-1" } })).toBe("sess-1");
		expect(sid({ sessionManager: { getSessionId: () => undefined as unknown as string } })).toBe("");
	});

	it("isolates per-session state and returns defensive copies", () => {
		expect(getStepsState("missing")).toEqual({ steps: [], updatedAt: 0 });
		expect(getStepsSnapshot("missing")).toEqual({
			version: 1,
			sessionId: "missing",
			steps: [],
			updatedAt: 0,
		});

		const snap = setStepsState("s1", {
			steps: [{ title: "Step 1", status: "in_progress" }],
			updatedAt: 1000,
			planId: "plan-a",
		});
		expect(snap).toEqual({
			version: 1,
			sessionId: "s1",
			steps: [{ title: "Step 1", status: "in_progress" }],
			updatedAt: 1000,
		});

		const state = getStepsState("s1");
		expect(state.planId).toBe("plan-a");
		state.steps[0]!.title = "Mutated";
		expect(getStepsState("s1").steps[0]?.title).toBe("Step 1");

		setStepsState("s2", { steps: [{ title: "Other", status: "pending" }], updatedAt: 2000 });
		expect(getStepsState("s2").planId).toBeUndefined();
		expect(getStepsState("s1").steps[0]?.title).toBe("Step 1");

		evictStepsSession("s1");
		expect(getStepsState("s1")).toEqual({ steps: [], updatedAt: 0 });

		__resetStepsState();
		expect(getStepsState("s2")).toEqual({ steps: [], updatedAt: 0 });
	});
});
