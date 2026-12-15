/** Todo consumes peer events while remaining independently installable (#867). */
import { describe, expect, it } from "vitest";
import { PLAN_APPROVED_EVENT as PLAN_MODE_APPROVED_EVENT } from "../../../plan-mode/src/plan-approval.ts";
import { MONITOR_STARTED_EVENT, MONITOR_STOPPED_EVENT } from "../../../session-kit/src/monitor/index.ts";
import * as subagentEvents from "../../../subagents/src/events.ts";
import { handleBase } from "../../../subagents/src/mention.ts";
import { TODO_STATE_ENTRY_TYPE } from "../../../subagents/src/status-note.ts";
import { ownerKey } from "../../src/agents.ts";
import * as todo from "../../src/tool/types.ts";

describe("todo's redeclared channel names", () => {
	it("match plan-mode's approval channel", () => {
		expect(todo.PLAN_APPROVED_EVENT).toBe(PLAN_MODE_APPROVED_EVENT);
	});

	it("match session-kit's monitor lifecycle channels", () => {
		expect(todo.MONITOR_LIFECYCLE_EVENTS).toEqual([MONITOR_STARTED_EVENT, MONITOR_STOPPED_EVENT]);
	});

	it("match subagent lifecycle and survivor channels", () => {
		expect(todo.SUBAGENT_ANNOUNCE_SURVIVORS_EVENT).toBe(subagentEvents.SUBAGENT_ANNOUNCE_SURVIVORS_EVENT);
		expect(todo.SUBAGENT_OTHER_SESSION_SURVIVOR_EVENT).toBe(subagentEvents.SUBAGENT_OTHER_SESSION_SURVIVOR_EVENT);
		expect(todo.SUBAGENT_LIFECYCLE_EVENTS).toEqual([
			subagentEvents.SUBAGENT_CREATED_EVENT,
			subagentEvents.SUBAGENT_STARTED_EVENT,
			subagentEvents.SUBAGENT_COMPLETED_EVENT,
			subagentEvents.SUBAGENT_FAILED_EVENT,
		]);
	});

	it("matches subagents' todo state branch entry type", () => {
		expect(TODO_STATE_ENTRY_TYPE).toBe(todo.STATE_ENTRY_TYPE);
	});
});

describe("ownerKey parity with subagents' handleBase", () => {
	it.each([
		"auth-audit",
		"Auth Audit",
		"@auth-audit",
		"  Auth  Audit!  ",
		"--Auth.Audit--",
		"snake_case_name",
		"Ünïcödé Nämé",
		"a/b\\c:d",
		"x".repeat(70),
		`${"a".repeat(63)}-b`,
		`${"a".repeat(63)}!!!b`,
		"MiXeD-123_ok",
	])("slugs %j the same way", (name) => {
		expect(ownerKey(name)).toBe(handleBase(name));
	});
});
