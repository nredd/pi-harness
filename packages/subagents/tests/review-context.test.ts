/** Every delegated session is told the root review evidence context (#1593), and owns its background wake (#1490). */
import { statSync } from "node:fs";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.ts";
import { getAgentConfig, registerAgents } from "../src/agent-types.ts";
import { buildAgentPrompt } from "../src/prompts.ts";
import {
	REVIEW_CONTEXT_UNAVAILABLE,
	type ReviewContext,
	reviewContextFor,
	reviewContextLine,
} from "../src/review-context.ts";
import type { AgentRecord, EnvInfo } from "../src/types.ts";

vi.mock("../src/agent-runner.ts", () => ({ runAgent: vi.fn(), resumeAgent: vi.fn() }));

import { resumeAgent, runAgent } from "../src/agent-runner.ts";

const anchor = "/state/cwd/root-session/tasks/worker.output";
const context: ReviewContext = { anchor, rootSessionId: "root-session" };
const line = `Review context: root anchor ${anchor}; PI_REVIEW_ROOT_SESSION_ID=root-session`;
const env: EnvInfo = { isGitRepo: false, branch: "", platform: "darwin" };

describe("reviewContextFor", () => {
	it("inherits the parent context without inspecting a child transcript", () => {
		const child = { parentAgentId: "worker", rootSessionId: "root-session", outputFile: "/other.output" };
		expect(reviewContextFor(child, { reviewContext: context }, "/tmp")).toBe(context);
		expect(reviewContextFor(child, undefined, "/tmp")).toBeUndefined();
	});

	it("refuses a missing or invalid host session ID", () => {
		expect(reviewContextFor({}, undefined, "/tmp")).toBeUndefined();
		expect(reviewContextFor({ rootSessionId: "../invalid" }, undefined, "/tmp")).toBeUndefined();
	});

	it("renders the line evidence.mjs callers copy, or says why there is none", () => {
		expect(reviewContextLine(context)).toBe(line);
		expect(reviewContextLine(undefined)).toBe(REVIEW_CONTEXT_UNAVAILABLE);
	});
});

describe("buildAgentPrompt review context", () => {
	beforeEach(() => registerAgents(new Map()));

	it("carries the line in both prompt modes", () => {
		for (const name of ["general-purpose", "Explore"]) {
			const prompt = buildAgentPrompt(getAgentConfig(name)!, "/w", env, "parent", { reviewContext: line });
			expect(prompt.split(line)).toHaveLength(2);
		}
	});

	it("does not repeat a line the inherited parent prompt already carries", () => {
		const prompt = buildAgentPrompt(getAgentConfig("general-purpose")!, "/w", env, `parent\n\n${line}`, {
			reviewContext: line,
		});
		expect(prompt.split(line)).toHaveLength(2);
	});
});

describe("AgentManager review context and background wake wiring", () => {
	let manager: AgentManager;
	const ctx = { cwd: "/tmp" } as never;
	const session = () => ({ dispose: vi.fn() }) as never;

	beforeEach(() => {
		vi.mocked(runAgent).mockReset();
		vi.mocked(runAgent).mockResolvedValue({ responseText: "done", session: session(), aborted: false, steered: false });
	});
	afterEach(() => manager?.dispose());

	it.each(["workflow", "RPC"])("inherits root context through %s without agent transcripts", async (entry) => {
		const root = makeTestTempDir("review-context-", onTestFinished);
		vi.stubEnv("PI_SUBAGENTS_TRANSCRIPT_DIR", root);
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		const host = { cwd: root, sessionManager: { getSessionId: () => "root-session" } } as never;
		manager = new AgentManager();
		const top = manager.spawn({} as never, host, "general-purpose", "top", {
			description: "top",
			...(entry === "workflow" ? { workflowId: "workflow-id", rootSessionId: "root-session" } : {}),
		});
		const topRecord = manager.getRecord(top)!;
		await topRecord.promise;
		const rootContext = topRecord.reviewContext!;
		expect(rootContext.rootSessionId).toBe("root-session");
		expect(rootContext.anchor).toMatch(/\/root-session\/tasks$/);
		expect(statSync(rootContext.anchor).isDirectory()).toBe(true);
		expect(topRecord.outputFile).toBeUndefined();
		expect(vi.mocked(runAgent).mock.lastCall?.[3].reviewContext).toBe(rootContext);

		const child = manager.spawn({} as never, ctx, "general-purpose", "child", {
			description: "child",
			parentAgentId: top,
			depth: 2,
		});
		await manager.getRecord(child)!.promise;
		expect(manager.getRecord(child)!.outputFile).toBeUndefined();
		expect(vi.mocked(runAgent).mock.lastCall?.[3].reviewContext).toBe(rootContext);
	});

	it("passes no context only when the mock host has no session ID", async () => {
		manager = new AgentManager();
		const id = manager.spawn({} as never, ctx, "general-purpose", "top", { description: "top", isBackground: true });
		await manager.getRecord(id)!.promise;
		expect(vi.mocked(runAgent).mock.lastCall?.[3].reviewContext).toBeUndefined();
	});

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
