/** A completed overridden run never resumes, reopens or restarts on its spent confirmation (#2120). */
import { deferred } from "@nredd/pi-test-lib/deferred";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { setAgentModels } from "../../src/model-resolver.ts";
import * as modelSelection from "../../src/model-selection.ts";
import { bootLaunchStack, expectHeld, heldTool, warmLaunchStack } from "../fixtures/launch-stack.ts";

beforeAll(() => warmLaunchStack());

/** One finished run that had a one-off `thinking`, requiring approval by default. */
async function finished(enabled = true) {
	const stack = await bootLaunchStack({ globalSettings: { requireOverrideApproval: enabled } });
	// Imported here: the launch stack's runner double must register before anything loads the runner.
	const { resumeAgent, runAgent } = await import("../../src/agent-runner.ts");
	const { overrides } = stack.manager;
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
	return { ...stack, id, record, overrides, answer, starts, evict, pendingAnswer };
}

/** The decision fields of the `n`th dialog, below its heading. */
const shown = (stack: Awaited<ReturnType<typeof finished>>, n = 0) => {
	const title = stack.select.mock.calls[n]![0];
	return JSON.parse(title.slice(title.indexOf("\n") + 1));
};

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

	it("names the conversation, so two of one type are told apart", async () => {
		const stack = await finished();
		const gate = stack.holdAt(heldTool);
		await stack.agent({ run_in_background: true });
		const other = stack.manager.getRecord(await expectHeld(gate))!;
		gate.release();
		await other.promise;
		other.overrideRequest = { thinking: "max" };
		stack.answer("Deny");
		for (const record of [stack.record, other]) {
			await expect(stack.agent({ resume: record.id, prompt: "next round", run_in_background: true })).rejects.toThrow(
				/override refused/,
			);
		}
		expect(other.handle).not.toBe(stack.record.handle);
		expect(shown(stack, 0).conversation).toEqual({ handle: stack.record.handle, id: stack.id });
		expect(shown(stack, 1).conversation).toEqual({ handle: other.handle, id: other.id });
	});

	it("keeps the live model after a default change but refuses a retargeted session", async () => {
		const stack = await finished();
		const { record } = stack;
		const original = { provider: "test", id: "original", name: "original" };
		const replacement = { provider: "test", id: "replacement", name: "replacement" };
		setAgentModels({ [record.type]: "test/original" });
		try {
			const selection = modelSelection.selectModel({
				agentType: record.type,
				cwd: stack.context.cwd,
				parentModel: undefined,
				registry: {
					find: (_provider: string, id: string) => (id === "original" ? original : replacement),
					getAll: () => [original, replacement],
				},
			});
			if (typeof selection === "string") throw new Error(selection);
			record.modelSelection = selection;
			Object.assign(record.session!, { model: original });
			setAgentModels({ [record.type]: "test/replacement" });
			stack.answer("Approve once");
			const gate = stack.holdAt(heldTool);
			await resume(stack, true);
			expect(await expectHeld(gate)).toBe(stack.id);
			expect(stack.select.mock.calls[0]![0]).toContain("test/original");
			gate.release();
			await record.promise;

			Object.assign(record.session!, { model: replacement });
			await expect(resume(stack, true)).rejects.toThrow(/override refused/);
			expect(stack.starts()).toBe(2);
		} finally {
			setAgentModels(undefined);
		}
	});

	it("discloses the live effort and refuses one changed while the owner decides", async () => {
		const stack = await finished();
		const session = stack.record.session!;
		Object.assign(session, { thinkingLevel: "low" });
		const reply = stack.pendingAnswer();
		const refused = expect(resume(stack, true)).rejects.toThrow(/override refused/);
		await vi.waitFor(() => expect(stack.select).toHaveBeenCalledOnce());
		expect(shown(stack)).toMatchObject({
			thinking: "max",
			effectiveThinking: "low",
		});
		Object.assign(session, { thinkingLevel: "high" });
		reply("Approve once");
		await refused;
		expect(stack.starts()).toBe(1);
	});

	it("records the effective effort of an approved live resume", async () => {
		const stack = await finished();
		Object.assign(stack.record.session!, { thinkingLevel: "low" });
		stack.answer("Approve once");
		const gate = stack.holdAt(heldTool);
		await resume(stack, true);
		await expectHeld(gate);
		const audit = stack.manager.roster.audit(stack.context.sessionManager.getSessionId());
		expect(audit.map((event) => event.data)).toContainEqual(
			expect.objectContaining({ outcome: "approved once", thinking: "max", effectiveThinking: "low" }),
		);
		gate.release();
		await stack.record.promise;
	});

	it.each([
		[
			"the live effort changes",
			(stack: Awaited<ReturnType<typeof finished>>) => {
				Object.assign(stack.record.session!, { thinkingLevel: "high" });
			},
		],
		[
			"the same session is bound again",
			(stack: Awaited<ReturnType<typeof finished>>) => {
				stack.overrides.bind(stack.context);
			},
		],
	])("starts nothing when %s while an approved resume is queued", async (_change, change) => {
		const stack = await finished();
		const session = stack.record.session!;
		Object.assign(session, { thinkingLevel: "low" });
		stack.answer("Approve once");
		stack.manager.setMaxConcurrent(1);
		const gate = stack.holdAt(heldTool);
		await stack.agent({ run_in_background: true, description: "slot holder" });
		await expectHeld(gate);
		await resume(stack, true);
		expect(stack.record.status).toBe("queued");
		change(stack);
		gate.release();
		await vi.waitFor(() => expect(stack.record.status).toBe("error"));
		expect(stack.record.error).toMatch(/stale queued dispatch/);
		expect(stack.starts()).toBe(2);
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
		const { handle } = stack.manager.tombstoneById(stack.id)!;
		expect(handle).toBe(stack.record.handle);
		expect(shown(stack).conversation).toEqual({ handle, id: stack.id });
		expect(result.content[0].text).toMatch(/Could not resume.*override refused/s);
		expect(stack.manager.latestId(stack.id)).toBe(stack.id);
		expect(stack.manager.tombstoneById(stack.id)?.overrideRequest).toEqual({ thinking: "max" });
		expect(stack.starts()).toBe(1);
	});

	it("reopens once approved on the configured route, no longer marked as overridden", async () => {
		const stack = await finished();
		stack.evict();
		stack.answer("Approve once");
		const gate = stack.holdAt(heldTool);
		const resumed = resume(stack, true);
		const next = await expectHeld(gate);
		expect(next).not.toBe(stack.id);
		expect(stack.manager.getRecord(next)?.overrideRequest).toBeUndefined();
		const rows = stack.pi.appendEntry.mock.calls
			.map((call: unknown[]) => call[1])
			.filter((row: unknown) => row !== null && typeof row === "object" && "id" in row && row.id === next);
		expect(rows.length).toBeGreaterThan(0);
		for (const row of rows) expect(row).not.toHaveProperty("overrideRequest");
		gate.release();
		await resumed;
		// Its next round is an ordinary resume: no dialog, so it also works without a UI.
		await stack.agent({ resume: next, prompt: "another round", run_in_background: false });
		expect(stack.select).toHaveBeenCalledOnce();
		expect(stack.starts()).toBe(3);
	});

	it("replaces a one-off model with the configured one", async () => {
		const stack = await finished();
		stack.record.overrideRequest = { model: "test/one-off" };
		stack.evict();
		stack.answer("Approve once");
		// The parent's model is the only route this type has.
		Object.assign(stack.context, { model: { provider: "test", id: "configured", name: "configured" } });
		const gate = stack.holdAt(heldTool);
		const resumed = resume(stack, true);
		const next = await expectHeld(gate);
		expect(stack.manager.getRecord(next)?.modelSelection?.model?.id).toBe("configured");
		expect(stack.select.mock.calls[0]![0]).toContain("test/one-off");
		gate.release();
		await resumed;
	});

	it("refuses a one-off model with no configured model to replace it", async () => {
		const stack = await finished();
		stack.record.overrideRequest = { model: "test/one-off" };
		stack.evict();
		expect((await resume(stack, true)).content[0].text).toContain("no configured model");
		expect(stack.manager.roster.audit(stack.context.sessionManager.getSessionId()).at(-1)?.data).toMatchObject({
			outcome: expect.stringContaining("no configured model"),
		});
		expect(stack.select).not.toHaveBeenCalled();
		expect(stack.starts()).toBe(1);
	});

	it("keeps ordinary saved-session behavior when approval is disabled", async () => {
		const stack = await finished(false);
		stack.record.overrideRequest = { model: "test/one-off" };
		stack.evict();
		const gate = stack.holdAt(heldTool);
		const resumed = resume(stack, true);
		await expectHeld(gate);
		gate.release();
		await resumed;
		expect(stack.select).not.toHaveBeenCalled();
		expect(stack.starts()).toBe(2);
	});

	it("rechecks a reopen that waited for a slot, and starts nothing once it is stale", async () => {
		const stack = await finished();
		stack.evict();
		stack.answer("Approve once");
		stack.manager.setMaxConcurrent(1);
		const gate = stack.holdAt(heldTool);
		await stack.agent({ run_in_background: true, description: "slot holder" });
		await expectHeld(gate);
		const resumed = resume(stack, true);
		await vi.waitFor(() => expect(stack.manager.latestId(stack.id)).not.toBe(stack.id));
		// The session that confirmed it is gone by the time a slot frees up.
		stack.overrides.bind(undefined);
		gate.release();
		// A queued reopen was already announced, so the refusal lands on the new record.
		const announced = (await resumed).content[0].text;
		const next = stack.manager.getRecord(/Agent ID: (\S+)/.exec(announced)![1]!)!;
		await vi.waitFor(() => expect(next.status).toBe("error"));
		expect(next.error).toMatch(/stale queued dispatch/);
		expect(stack.starts()).toBe(2);
		// Still reopenable, and only with a new confirmation.
		expect(stack.manager.latestId(stack.id)).toBe(stack.id);
		stack.overrides.bind(stack.context);
		stack.manager.setMaxConcurrent(10);
		await resume(stack, true);
		expect(stack.select).toHaveBeenCalledTimes(2);
		expect(stack.starts()).toBe(3);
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
