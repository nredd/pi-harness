import { describe, expect, it } from "vitest";
import {
	isPlanApprovedPayload,
	isRecord,
	isStepStatus,
	isStepsQueryPayload,
	MAX_STEPS,
	MAX_TITLE_LENGTH,
	normalizeSteps,
	UpdateStepsParamsSchema,
} from "../src/types.ts";

describe("types and normalization", () => {
	it("guards plain records and step statuses", () => {
		expect(isRecord({})).toBe(true);
		expect(isRecord(null)).toBe(false);
		expect(isRecord([])).toBe(false);
		expect(isRecord("str")).toBe(false);

		expect(isStepStatus("pending")).toBe(true);
		expect(isStepStatus("in_progress")).toBe(true);
		expect(isStepStatus("done")).toBe(true);
		expect(isStepStatus("skipped")).toBe(true);
		expect(isStepStatus("failed")).toBe(true);
		expect(isStepStatus("completed")).toBe(false);
		expect(isStepStatus(42)).toBe(false);
	});

	it("normalizes valid step lists and trims titles", () => {
		expect(normalizeSteps([])).toEqual({ ok: true, steps: [] });
		expect(
			normalizeSteps([
				{ title: "  Inspect code  ", status: "done" },
				{ title: "Write tests", status: "in_progress" },
				{ title: "Run gate", status: "pending" },
			]),
		).toEqual({
			ok: true,
			steps: [
				{ title: "Inspect code", status: "done" },
				{ title: "Write tests", status: "in_progress" },
				{ title: "Run gate", status: "pending" },
			],
		});
		expect(normalizeSteps([{ title: "x".repeat(MAX_TITLE_LENGTH), status: "pending" }])).toEqual({
			ok: true,
			steps: [{ title: "x".repeat(MAX_TITLE_LENGTH), status: "pending" }],
		});
	});

	it("rejects invalid step lists with descriptive errors", () => {
		expect(normalizeSteps("nope")).toEqual({ ok: false, error: "steps must be an array" });
		const tooMany = Array.from({ length: MAX_STEPS + 1 }, (_, i) => ({ title: `Step ${i}`, status: "pending" }));
		expect(normalizeSteps(tooMany)).toEqual({ ok: false, error: `steps may contain at most ${MAX_STEPS} items` });
		expect(normalizeSteps([null])).toEqual({ ok: false, error: "steps[0] must be an object" });
		expect(normalizeSteps([{ title: 123, status: "pending" }])).toEqual({
			ok: false,
			error: "steps[0].title must be a string",
		});
		expect(normalizeSteps([{ title: "   ", status: "pending" }])).toEqual({
			ok: false,
			error: "steps[0].title must not be blank",
		});
		expect(normalizeSteps([{ title: "a".repeat(MAX_TITLE_LENGTH + 1), status: "pending" }])).toEqual({
			ok: false,
			error: `steps[0].title must be at most ${MAX_TITLE_LENGTH} characters`,
		});
		expect(normalizeSteps([{ title: "Valid", status: "completed" }])).toEqual({
			ok: false,
			error: "steps[0].status must be one of pending, in_progress, done, skipped, failed",
		});
	});

	it("validates event-bus payload guards", () => {
		expect(isPlanApprovedPayload(null)).toBe(false);
		expect(isPlanApprovedPayload({ version: 2, planId: "p1", plan: "# P", sessionId: "s1" })).toBe(false);
		expect(isPlanApprovedPayload({ version: 1, planId: "", plan: "# P", sessionId: "s1" })).toBe(false);
		expect(isPlanApprovedPayload({ version: 1, planId: "p1", plan: "# P", sessionId: "" })).toBe(false);
		expect(isPlanApprovedPayload({ version: 1, planId: "p1", plan: "# P", sessionId: "s1" })).toBe(true);

		expect(isStepsQueryPayload(null)).toBe(false);
		expect(isStepsQueryPayload({ version: 1, sessionId: 123, reply: () => {} })).toBe(false);
		expect(isStepsQueryPayload({ version: 1, reply: "not-fn" })).toBe(false);
		expect(isStepsQueryPayload({ version: 1, reply: () => {} })).toBe(true);
		expect(isStepsQueryPayload({ version: 1, sessionId: "s1", reply: () => {} })).toBe(true);
	});

	it("exposes the TypeBox schema with maxItems 12", () => {
		expect((UpdateStepsParamsSchema.properties.steps as { maxItems?: number }).maxItems).toBe(12);
	});
});
