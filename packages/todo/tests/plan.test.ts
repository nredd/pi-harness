import { describe, expect, it } from "vitest";
import { extractPlanSteps } from "../src/plan.ts";
import { MAX_STEPS, MAX_TITLE_LENGTH } from "../src/types.ts";

describe("extractPlanSteps", () => {
	it("extracts concise pending steps while skipping context sections and code fences", () => {
		const plan = [
			"# Ship update_steps",
			"",
			"## Summary",
			"- Context bullet that must be skipped",
			"",
			"### Nested under Summary",
			"- Also skipped because parent heading is context",
			"",
			"## Implementation",
			"- Add `update_steps` **tool** schema",
			"  - Nested detail ignored",
			"- Wire event-bus `changed` and `query` handlers",
			"",
			"Not adopted:",
			"- Legacy CRUD actions",
			"",
			"```ts",
			"- Fake bullet inside backtick fence",
			"```",
			"",
			"~~~md",
			"- Fake bullet inside tilde fence",
			"~~~",
			"",
			"## Verification",
			"Run full Node and Bun coverage gates.",
			"",
			"## Risks",
			"- Risk bullet skipped",
			"",
			"## Assumptions",
			"Skipped prose assumption.",
			"",
			"## Re-plan if",
			"- Re-plan condition skipped",
		].join("\n");

		expect(extractPlanSteps(plan)).toEqual([
			{ title: "Add update_steps tool schema", status: "pending" },
			{ title: "Wire event-bus changed and query handlers", status: "pending" },
			{ title: "Verification", status: "pending" },
		]);
	});

	it("handles numbered lists, empty bullets, long titles, and the 12-step cap", () => {
		const longBullet = `Refactor ${"module ".repeat(30)}`;
		const lines = [
			"# Big Plan",
			"## Steps",
			"1. First numbered step",
			"2) Second numbered step",
			"-   `   `   ",
			`- ${longBullet}`,
			...Array.from({ length: 15 }, (_, i) => `- Extra step ${i + 1}`),
		];

		const steps = extractPlanSteps(lines.join("\r\n"));
		expect(steps).toHaveLength(MAX_STEPS);
		expect(steps[0]).toEqual({ title: "First numbered step", status: "pending" });
		expect(steps[1]).toEqual({ title: "Second numbered step", status: "pending" });
		expect(steps[2]?.title.length).toBeLessThanOrEqual(MAX_TITLE_LENGTH);
		expect(steps[2]?.title.endsWith("...")).toBe(true);
	});

	it("returns empty array when a plan has only context or title prose", () => {
		expect(extractPlanSteps("# Just a title\n\nSome intro prose.")).toEqual([]);
		expect(extractPlanSteps("## Summary\nOnly summary text.")).toEqual([]);
	});

	it("resets context lead-in when followed by regular prose and ignores 4-space indented bullets", () => {
		const plan = [
			"## Work",
			"Notes:",
			"- skipped note",
			"Regular prose resumes here.",
			"    - four-space indented code line",
			"- real step",
		].join("\n");
		expect(extractPlanSteps(plan)).toEqual([{ title: "real step", status: "pending" }]);
	});
});
