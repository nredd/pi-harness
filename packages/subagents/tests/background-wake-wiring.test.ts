/** Every delegated session owns its background wake (#1490). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.ts";
import type { AgentRecord } from "../src/types.ts";

vi.mock("../src/agent-runner.ts", () => ({ runAgent: vi.fn(), resumeAgent: vi.fn() }));

import { resumeAgent, runAgent } from "../src/agent-runner.ts";

describe("AgentManager background wake wiring", () => {
	let manager: AgentManager;
	const ctx = { cwd: "/tmp" } as never;
	const session = () => ({ dispose: vi.fn() }) as never;

	beforeEach(() => {
		vi.mocked(runAgent).mockReset();
		vi.mocked(runAgent).mockResolvedValue({ responseText: "done", session: session(), aborted: false, steered: false });
	});
	afterEach(() => manager?.dispose());

	it("gives every run a wake over its own background children, and resumes too", async () => {
		manager = new AgentManager();
		const id = manager.spawn({} as never, ctx, "general-purpose", "top", { description: "top", isBackground: true });
		const record = manager.getRecord(id)!;
		await record.promise;
		const wake = vi.mocked(runAgent).mock.lastCall?.[3].backgroundWake;
		expect(wake).toBeDefined();
		await expect(wake!.next()).resolves.toBeUndefined();

		// A settled background child of this agent is what the wake hands over.
		const child = {
			id: "bg-child",
			type: "code-reviewer",
			description: "review",
			status: "completed",
			result: "No findings.",
			parentAgentId: id,
			isBackground: true,
			completedAt: 1,
		} as AgentRecord;
		(manager as unknown as { agents: Map<string, AgentRecord> }).agents.set(child.id, child);
		const text = await wake!.next();
		expect(text).toContain("Agent ID: bg-child");
		expect(text).toContain("No findings.");
		expect(child.resultConsumed).toBe(true);

		vi.mocked(resumeAgent).mockResolvedValue({ text: "again", aborted: false, steered: false });
		await manager.resume(id, "again");
		expect(vi.mocked(resumeAgent).mock.lastCall?.[2].backgroundWake).toBeDefined();
	});

	it("cancels a parent's outstanding background children when the parent settles", async () => {
		manager = new AgentManager();
		let finishParent!: () => void;
		vi.mocked(runAgent).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishParent = () => resolve({ responseText: "done", session: session(), aborted: false, steered: false });
				}),
		);
		vi.mocked(runAgent).mockImplementationOnce(() => new Promise(() => {}));
		const parent = manager.spawn({} as never, ctx, "general-purpose", "parent", {
			description: "parent",
			isBackground: true,
		});
		const child = manager.spawn({} as never, ctx, "code-reviewer", "child", {
			description: "child",
			isBackground: true,
			parentAgentId: parent,
			depth: 2,
		});
		expect(manager.getRecord(child)!.status).toBe("running");
		finishParent();
		await manager.getRecord(parent)!.promise;
		expect(manager.getRecord(child)!.status).toBe("stopped");
	});
});
