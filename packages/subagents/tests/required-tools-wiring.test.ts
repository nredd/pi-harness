import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.ts", async () => {
	const actual = await vi.importActual<typeof import("../src/agent-runner.ts")>("../src/agent-runner.ts");
	return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { AgentManager } from "../src/agent-manager.ts";
import { resumeAgent, runAgent } from "../src/agent-runner.ts";
import { registerAgents } from "../src/agent-types.ts";
import { realClock } from "../src/clock.ts";
import subagentsExtension from "../src/index.ts";
import { createTopLevelLaunch } from "../src/launch/top-level.ts";
import { setModelTiers } from "../src/model-tiers.ts";
import { createNestedSubagentTools } from "../src/nested-tools.ts";
import { bootPi, ctx, flush, type Hermetic, hermeticDir, startSession, textOf } from "./fixtures/boot-extension.ts";

const managerKey = Symbol.for("pi-subagents:manager");
const registry = () => (globalThis as any)[managerKey];

let hermetic: Hermetic | undefined;
let lifecycle: Map<string, any> | undefined;

beforeEach(() => {
	vi.mocked(runAgent).mockReset();
	vi.mocked(resumeAgent).mockReset();
});

afterEach(async () => {
	await lifecycle?.get("session_shutdown")?.();
	Reflect.deleteProperty(globalThis, managerKey);
	lifecycle = undefined;
	setModelTiers(undefined, undefined);
	hermetic?.restore();
	hermetic = undefined;
});

function boot(settings: Record<string, unknown> = {}, agentFiles?: Record<string, string>) {
	hermetic = hermeticDir({ settings: { outputTranscript: false, schedulingEnabled: false, ...settings }, agentFiles });
	const b = bootPi();
	subagentsExtension(b.pi);
	lifecycle = b.lifecycle;
	return b;
}

const fakeSession = (toolNames: string[] = ["read", "grep"]) =>
	({
		steer: vi.fn().mockResolvedValue(undefined),
		dispose: vi.fn(),
		subscribe: vi.fn(() => () => {}),
		messages: [],
		getAllTools: vi.fn(() => toolNames.map((name) => ({ name }))),
		getActiveToolNames: vi.fn(() => [...toolNames]),
	}) as any;

const runAgentTool = (tools: Map<string, any>, params: Record<string, unknown>) =>
	tools
		.get("Agent")
		.execute(
			`tc-${String(params.prompt)}`,
			{ description: String(params.prompt), subagent_type: "Explore", ...params },
			undefined,
			undefined,
			ctx(),
		);

