/** A finished overridden run is never resumed, reopened or continued on its spent confirmation (#2120). */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { bootLaunchStack, expectHeld, heldTool, warmLaunchStack } from "../fixtures/launch-stack.ts";

beforeAll(() => warmLaunchStack());

/** One finished run that had a one-off `thinking`, requiring approval by default. */
async function finished(enabled = true) {
	const stack = await bootLaunchStack({ globalSettings: { requireOverrideApproval: enabled } });
	// Imported here: the launch stack's runner double must register before anything loads the runner.
	const { resumeAgent, runAgent } = await import("../../src/agent-runner.ts");
	const gate = stack.holdAt(heldTool);
	await stack.agent({ run_in_background: true });
	const id = await expectHeld(gate);
	const record = stack.manager.getRecord(id)!;
	gate.release();
	await record.promise;
	record.overrideRequest = { thinking: "max" };
	const starts = () => vi.mocked(runAgent).mock.calls.length + vi.mocked(resumeAgent).mock.calls.length;
	const evict = () => stack.clock.advance(61 * 60_000);
	const resume = (background: boolean) =>
		stack.agent({ resume: id, prompt: "next round", run_in_background: background });
	return { ...stack, id, record, starts, evict, resume };
}

const refusal = /override refused: an overridden run can't be continued\. Start a new agent/;

describe("a finished overridden run", () => {
	it.each([false, true])("is not resumed, and nothing is touched (background: %s)", async (background) => {
		const stack = await finished();
		const { runId, toolCallId, joinMode } = stack.record;
		const result = await stack.resume(background);
		expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(refusal) }] });
		expect(stack.record).toMatchObject({ status: "completed", runId, toolCallId, joinMode });
		expect(stack.select).not.toHaveBeenCalled();
		expect(stack.starts()).toBe(1);
		await expect(stack.manager.resume(stack.id, "direct")).rejects.toThrow(refusal);
		expect(stack.manager.roster.audit(stack.context.sessionManager.getSessionId()).at(-1)?.data).toMatchObject({
			outcome: "an overridden run can't be continued",
		});
	});

	it("is not continued by steer_subagent or a mention", async () => {
		const stack = await finished();
		const steered = await stack.execute("steer_subagent", { agent_id: stack.id, message: "again" });
		expect(steered.content[0].text).toMatch(refusal);
		await stack.mention(`@${stack.record.handle} again`);
		expect(stack.context.ui.notify).toHaveBeenCalledWith(expect.stringMatching(refusal), "warning");
		expect(stack.starts()).toBe(1);
	});

	it("is not reopened after eviction, and stays marked", async () => {
		const stack = await finished();
		stack.evict();
		expect((await stack.resume(true)).content[0].text).toMatch(refusal);
		await stack.mention(`@${stack.record.handle} again`);
		expect(stack.context.ui.notify).toHaveBeenCalledWith(expect.stringMatching(refusal), "warning");
		expect(stack.manager.latestId(stack.id)).toBe(stack.id);
		expect(stack.manager.tombstoneById(stack.id)?.overrideRequest).toEqual({ thinking: "max" });
		expect(stack.select).not.toHaveBeenCalled();
		expect(stack.starts()).toBe(1);
	});

	it.each([false, true])("is continued as usual when approval is off (evicted: %s)", async (evicted) => {
		const stack = await finished(false);
		if (evicted) stack.evict();
		const gate = stack.holdAt(heldTool);
		const resumed = stack.resume(true);
		await expectHeld(gate);
		gate.release();
		expect((await resumed).isError).not.toBe(true);
		expect(stack.starts()).toBe(2);
	});
});

it("still steers a running overridden run", async () => {
	const stack = await bootLaunchStack({ globalSettings: { requireOverrideApproval: true } });
	stack.select.mockResolvedValue("Approve once");
	const gate = stack.holdAt(heldTool);
	await stack.agent({ run_in_background: true, thinking: "low" });
	const id = await expectHeld(gate);
	const steer = vi.fn(async () => {});
	Object.assign(stack.manager.getRecord(id)!.session!, { steer });
	await stack.execute("steer_subagent", { agent_id: id, message: "narrow it" });
	expect(steer).toHaveBeenCalledExactlyOnceWith("narrow it");
	expect(stack.select).toHaveBeenCalledOnce();
	gate.release();
});
