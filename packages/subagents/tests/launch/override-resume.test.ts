/** A completed overridden run never resumes, reopens or restarts on its spent confirmation (#2120). */
import { deferred } from "@nredd/pi-test-lib/deferred";
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as modelSelection from "../../src/model-selection.ts";
import { OverridePolicy } from "../../src/override-policy.ts";
import { bootLaunchStack, expectHeld, heldTool, warmLaunchStack } from "../fixtures/launch-stack.ts";

beforeAll(() => warmLaunchStack());

/** One finished run that had a one-off `thinking`, under a policy that requires approval. */
async function finished() {
	const stack = await bootLaunchStack();
	// Imported here: the launch stack's runner double must register before anything loads the runner.
	const { resumeAgent, runAgent } = await import("../../src/agent-runner.ts");
	const overrides = new OverridePolicy(true);
	Object.assign(stack.manager, { overrides });
	overrides.bind(stack.context);
	const gate = stack.holdAt(heldTool);
	await stack.agent({ run_in_background: true });
	const id = await expectHeld(gate);
	const record = stack.manager.getRecord(id)!;
	gate.release();
	await record.promise;
	record.overrideRequest = { thinking: "max" };
	const answer = (choice: string) => stack.select.mockImplementation(async () => choice);
	const starts = () => vi.mocked(runAgent).mock.calls.length + vi.mocked(resumeAgent).mock.calls.length;
	const evict = () => stack.clock.advance(61 * 60_000);
	/** Answer only when the test says so. */
	const pendingAnswer = () => {
		const reply = deferred<string>();
		stack.select.mockReturnValue(reply.promise);
		return (choice: string) => reply.resolve(choice);
	};
	return { ...stack, id, record, answer, starts, evict, pendingAnswer };
}

const resume = (stack: Awaited<ReturnType<typeof finished>>, background: boolean) =>
	stack.agent({ resume: stack.id, prompt: "next round", run_in_background: background });

describe("live resume", () => {
	it.each([false, true])("refuses without approval, touching nothing (background: %s)", async (background) => {
		const stack = await finished();
		const { runId, toolCallId, joinMode } = stack.record;
		stack.answer("Deny");
		await expect(resume(stack, background)).rejects.toThrow(/override refused/);
		expect(stack.starts()).toBe(1);
		expect(stack.record).toMatchObject({ status: "completed", runId, toolCallId, joinMode });
		expect(stack.widget().join("\n")).not.toMatch(/running/i);
	});

	it.each([false, true])("runs the same record after approval (background: %s)", async (background) => {
		const stack = await finished();
		stack.answer("Approve once");
		const gate = stack.holdAt(heldTool);
		const resumed = resume(stack, background);
		expect(await expectHeld(gate)).toBe(stack.id);
		gate.release();
		expect((await resumed).isError).not.toBe(true);
		expect(stack.select).toHaveBeenCalledOnce();
	});

	it("asks again when steer_subagent or a mention continues it", async () => {
		const stack = await finished();
		stack.answer("Deny");
		await expect(stack.execute("steer_subagent", { agent_id: stack.id, message: "again" })).rejects.toThrow(
			/override refused/,
		);
		await stack.mention(`@${stack.record.handle} again`);
		expect(stack.context.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/override refused/), "warning");
		expect(stack.starts()).toBe(1);
	});

	it("refuses a second resume while the owner is deciding", async () => {
		const stack = await finished();
		const reply = stack.pendingAnswer();
		const first = expect(resume(stack, true)).rejects.toThrow(/override refused/);
		const second = await resume(stack, true);
		expect(second.content[0].text).toContain("Failed to resume");
		expect(stack.select).toHaveBeenCalledOnce();
		reply("Deny");
		await first;
	});

	it("keeps the record from the sweep, and starts nothing once a session switch drops it", async () => {
		const stack = await finished();
		const reply = stack.pendingAnswer();
		const resumed = resume(stack, true);
		stack.evict();
		expect(stack.manager.getRecord(stack.id)).toBe(stack.record);
		stack.manager.clearCompleted();
		reply("Approve once");
		expect((await resumed).content[0].text).toContain("Failed to resume");
		expect(stack.starts()).toBe(1);
	});
});

describe("evicted reopen", () => {
	it("refuses without approval and stays reopenable", async () => {
		const stack = await finished();
		stack.evict();
		stack.answer("Deny");
		const result = await resume(stack, true);
		expect(result.content[0].text).toMatch(/Could not resume.*override refused/s);
		expect(stack.manager.latestId(stack.id)).toBe(stack.id);
		expect(stack.manager.tombstoneById(stack.id)?.overrideRequest).toEqual({ thinking: "max" });
		expect(stack.starts()).toBe(1);
	});

	it("reopens once approved, still marked as overridden", async () => {
		const stack = await finished();
		stack.evict();
		stack.answer("Approve once");
		const gate = stack.holdAt(heldTool);
		const resumed = resume(stack, true);
		const next = await expectHeld(gate);
		expect(next).not.toBe(stack.id);
		expect(stack.manager.getRecord(next)?.overrideRequest).toEqual({ thinking: "max" });
		expect(stack.pi.appendEntry).toHaveBeenCalledWith(
			"subagents:record",
			expect.objectContaining({ id: next, overrideRequest: { thinking: "max" } }),
		);
		gate.release();
		await resumed;
	});

	it.each([
		["keeps the configured fallback", false],
		["leaves no fallback without a configured model", true],
	])("%s for descendants of a reopened one-off model", async (_name, unrouted) => {
		const stack = await finished();
		stack.record.overrideRequest = { model: "test/one-off" };
		stack.evict();
		stack.answer("Approve once");
		// The parent's model is the only route this type has.
		if (!unrouted) Object.assign(stack.context, { model: { provider: "test", id: "configured", name: "configured" } });
		const gate = stack.holdAt(heldTool);
		const resumed = resume(stack, true);
		const next = await expectHeld(gate);
		expect(stack.manager.getRecord(next)?.baselineModel).toBe(unrouted ? null : undefined);
		expect(stack.select.mock.calls[0]![0]).toContain("test/one-off");
		gate.release();
		await resumed;
	});

	it("asks once for two reopens, and drops an answer the session no longer wants", async () => {
		const stack = await finished();
		stack.evict();
		const reply = stack.pendingAnswer();
		const first = resume(stack, true);
		expect((await resume(stack, true)).content[0].text).toContain("already pending");
		expect(stack.select).toHaveBeenCalledOnce();
		stack.manager.dropTombstone(stack.manager.tombstoneById(stack.id)!.handle);
		reply("Approve once");
		expect((await first).content[0].text).toContain("no longer reopenable");
		expect(stack.starts()).toBe(1);
	});

	it("refuses without asking when no route resolves", async () => {
		const stack = await finished();
		stack.evict();
		const select = vi.spyOn(modelSelection, "selectModel").mockReturnValue("no route for this type");
		expect((await resume(stack, true)).content[0].text).toContain("no route for this type");
		expect(stack.select).not.toHaveBeenCalled();
		select.mockRestore();
	});
});