describe("top-level Agent tool required_tools wiring (#1453)", () => {
	it("refuses background and foreground spawns when required_tools names a missing built-in", async () => {
		const { tools } = boot();
		const bg = await runAgentTool(tools, {
			prompt: "run tests",
			subagent_type: "Explore",
			run_in_background: true,
			required_tools: ["read", "bash"],
		});
		expect(bg.isError).toBe(true);
		expect(textOf(bg)).toContain('missing required tool "bash"');
		expect(runAgent).not.toHaveBeenCalled();

		const fg = await runAgentTool(tools, {
			prompt: "run tests fg",
			subagent_type: "Explore",
			run_in_background: false,
			required_tools: ["bash"],
		});
		expect(fg.isError).toBe(true);
		expect(textOf(fg)).toContain('missing required tool "bash"');
		expect(runAgent).not.toHaveBeenCalled();
	});

	it("refuses spawning a custom agent whose definition names an unknown built-in tool", async () => {
		const { tools, lifecycle: lc } = boot(
			{},
			{
				"typo-agent.md": `---\nname: typo-agent\ndescription: has a typo\ntools: read, bogus_tool\nextensions: false\n---\nWork.\n`,
			},
		);
		await startSession(lc, true);

		const res = await runAgentTool(tools, {
			prompt: "do work",
			subagent_type: "typo-agent",
			run_in_background: true,
		});
		expect(res.isError).toBe(true);
		expect(textOf(res)).toContain('tool "bogus_tool" in its definition is not a known built-in');
		expect(runAgent).not.toHaveBeenCalled();
	});

	it("refuses combining schedule with required_tools", async () => {
		const { tools } = boot({ schedulingEnabled: true });
		const res = await runAgentTool(tools, {
			prompt: "nightly",
			subagent_type: "general-purpose",
			schedule: "every 5m",
			required_tools: ["bash"],
		});
		expect(textOf(res)).toContain("Cannot combine `schedule` with `required_tools`.");
	});

	it("forwards required_tools on valid background and foreground spawns", async () => {
		const { tools } = boot();
		const session = fakeSession(["read", "bash"]);
		vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, opts: any) => {
			opts.onSessionCreated?.(session);
			return { responseText: "done", session, aborted: false, steered: false } as any;
		});

		await runAgentTool(tools, {
			prompt: "bg ok",
			subagent_type: "general-purpose",
			run_in_background: true,
			required_tools: [" bash ", "read", "bash"],
		});
		await flush();
		expect(vi.mocked(runAgent).mock.calls[0]?.[3]?.requiredTools).toEqual(["bash", "read"]);

		await runAgentTool(tools, {
			prompt: "fg ok",
			subagent_type: "general-purpose",
			run_in_background: false,
			required_tools: ["read"],
		});
		expect(vi.mocked(runAgent).mock.calls[1]?.[3]?.requiredTools).toEqual(["read"]);
	});

	it("refuses live foreground and background resumes when required_tools is missing on the session", async () => {
		const { tools } = boot();
		const session = fakeSession(["read", "grep"]);
		vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, opts: any) => {
			opts.onSessionCreated?.(session);
			return { responseText: "first", session, aborted: false, steered: false } as any;
		});
		vi.mocked(resumeAgent).mockResolvedValue({ text: "second", aborted: false, steered: false } as any);

		const spawned = await runAgentTool(tools, { prompt: "first", subagent_type: "Explore", run_in_background: true });
		const id = spawned.details.agentId as string;
		await flush();

		const fgRefused = await runAgentTool(tools, {
			prompt: "need bash fg",
			resume: id,
			run_in_background: false,
			required_tools: ["bash"],
		});
		expect(fgRefused.isError).toBe(true);
		expect(textOf(fgRefused)).toContain('missing required tool "bash"');
		expect(resumeAgent).not.toHaveBeenCalled();
		expect(registry().getRecord(id).status).toBe("completed");

		const bgRefused = await runAgentTool(tools, {
			prompt: "need bash bg",
			resume: id,
			run_in_background: true,
			required_tools: ["bash"],
		});
		expect(bgRefused.isError).toBe(true);
		expect(textOf(bgRefused)).toContain('missing required tool "bash"');
		expect(resumeAgent).not.toHaveBeenCalled();
		expect(registry().getRecord(id).status).toBe("completed");

		// Valid resume forwards requiredTools on both foreground and background paths.
		const fgOk = await runAgentTool(tools, {
			prompt: "read ok fg",
			resume: id,
			run_in_background: false,
			required_tools: ["read"],
		});
		expect(fgOk.isError).toBeUndefined();
		expect(vi.mocked(resumeAgent).mock.calls[0]?.[2]?.requiredTools).toEqual(["read"]);

		const bgOk = await runAgentTool(tools, {
			prompt: "read ok bg",
			resume: id,
			run_in_background: true,
			required_tools: ["grep"],
		});
		expect(bgOk.isError).toBeUndefined();
		await flush();
		expect(vi.mocked(resumeAgent).mock.calls[1]?.[2]?.requiredTools).toEqual(["grep"]);
	});

	it("reopenEvicted refuses when requiredTools is missing and keeps the tombstone intact", async () => {
		hermetic = hermeticDir({ settings: { outputTranscript: false } });
		const { pi } = bootPi();
		const sessionFile = join(hermetic.dir, "saved-explore.jsonl");
		writeFileSync(sessionFile, '{"type":"session"}\n');
		const manager = new AgentManager();
		const { reopenEvicted } = createTopLevelLaunch({
			pi,
			manager,
			clock: realClock,
			agentActivity: new Map(),
			reloadCustomAgents: () => {},
			savedSessionChecker: () => (_note, file) => ({ file }),
			getDefaultJoinMode: () => "async",
			joinTurnGroup: () => {},
			eventFields: () => ({}),
			widget: { markRunning: vi.fn(), ensureTimer: vi.fn(), update: vi.fn() },
			fleet: { ensureTimer: vi.fn(), update: vi.fn() },
		});

		const entry = {
			id: "evicted-1",
			type: "Explore",
			handle: "explore-1",
			description: "old explore",
			sessionFile,
			completedAt: Date.now() - 10_000,
		};
		manager.rememberTombstone(entry);
		expect(manager.tombstoneById("evicted-1")).toBeDefined();
		const result = await reopenEvicted(ctx(), entry, "reopen needing bash", { requiredTools: ["bash"] });
		expect(result).toEqual({
			ok: false,
			failure: {
				reason: "spawn-failed",
				message: 'Refused to start agent "Explore": missing required tool "bash".',
			},
		});
		expect(runAgent).not.toHaveBeenCalled();
		expect(manager.tombstoneById("evicted-1")).toBeDefined();
		manager.dispose();
	});
});

