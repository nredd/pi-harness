import { existsSync } from "node:fs";
import { expect, test } from "vitest";
import { createInteractiveHarness } from "../src/interactive.ts";
import { sandboxAgentDir } from "../src/sandbox.ts";

test("closing blocks pending editor dispatch, repaint, new input and reload", async () => {
	const host = await createInteractiveHarness({});
	try {
		const { session } = host.harness;
		expect(session.getActiveToolNames()).toEqual([]);
		const pending = host.submit("never dispatched");
		const frame = host.settle();
		const closing = host.dispose();
		expect(host.dispose()).toBe(closing);
		await Promise.all([
			expect(pending).rejects.toThrow("terminal is closing"),
			expect(frame).rejects.toThrow("terminal is closing"),
			expect(host.submit("late")).rejects.toThrow("terminal is closing"),
			expect(session.reload()).rejects.toThrow("Cannot reload"),
			closing,
		]);
		expect(session.messages).toEqual([]);
	} finally {
		await host.dispose();
	}
});

test("the caller retains its sandbox after terminal disposal", async () => {
	const agentSandbox = sandboxAgentDir();
	try {
		const host = await createInteractiveHarness({ agentSandbox });
		try {
			expect(host.harness.tempDir).toBe(agentSandbox.dir);
			await expect(createInteractiveHarness({})).rejects.toThrow("Dispose the current interactive host");
		} finally {
			await host.dispose();
		}
		expect(existsSync(agentSandbox.dir)).toBe(true);
	} finally {
		agentSandbox.restore();
	}
});
