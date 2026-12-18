import type { Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	formatCompactionReminder,
	formatSettleReminder,
	formatStepsChecklist,
	renderStepsCall,
	renderStepsResult,
} from "../src/format.ts";
import type { StepItem } from "../src/types.ts";

const mockTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

function renderText(component: { render(width: number): readonly string[] }): string {
	return component
		.render(120)
		.map((line) => line.trimEnd())
		.join("\n");
}

describe("format and tool renderers", () => {
	it("renders compact call headers for valid, empty, singular, and malformed args", () => {
		expect(renderText(renderStepsCall(null, mockTheme))).toBe("update_steps");
		expect(renderText(renderStepsCall({ steps: [] }, mockTheme))).toBe("update_steps (clear)");
		expect(renderText(renderStepsCall({ steps: [{ title: "One", status: "pending" }] }, mockTheme))).toBe(
			"update_steps (1 step)",
		);
		expect(
			renderText(
				renderStepsCall(
					{
						steps: [
							{ title: "One", status: "done" },
							{ title: "Two", status: "in_progress" },
						],
					},
					mockTheme,
				),
			),
		).toBe("update_steps (2 steps)");
	});

	it("renders collapsed and expanded tool results for all statuses and errors", () => {
		const steps: StepItem[] = [
			{ title: "Inspect existing module", status: "done" },
			{ title: "Implement declarative update_steps tool with long title exceeding forty chars", status: "in_progress" },
			{ title: "Run verification", status: "pending" },
			{ title: "Legacy overlay", status: "skipped" },
			{ title: "Broken check", status: "failed" },
		];

		const collapsed = renderText(renderStepsResult({ details: { steps } }, { expanded: false }, mockTheme));
		expect(collapsed).toBe("✓ Inspect existing module · ● Implement declarative update_steps to... [1/5]");

		const expanded = renderText(renderStepsResult({ details: { steps } }, { expanded: true }, mockTheme));
		expect(expanded).toContain("Steps [1/5]");
		expect(expanded).toContain("✓ Inspect existing module");
		expect(expanded).toContain("● Implement declarative update_steps");
		expect(expanded).toContain("○ Run verification");
		expect(expanded).toContain("⊘ Legacy overlay");
		expect(expanded).toContain("✗ Broken check");

		// Failed without in_progress
		const failedOnly = renderText(
			renderStepsResult({ details: { steps: [{ title: "Lint", status: "failed" }] } }, { expanded: false }, mockTheme),
		);
		expect(failedOnly).toBe("✗ Lint [0/1]");

		// Pending only
		const pendingOnly = renderText(
			renderStepsResult({ details: { steps: [{ title: "Plan", status: "pending" }] } }, { expanded: false }, mockTheme),
		);
		expect(pendingOnly).toBe("○ Plan [0/1]");

		// Cleared
		expect(renderText(renderStepsResult({ details: { steps: [] } }, {}, mockTheme))).toBe("✓ Cleared steps");

		// Missing or malformed details fallback
		expect(renderText(renderStepsResult({}, {}, mockTheme))).toBe("✓");
		expect(renderText(renderStepsResult({ details: { steps: [{ bad: true }] } }, {}, mockTheme))).toBe("✓");

		// Error collapsed vs expanded vs fallback content vs empty error
		expect(
			renderText(renderStepsResult({ details: { error: "line 1\nline 2" } }, { expanded: false }, mockTheme)),
		).toBe("✗ line 1");
		expect(renderText(renderStepsResult({ details: { error: "line 1\nline 2" } }, { expanded: true }, mockTheme))).toBe(
			"✗ line 1\nline 2",
		);
		expect(
			renderText(
				renderStepsResult({ content: [{ type: "text", text: "Validation failed" }] }, { isError: true }, mockTheme),
			),
		).toBe("✗ Validation failed");
		expect(renderText(renderStepsResult({}, { isError: true }, mockTheme))).toBe("✗");
	});

	it("formats checklist, compaction reminder, and settle reminder text", () => {
		expect(formatStepsChecklist([])).toBe("No active steps.");
		expect(
			formatStepsChecklist([
				{ title: "Step 1", status: "done" },
				{ title: "Step 2", status: "in_progress" },
			]),
		).toBe("Steps [1/2]\n  ✓ Step 1 (done)\n  ● Step 2 (in_progress)");

		const compaction = formatCompactionReminder([
			{ title: "Step 1", status: "done" },
			{ title: "Step 2", status: "pending" },
		]);
		expect(compaction).toContain("[1/2]");
		expect(compaction).toContain("- [pending] Step 2");

		const settle = formatSettleReminder([{ title: "Finish tests", status: "in_progress" }]);
		expect(settle).toContain("Finish tests");
		expect(settle).toContain("update_steps");
	});
});