describe("top-level launch requiredTools enforcement (#1453)", () => {
	it("spawnTopLevel refuses missing requiredTools and unknown definition built-ins before spawning", () => {
		hermetic = hermeticDir({ settings: { outputTranscript: false } });
		const { pi } = bootPi();
		const manager = new AgentManager();
		const { spawnTopLevel } = createTopLevelLaunch({
			pi,
			manager,
			clock: realClock,
			agentActivity: new Map(),
			reloadCustomAgents: () => {},
			savedSessionChecker: () => (_note, file) => ({ file }),
			getDefaultJoinMode: () => "async",
			joinTurnGroup: () => {},
			eventFields: () => ({}),
			widget: { markRunning: vi.fn(), ensureTimer: vi.fn(), update: vi.fn() },
			fleet: { ensureTimer: vi.fn(), update: vi.fn() },
		});

		expect(() => spawnTopLevel(pi, ctx(), "Explore", "run", { description: "run", requiredTools: ["bash"] })).toThrow(
			'Refused to start agent "Explore": missing required tool "bash".',
		);
		expect(runAgent).not.toHaveBeenCalled();

		registerAgents(
			new Map([
				[
					"bad-rpc-worker",
					{
						name: "bad-rpc-worker",
						description: "worker",
						builtinToolNames: ["read", "nonexistent_tool"],
						extensions: false,
						skills: false,
						systemPrompt: "work",
						promptMode: "replace",
					},
				],
			]),
		);
		expect(() => spawnTopLevel(pi, ctx(), "bad-rpc-worker", "run", { description: "run" })).toThrow(
			'Refused to start agent "bad-rpc-worker": tool "nonexistent_tool" in its definition is not a known built-in.',
		);
		expect(runAgent).not.toHaveBeenCalled();
		registerAgents(new Map());
		manager.dispose();
	});

	it.each([
		["a bare string", "bash"],
		["an array with a non-string entry", ["bash", 1]],
		["a plain object", { 0: "bash" }],
	])("RPC and registry spawns reject requiredTools given as %s before spawning", (_label, requiredTools) => {
		hermetic = hermeticDir({ settings: { outputTranscript: false } });
		const { pi } = bootPi();
		const manager = new AgentManager();
		const { spawnTopLevel } = createTopLevelLaunch({
			pi,
			manager,
			clock: realClock,
			agentActivity: new Map(),
			reloadCustomAgents: () => {},
			savedSessionChecker: () => (_note, file) => ({ file }),
			getDefaultJoinMode: () => "async",
			joinTurnGroup: () => {},
			eventFields: () => ({}),
			widget: { markRunning: vi.fn(), ensureTimer: vi.fn(), update: vi.fn() },
			fleet: { ensureTimer: vi.fn(), update: vi.fn() },
		});
		const message = "required_tools must be an array of tool name strings.";
		expect(() => spawnTopLevel(pi, ctx(), "Explore", "run", { description: "run", requiredTools })).toThrow(message);
		// The manager (registry) entry point validates on its own.
		expect(() => manager.spawn(pi, ctx(), "Explore", "run", { description: "run", requiredTools } as any)).toThrow(
			message,
		);
		expect(runAgent).not.toHaveBeenCalled();
		manager.dispose();
	});

	it("startBackgroundResume refuses before mutating record state when requiredTools is missing", async () => {
		hermetic = hermeticDir({ settings: { outputTranscript: false } });
		const { pi } = bootPi();
		const session = fakeSession(["read"]);
		vi.mocked(runAgent).mockImplementationOnce(async (_c: any, _t: any, _p: any, opts: any) => {
			opts.onSessionCreated?.(session);
			return { responseText: "done", session, aborted: false, steered: false } as any;
		});
		const manager = new AgentManager();
		const { id, record } = await manager.spawnAndWait(pi, ctx(), "Explore", "init", { description: "init" });
		const { startBackgroundResume } = createTopLevelLaunch({
			pi,
			manager,
			clock: realClock,
			agentActivity: new Map(),
			reloadCustomAgents: () => {},
			savedSessionChecker: () => (_note, file) => ({ file }),
			getDefaultJoinMode: () => "async",
			joinTurnGroup: () => {},
			eventFields: () => ({}),
			widget: { markRunning: vi.fn(), ensureTimer: vi.fn(), update: vi.fn() },
			fleet: { ensureTimer: vi.fn(), update: vi.fn() },
		});

		await expect(
			startBackgroundResume(ctx(), record, "next", { outputTranscript: false, requiredTools: ["bash"] }),
		).rejects.toThrow('Refused to resume agent "Explore": missing required tool "bash".');
		expect(manager.getRecord(id)?.status).toBe("completed");
		expect(resumeAgent).not.toHaveBeenCalled();
		manager.dispose();
	});
});

