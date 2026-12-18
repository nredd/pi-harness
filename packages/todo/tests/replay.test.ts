import { describe, expect, it } from "vitest";
import { hasCompactionStepsSpine, isPlanModeActive, replayStepsFromBranch } from "../src/replay.ts";
import { LEGACY_STATE_ENTRY_TYPE, MAX_STEPS, MAX_TITLE_LENGTH, STEPS_STATE_ENTRY_TYPE } from "../src/types.ts";

describe("replayStepsFromBranch", () => {
	it("replays native pi-steps-state entries and ignores malformed entries", () => {
		const branch = [
			null,
			{ type: "message", message: { role: "user" } },
			{ type: "custom", customType: "unrelated", data: {} },
			{ type: "custom", customType: STEPS_STATE_ENTRY_TYPE, data: { version: 2, steps: [], updatedAt: 1 } },
			{ type: "custom", customType: STEPS_STATE_ENTRY_TYPE, data: { version: 1, steps: "bad", updatedAt: 1 } },
			{ type: "custom", customType: STEPS_STATE_ENTRY_TYPE, data: { version: 1, steps: [], updatedAt: Number.NaN } },
			{ type: "custom", customType: STEPS_STATE_ENTRY_TYPE, data: { version: 1, steps: [], updatedAt: 1, planId: 42 } },
			{
				type: "custom",
				customType: STEPS_STATE_ENTRY_TYPE,
				data: { version: 1, steps: [{ title: "  ", status: "pending" }], updatedAt: 1 },
			},
			{
				type: "custom",
				customType: STEPS_STATE_ENTRY_TYPE,
				data: { version: 1, steps: [{ title: "bad", status: "unknown" }], updatedAt: 1 },
			},
			{
				type: "custom",
				customType: STEPS_STATE_ENTRY_TYPE,
				data: {
					version: 1,
					steps: Array.from({ length: MAX_STEPS + 1 }, (_, i) => ({ title: `S${i}`, status: "pending" })),
					updatedAt: 1,
				},
			},
			{
				type: "custom",
				customType: STEPS_STATE_ENTRY_TYPE,
				data: {
					version: 1,
					steps: [
						{ title: "  First  ", status: "done" },
						{ title: "Second", status: "in_progress" },
					],
					updatedAt: 500,
					planId: "plan-1",
				},
			},
		];

		expect(replayStepsFromBranch(branch)).toEqual({
			steps: [
				{ title: "First", status: "done" },
				{ title: "Second", status: "in_progress" },
			],
			updatedAt: 500,
			planId: "plan-1",
		});
	});

	it("replays legacy rpiv-todo-state read-only and maps statuses cleanly", () => {
		const longTitle = `Long ${"word ".repeat(30)}`;
		const branch = [
			{ type: "custom", customType: LEGACY_STATE_ENTRY_TYPE, data: { tasks: "invalid" } },
			{
				type: "custom",
				customType: LEGACY_STATE_ENTRY_TYPE,
				data: {
					tasks: [
						null,
						{ id: 1, subject: "Done item", status: "completed" },
						{ id: 2, subject: "Deferred item", status: "deferred" },
						{ id: 3, subject: "Deleted item", status: "deleted" },
						{ id: 4, subject: "Unknown status", status: "bogus" },
						{ id: 5, subject: "   ", status: "pending" },
						{ id: 6, subject: "Working item", status: "in_progress" },
						{ id: 7, subject: longTitle, status: "pending" },
					],
					plan: { id: "legacy-plan", title: "Old Plan" },
				},
			},
		];

		const replayed = replayStepsFromBranch(branch);
		expect(replayed.planId).toBe("legacy-plan");
		expect(replayed.updatedAt).toBe(0);
		expect(replayed.steps).toHaveLength(4);
		expect(replayed.steps[0]).toEqual({ title: "Done item", status: "done" });
		expect(replayed.steps[1]).toEqual({ title: "Deferred item", status: "skipped" });
		expect(replayed.steps[2]).toEqual({ title: "Working item", status: "in_progress" });
		expect(replayed.steps[3]?.title.length).toBeLessThanOrEqual(MAX_TITLE_LENGTH);
		expect(replayed.steps[3]?.title.endsWith("...")).toBe(true);
	});

	it("caps legacy replay at 12 items and lets native entries override later legacy entries", () => {
		const manyLegacy = Array.from({ length: 15 }, (_, i) => ({
			id: i + 1,
			subject: `Legacy ${i + 1}`,
			status: "pending",
		}));
		const legacyOnly = replayStepsFromBranch([
			{ type: "custom", customType: LEGACY_STATE_ENTRY_TYPE, data: { tasks: manyLegacy } },
		]);
		expect(legacyOnly.steps).toHaveLength(MAX_STEPS);
		expect(legacyOnly.planId).toBeUndefined();

		const nativeWins = replayStepsFromBranch([
			{
				type: "custom",
				customType: STEPS_STATE_ENTRY_TYPE,
				data: { version: 1, steps: [{ title: "Native", status: "done" }], updatedAt: 999 },
			},
			{
				type: "custom",
				customType: LEGACY_STATE_ENTRY_TYPE,
				data: { tasks: [{ id: 1, subject: "Stale legacy", status: "pending" }] },
			},
		]);
		expect(nativeWins).toEqual({ steps: [{ title: "Native", status: "done" }], updatedAt: 999 });
	});
});

