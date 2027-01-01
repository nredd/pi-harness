/** Scheduled one-off overrides through the `Agent` tool, with the real policy, scheduler and manager (#2120). */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { registerAgents } from "../../src/agent-types.ts";
import { loadCustomAgents } from "../../src/custom-agents.ts";
import { PLAN_MODE_STATE_QUERY, PLAN_SCHEDULE_REFUSAL } from "../../src/plan-mode-children.ts";
import { bootLaunchStack, expectHeld, heldTool, warmLaunchStack } from "../fixtures/launch-stack.ts";

beforeAll(() => warmLaunchStack());

async function protectedStack() {
	const stack = await bootLaunchStack({ globalSettings: { requireOverrideApproval: true } });
	// Imported here: the launch stack's runner double must register before anything loads the runner.
	const { runAgent } = await import("../../src/agent-runner.ts");
	stack.select.mockImplementation(async () => "Approve once");
	const define = (thinking: string) => {
		const agents = join(stack.context.cwd, ".pi", "agents");
		mkdirSync(agents, { recursive: true });
		writeFileSync(join(agents, "thinker.md"), `---\ndescription: thinker\nthinking: ${thinking}\n---\nThink.\n`);
		registerAgents(loadCustomAgents(stack.context.cwd));
	};
	const soon = () => new Date(stack.clock.now() + 1000).toISOString();
	const schedule = (params: object = {}, signal?: AbortSignal) =>
		stack.tools.get("Agent").execute(
			"schedule-case",
			{
				prompt: "scheduled work",
				description: "scheduled subject",
				subagent_type: "thinker",
				schedule: soon(),
				...params,
			},
			signal,
			undefined,
			stack.context,
		);
	const launched = () => vi.mocked(runAgent).mock.calls.map((call) => call[3].thinkingLevel);
	const scheduleErrors = () =>
		stack.emitted.flatMap(({ event, payload }) => {
			const change = payload as { type?: string; error?: string };
			return event === "subagents:scheduled" && change.type === "error" ? [change.error] : [];
		});
	define("low");
	return { ...stack, define, schedule, launched, scheduleErrors };
}

describe("scheduled override at the launch seam", () => {
	it.each([500, 1500])("binds a relative schedule before a %i ms confirmation delay", async (delay) => {
		const stack = await protectedStack();
		const scheduledFor = new Date(stack.clock.now() + 1000).toISOString();
		stack.select.mockImplementationOnce(async () => {
			stack.clock.advance(delay);
			return "Approve once";
		});
		const result = await stack.schedule({ thinking: "max", schedule: "+1s" });
		expect(stack.select.mock.calls[0]![0]).toContain(JSON.stringify({ scheduledFor }).slice(1, -1));
		if (delay < 1000) {
			expect(stack.scheduler.list()[0]?.schedule).toBe(scheduledFor);
		} else {
			expect(result.content[0].text).toMatch(/in the past/);
			expect(stack.scheduler.list()).toEqual([]);
		}
	});

	it("waits for the approved UTC time even after cancellation and clock rollback", async () => {
		const stack = await protectedStack();
		const call = new AbortController();
		const gate = stack.holdAt(heldTool);
		const result = await stack.schedule({ thinking: "max" }, call.signal);
		expect(result.content[0].text).toContain("Scheduled");
		call.abort();
		stack.clock.rollBackWall(500);
		stack.clock.advance(1000);
		await new Promise((resolve) => setImmediate(resolve));
		expect(stack.launched()).toEqual([]);
		stack.clock.advance(500);
		await expectHeld(gate);
		expect(stack.launched()).toEqual(["max"]);
		expect(stack.select).toHaveBeenCalledOnce();
		expect(stack.scheduleErrors()).toEqual([]);
		gate.release();
	});

	it("applies the definition's level as it stands at fire time when none was passed", async () => {
		const stack = await protectedStack();
		const gate = stack.holdAt(heldTool);
		await stack.schedule();
		stack.define("high");
		stack.clock.advance(1000);
		await expectHeld(gate);
		expect(stack.launched()).toEqual(["high"]);
		expect(stack.select).not.toHaveBeenCalled();
		gate.release();
	});

	it.each([
		["High", {}],
		["low", { thinking: "ultra" }],
	])("hands the SDK the level as written (definition %s, explicit %o)", async (defined, params) => {
		const stack = await protectedStack();
		stack.define(defined);
		const gate = stack.holdAt(heldTool);
		await stack.schedule(params);
		stack.clock.advance(1000);
		await expectHeld(gate);
		expect(stack.launched()).toEqual([(params as { thinking?: string }).thinking ?? defined]);
		expect(stack.scheduleErrors()).toEqual([]);
		gate.release();
	});

	it("does not write a job when Plan mode starts during confirmation", async () => {
		const stack = await protectedStack();
		stack.select.mockImplementationOnce(async () => {
			stack.pi.events.on(PLAN_MODE_STATE_QUERY, (data: unknown) =>
				(data as { reply(state: unknown): void }).reply({ version: 1, active: true, evaluate: () => "blocked" }),
			);
			return "Approve once";
		});
		const result = await stack.schedule({ thinking: "max" });
		expect(result.content[0].text).toBe(PLAN_SCHEDULE_REFUSAL);
		expect(stack.scheduler.list()).toEqual([]);
	});

	it("refuses a recurring override and records it", async () => {
		const stack = await protectedStack();
		const result = await stack.schedule({ thinking: "max", schedule: "5m" });
		expect(result.content[0].text).toMatch(/override refused.*recurring/s);
		expect(stack.scheduler.list()).toEqual([]);
		expect(stack.manager.roster.audit(stack.context.sessionManager.getSessionId()).at(-1)?.data).toMatchObject({
			outcome: expect.stringContaining("recurring"),
		});
	});

	it.each(["cleared", "lost"])("refuses a %s approval at fire and records it", async (kind) => {
		const stack = await protectedStack();
		await stack.schedule({ thinking: "max" });
		const [job] = stack.scheduler.list();
		if (kind === "cleared") stack.scheduler.updateJob(job!.id, { overrideFields: [], thinking: undefined });
		else {
			const start = vi.spyOn(stack.scheduler, "start");
			await stack.lifecycle.get("session_start")!({ type: "session_start", reason: "reload" }, stack.context);
			start.mockRestore();
			stack.scheduler.stop();
			const { ScheduleStore, resolveStorePath } = await import("../../src/schedule-store.ts");
			const sessionId = stack.context.sessionManager.getSessionId();
			const store = new ScheduleStore(resolveStorePath(stack.context.cwd, sessionId));
			stack.scheduler.start(stack.pi, stack.context, stack.manager, store);
		}
		stack.clock.advance(1000);
		await vi.waitFor(() => expect(stack.scheduleErrors()).toHaveLength(1));
		expect(stack.scheduleErrors()[0]).toContain("override refused");
		expect(stack.manager.roster.audit(stack.context.sessionManager.getSessionId()).at(-1)?.data).toMatchObject({
			outcome: expect.stringContaining("lost on restart"),
		});
		expect(stack.launched()).toEqual([]);
	});
});