describe("nested Agent tool required_tools wiring (#1453)", () => {
	it("refuses nested spawn and nested resume with missing required_tools and forwards valid ones", async () => {
		hermetic = hermeticDir({ settings: { outputTranscript: false } });
		const { pi } = bootPi();
		const childSession = fakeSession(["read", "grep"]);
		const retainedRecord = {
			id: "child-1",
			type: "Explore",
			description: "explore",
			status: "completed" as const,
			session: childSession,
			parentAgentId: "parent-1",
			result: "ok",
		};
		const spawnAndWait = vi.fn(async () => ({
			id: "child-2",
			record: { ...retainedRecord, id: "child-2" },
		}));
		const resume = vi.fn(async () => retainedRecord);
		const nestedTools = createNestedSubagentTools({
			manager: {
				spawn: vi.fn(),
				awaitStartup: vi.fn(async () => {}),
				spawnAndWait,
				resume,
				abort: vi.fn(() => false),
				getRecord: vi.fn((id: string) => (id === "child-1" ? (retainedRecord as any) : undefined)),
				records: vi.fn(() => [retainedRecord as any]),
				latestId: vi.fn((id: string) => id),
				tombstoneById: vi.fn(() => undefined),
				tombstoneByName: vi.fn(() => undefined),
				listAgents: vi.fn(() => [retainedRecord as any]),
			} as any,
			pi,
			parentAgentId: "parent-1",
			depth: 1,
			maxSubagentDepth: 2,
			allowedSubagents: "all",
			homeDir: hermetic.dir,
			configCwd: hermetic.dir,
			projectTrusted: true,
		});
		const nestedAgent = nestedTools.find((t) => t.name === "Agent")!;

		// Spawn refused before spawnAndWait
		const badSpawn = await nestedAgent.execute(
			"tc-1",
			{ prompt: "run", description: "run", subagent_type: "Explore", required_tools: ["bash"] },
			undefined,
			undefined,
			ctx(),
		);
		expect((badSpawn as any).isError).toBe(true);
		expect(textOf(badSpawn)).toContain('missing required tool "bash"');
		expect(spawnAndWait).not.toHaveBeenCalled();

		// Resume refused before manager.resume
		const badResume = await nestedAgent.execute(
			"tc-2",
			{ prompt: "more", description: "more", subagent_type: "Explore", resume: "child-1", required_tools: ["bash"] },
			undefined,
			undefined,
			ctx(),
		);
		expect((badResume as any).isError).toBe(true);
		expect(textOf(badResume)).toContain('missing required tool "bash"');
		expect(resume).not.toHaveBeenCalled();

		// Valid spawn forwards requiredTools
		const okSpawn = await nestedAgent.execute(
			"tc-3",
			{ prompt: "read", description: "read", subagent_type: "Explore", required_tools: ["read"] },
			undefined,
			undefined,
			ctx(),
		);
		expect((okSpawn as any).isError).toBe(false);
		expect(spawnAndWait).toHaveBeenCalledWith(
			pi,
			expect.anything(),
			"Explore",
			"read",
			expect.objectContaining({ requiredTools: ["read"] }),
		);

		// Valid resume forwards requiredTools
		const okResume = await nestedAgent.execute(
			"tc-4",
			{ prompt: "more", description: "more", subagent_type: "Explore", resume: "child-1", required_tools: ["read"] },
			undefined,
			undefined,
			ctx(),
		);
		expect((okResume as any).isError).toBe(false);
		expect(resume).toHaveBeenCalledWith(
			"child-1",
			"more",
			undefined,
			expect.objectContaining({ requiredTools: ["read"] }),
		);
	});
});
