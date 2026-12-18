import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it, vi } from "vitest";
import { PLAN_MODE_STATE_QUERY_EVENT } from "../../src/contracts.ts";
import { PLAN_STATE_ENTRY } from "../../src/shared.ts";
import {
	checkPlanModeBash,
	checkPlanModeManageTask,
	isPlanModeActiveLive,
	queryPlanModeState,
} from "../../src/tasks/plan-guard.ts";

function fakeCtx(planEnabled = false): ExtensionContext {
	return {
		sessionManager: {
			getBranch: () => (planEnabled ? [{ type: "custom", customType: PLAN_STATE_ENTRY, data: { enabled: true } }] : []),
		},
	} as unknown as ExtensionContext;
}

describe("plan-guard", () => {
	it("treats zero listeners as inactive and admits bash and manage_task", () => {
		const { pi } = createRecordingPi();
		expect(queryPlanModeState(pi)).toBeUndefined();
		expect(checkPlanModeBash(pi, "rm -rf /tmp/x", "/tmp", { isDaemon: true, pty: true }, undefined)).toBeUndefined();
		expect(checkPlanModeManageTask(pi, fakeCtx(false), "kill")).toBeUndefined();
		expect(isPlanModeActiveLive(pi, fakeCtx(true))).toBe(true);
	});

	it("enforces isDaemon, pty, missing evaluator, and custom evaluator when Plan Mode is active", () => {
		const { pi } = createRecordingPi();
		let state: Record<string, unknown> = { version: 1, active: false, sessionId: "s1" };
		pi.events.on(PLAN_MODE_STATE_QUERY_EVENT, (raw) => {
			const q = raw as { reply: (s: unknown) => void };
			q.reply(state);
		});

		expect(checkPlanModeBash(pi, "echo hi", "/tmp", {}, undefined)).toBeUndefined();
		expect(isPlanModeActiveLive(pi, fakeCtx(true))).toBe(false);

		state = { version: 1, active: true };
		expect(checkPlanModeBash(pi, "echo hi", "/tmp", { isDaemon: true }, undefined)).toContain("isDaemon: true");
		expect(checkPlanModeBash(pi, "echo hi", "/tmp", { pty: true }, undefined)).toContain("pty: true");
		expect(checkPlanModeBash(pi, "echo hi", "/tmp", {}, undefined)).toContain(
			"did not provide a bash command evaluator",
		);

		const evaluate = vi.fn(({ input }: { input: unknown }) =>
			(input as { command: string }).command.includes("git push") ? "blocked by policy" : undefined,
		);
		state = { version: 1, active: true, sessionId: "s1", evaluate };
		expect(checkPlanModeBash(pi, "git status", "/tmp", {}, undefined)).toBeUndefined();
		expect(checkPlanModeBash(pi, "git push", "/tmp", {}, undefined)).toBe("blocked by policy");

		// Malformed replies are ignored.
		state = { version: 2, active: true };
		expect(queryPlanModeState(pi)).toBeUndefined();
		state = { version: 1, active: "yes" };
		expect(queryPlanModeState(pi)).toBeUndefined();
	});

	it("allows list/status and refuses send_input/kill in manage_task when Plan Mode is active", () => {
		const { pi } = createRecordingPi();
		pi.events.on(PLAN_MODE_STATE_QUERY_EVENT, (raw) => {
			(raw as { reply: (s: unknown) => void }).reply({ version: 1, active: true });
		});
		const ctx = fakeCtx(false);
		expect(checkPlanModeManageTask(pi, ctx, "list")).toBeUndefined();
		expect(checkPlanModeManageTask(pi, ctx, "status")).toBeUndefined();
		expect(checkPlanModeManageTask(pi, ctx, "send_input")).toContain("refuses manage_task");
		expect(checkPlanModeManageTask(pi, ctx, "kill")).toContain("refuses manage_task");
	});
});