describe("hasCompactionStepsSpine", () => {
	it("returns true only when the latest compaction entry embeds <orchestration_state> and Steps:", () => {
		expect(hasCompactionStepsSpine([])).toBe(false);
		expect(hasCompactionStepsSpine([null, { type: "custom", customType: "other", data: {} }])).toBe(false);
		expect(hasCompactionStepsSpine([{ type: "compaction", summary: 123 }])).toBe(false);
		expect(hasCompactionStepsSpine([{ type: "compaction", summary: "<orchestration_state>\nGoal: ship" }])).toBe(false);
		expect(hasCompactionStepsSpine([{ type: "compaction", summary: "Plain summary\nSteps:\n- [ ] A" }])).toBe(false);
		expect(
			hasCompactionStepsSpine([
				{ type: "compaction", summary: "<orchestration_state>\nSteps:\n- [ ] A\n</orchestration_state>" },
			]),
		).toBe(true);
		// Latest compaction entry wins over an earlier one that had the spine
		expect(
			hasCompactionStepsSpine([
				{ type: "compaction", summary: "<orchestration_state>\nSteps:\n- [ ] A\n</orchestration_state>" },
				{ type: "compaction", summary: "Standalone summary without spine" },
			]),
		).toBe(false);
	});
});

describe("isPlanModeActive", () => {
	it("detects Plan Mode from plan-mode-state custom entries and plan-mode-transition messages", () => {
		expect(isPlanModeActive([], [])).toBe(false);
		expect(
			isPlanModeActive([null, { type: "custom", customType: "plan-mode-state", data: { enabled: true } }], []),
		).toBe(true);
		expect(
			isPlanModeActive(
				[{ type: "custom", customType: "plan-mode-state", data: { enabled: false } }],
				[{ role: "custom", customType: "plan-mode-transition", details: { version: 1, mode: "plan" } }],
			),
		).toBe(false);
		expect(
			isPlanModeActive(
				[
					{
						type: "message",
						message: { role: "custom", customType: "plan-mode-transition", details: { version: 1, mode: "plan" } },
					},
				],
				[],
			),
		).toBe(true);
		expect(
			isPlanModeActive(
				[],
				[{ role: "custom", customType: "plan-mode-transition", details: { version: 1, mode: "plan-auto" } }],
			),
		).toBe(true);
		expect(
			isPlanModeActive(
				[
					{
						type: "message",
						message: { role: "custom", customType: "plan-mode-transition", details: { version: 1, mode: "normal" } },
					},
				],
				[],
			),
		).toBe(false);
		expect(
			isPlanModeActive(
				[
					{ type: "custom", customType: "plan-mode-state", data: { enabled: "not-bool" } },
					{ type: "message", message: null },
					{ type: "message", message: { role: "custom", customType: "other" } },
					{
						type: "message",
						message: { role: "custom", customType: "plan-mode-transition", details: { version: 2, mode: "plan" } },
					},
					{
						type: "message",
						message: { role: "custom", customType: "plan-mode-transition", details: { version: 1, mode: "unknown" } },
					},
				],
				[{ role: "custom", customType: "plan-mode-transition", details: { version: 1, mode: "plan" } }],
			),
		).toBe(true);
	});
});

describe("hasCompactionStepsSpine", () => {
	it("returns true only when the latest compaction entry embeds <orchestration_state> and Steps:", () => {
		expect(hasCompactionStepsSpine([])).toBe(false);
		expect(hasCompactionStepsSpine([null, { type: "custom", customType: "other", data: {} }])).toBe(false);
		expect(hasCompactionStepsSpine([{ type: "compaction", summary: 123 }])).toBe(false);
		expect(hasCompactionStepsSpine([{ type: "compaction", summary: "<orchestration_state>\nGoal: ship" }])).toBe(false);
		expect(hasCompactionStepsSpine([{ type: "compaction", summary: "Plain summary\nSteps:\n- [ ] A" }])).toBe(false);
		expect(
			hasCompactionStepsSpine([
				{ type: "compaction", summary: "<orchestration_state>\nSteps:\n- [ ] A\n</orchestration_state>" },
			]),
		).toBe(true);
		// Latest compaction entry wins over an earlier one that had the spine
		expect(
			hasCompactionStepsSpine([
				{ type: "compaction", summary: "<orchestration_state>\nSteps:\n- [ ] A\n</orchestration_state>" },
				{ type: "compaction", summary: "Standalone summary without spine" },
			]),
		).toBe(false);
	});
});
