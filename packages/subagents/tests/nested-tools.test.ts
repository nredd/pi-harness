import { mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AgentRoster } from "../src/agent-roster.ts";
import { getAvailableTypes, registerAgents, setDefaultsDisabled, setFallbackSubagent } from "../src/agent-types.ts";
import { loadCustomAgents } from "../src/custom-agents.ts";
import { setScopeModelsEnabled } from "../src/model-scope.ts";
import {
	createNestedSubagentTools,
	getMaxSubagentDepth,
	hasNestableTypes,
	NESTED_BACKGROUND_ERROR,
	NESTED_WORKFLOW_ERROR,
	NESTED_WORKFLOW_NO_AGENT_ERROR,
	type NestedAgentManager,
	NO_TRANSCRIPT_LINE,
	setMaxSubagentDepth,
} from "../src/nested-tools.ts";
import { encodeCwd, transcriptRoot } from "../src/output-file.ts";
import { OverridePolicy } from "../src/override-policy.ts";
import { resetPackageState, setProjectTrusted } from "../src/package-resources.ts";

let cwd: string;
let manager: NestedAgentManager;
let records: Map<string, any>;
let spawn: ReturnType<typeof vi.fn>;
let spawnAndWait: ReturnType<typeof vi.fn>;

function writeAgent(name: string, extra = "") {
	const dir = join(cwd, ".pi", "agents");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${name}.md`), `---\ndescription: ${name}\ntools: read\n${extra}---\n${name}\n`);
}

const MODELS = [
	{ id: "allowed", name: "Allowed", provider: "anthropic" },
	{ id: "blocked", name: "Blocked", provider: "anthropic" },
];

function ctx(executionCwd = cwd) {
	return {
		cwd: executionCwd,
		model: undefined,
		modelRegistry: {
			find: (provider: string, id: string) => ({ provider, id }),
			getAvailable: () => MODELS,
			getAll: () => MODELS,
		},
	} as any;
}

function tools(
	allowedSubagents: "all" | string[] = "all",
	depth = 1,
	maxSubagentDepth = 2,
	configCwd = cwd,
	projectTrusted = true,
) {
	return createNestedSubagentTools({
		manager,
		pi: {} as any,
		parentAgentId: "parent-1",
		depth,
		maxSubagentDepth,
		allowedSubagents,
		configCwd,
		projectTrusted,
	});
}

async function execute(tool: any, params: Record<string, unknown>, executionCwd = cwd) {
	return tool.execute("call-1", params, undefined, undefined, ctx(executionCwd));
}

beforeEach(({ onTestFinished }) => {
	cwd = makeTestTempDir("nested-tools-test-", onTestFinished);
	writeAgent("scout");
	writeAgent("reviewer");
	registerAgents(loadCustomAgents(cwd, { projectTrusted: true }));
	records = new Map();
	spawn = vi.fn((_pi, _ctx, type, _prompt, options) => {
		const id = `child-${records.size + 1}`;
		records.set(id, { id, type, status: "running", parentAgentId: options.parentAgentId });
		return id;
	});
	spawnAndWait = vi.fn(async (_pi, _ctx, type, _prompt, options) => {
		const id = `child-${records.size + 1}`;
		const record = { id, type, status: "completed", result: "done", parentAgentId: options.parentAgentId, session: {} };
		records.set(id, record);
		return { id, record };
	});
	manager = {
		spawn,
		spawnAndWait,
		awaitStartup: vi.fn(async () => {}),
		getRecord: (id: string) => records.get(id),
		records: () => records.values(),
		latestId: (id: string) => id,
		resume: vi.fn(),
		abort: vi.fn((id: string, by?: string) => {
			const record = records.get(id);
			if (record) Object.assign(record, { status: "stopped", stoppedBy: by });
			return record !== undefined;
		}),
	} as any;
});

afterEach(() => {
	setScopeModelsEnabled(false);
});

it.each([false, true])(
	"refuses an unconfigured child without a safe pre-override fallback (audit: %s)",
	async (audit) => {
		const roster = new AgentRoster(() => []);
		const overrides = new OverridePolicy(true, undefined, roster);
		overrides.bind({ ...ctx(), sessionManager: { getSessionId: () => "root" } });
		if (audit) manager = { ...manager, overrides };
		// A route with no model of its own or above it leaves nothing safe to inherit.
		const { modelRegistry: registry, cwd: configCwd } = ctx();
		records.set("parent-1", {
			baselineModel: { agentType: "scout", parentModel: undefined, registry, cwd: configCwd },
		});
		const result = await execute(tools()[0], { subagent_type: "scout", description: "read", prompt: "read" });
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("no safe parent fallback");
		if (audit) expect(roster.audit("root").at(-1)?.data).toMatchObject({ outcome: "no safe parent fallback" });
		expect(spawnAndWait).not.toHaveBeenCalled();
	},
);

describe("nested type availability (#331, #333)", () => {
	const opts = () => ({ configCwd: cwd, projectTrusted: true, homeDir: join(cwd, "home") });

	it("is available for `all` and for any listed type that is enabled", () => {
		expect(hasNestableTypes("all", opts())).toBe(true);
		expect(hasNestableTypes(["scout"], opts())).toBe(true);
		expect(hasNestableTypes(["ghost", "Reviewer"], opts())).toBe(true);
	});

	it("is unavailable when no listed type resolves to an enabled agent", () => {
		writeAgent("disabled", "enabled: false\n");
		expect(hasNestableTypes(["ghost"], opts())).toBe(false);
		expect(hasNestableTypes(["disabled"], opts())).toBe(false);
	});

	it("is unavailable for `all` when the registry has no enabled agents", () => {
		for (const name of ["scout", "reviewer"]) unlinkSync(join(cwd, ".pi", "agents", `${name}.md`));
		setDefaultsDisabled(true);
		try {
			expect(hasNestableTypes("all", opts())).toBe(false);
		} finally {
			setDefaultsDisabled(false);
		}
	});

	it("describes an empty list in words, not as a `none` type", () => {
		const [agent] = tools(["ghost"]);

		expect(
			(agent!.parameters as unknown as { properties: { subagent_type: { description: string } } }).properties
				.subagent_type.description,
		).toContain("no agent types are currently available");
		expect(
			(agent!.parameters as unknown as { properties: { subagent_type: { description: string } } }).properties
				.subagent_type.description,
		).not.toMatch(/Available: none/);
	});

	it("never advertises `none` as a type once the last agent vanishes mid-session", async () => {
		const [agent] = tools(["scout"]);
		unlinkSync(join(cwd, ".pi", "agents", "scout.md"));
		const result = await execute(agent, { subagent_type: "none", description: "x", prompt: "y" });

		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("No nested agent types are available");
		expect(result.content[0].text).not.toMatch(/Allowed: none/);
	});
});

describe("child-safe nested Agent tools", () => {
	it("allows any enabled agent when allowed_subagents is omitted", async () => {
		const [agent] = tools();
		const result = await execute(agent, {
			subagent_type: "reviewer",
			description: "review evidence",
			prompt: "Review it",
		});

		expect(result.isError).toBe(false);
		expect(spawnAndWait).toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			"reviewer",
			"Review it",
			expect.objectContaining({
				depth: 2,
				parentAgentId: "parent-1",
				maxSubagentDepth: 2,
				configCwd: cwd,
			}),
		);
	});

	it("keeps agent discovery rooted in inherited config, not the working directory", async () => {
		const workCwd = makeTestTempDir("nested-tools-work-", onTestFinished);
		const workAgentDir = join(workCwd, ".pi", "agents");
		mkdirSync(workAgentDir, { recursive: true });
		writeFileSync(join(workAgentDir, "intruder.md"), "---\ndescription: intruder\n---\nintruder\n");

		const [agent] = tools();
		const result = await execute(
			agent,
			{
				subagent_type: "intruder",
				description: "untrusted agent",
				prompt: "Do work",
			},
			workCwd,
		);

		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("Unknown or disabled");
		expect(spawnAndWait).not.toHaveBeenCalled();
	});

	it("hides project agent files from the nested registry when the parent's project is untrusted", async () => {
		const [agent] = tools("all", 1, 2, cwd, false);
		expect(
			(agent!.parameters as unknown as { properties: { subagent_type: { description: string } } }).properties
				.subagent_type.description,
		).not.toContain("scout");

		const result = await execute(agent, { subagent_type: "scout", description: "scout it", prompt: "Go" });

		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("Unknown or disabled");
		expect(spawnAndWait).not.toHaveBeenCalled();
	});

	it("offers project agent files when the parent's project is trusted", () => {
		const [agent] = tools("all", 1, 2, cwd, true);
		expect(
			(agent!.parameters as unknown as { properties: { subagent_type: { description: string } } }).properties
				.subagent_type.description,
		).toContain("scout");
	});

	it("decides on the captured parent trust, not on the session state", async () => {
		// Session state is process-wide and may say anything; the child's own
		// decision was made once, by the runner, and travels with its tools.
		setProjectTrusted(false);
		try {
			const [agent] = tools("all", 1, 2, cwd, true);
			const result = await execute(agent, { subagent_type: "scout", description: "scout it", prompt: "Go" });
			expect(result.isError).toBe(false);
		} finally {
			resetPackageState();
		}
	});

	it("hands its config root's trust to the child it spawns, paired with the root", async () => {
		for (const trusted of [true, false]) {
			spawnAndWait.mockClear();
			const [agent] = tools("all", 1, 2, cwd, trusted);
			// An untrusted root hides `scout`, so use a built-in-free path: spawn only when visible.
			const result = await execute(agent, { subagent_type: "scout", description: "scout it", prompt: "Go" });
			if (trusted) {
				expect(result.isError).toBe(false);
				expect(spawnAndWait.mock.lastCall![4]).toMatchObject({ configCwd: cwd, configProjectTrusted: true });
			} else {
				expect(spawnAndWait).not.toHaveBeenCalled();
			}
		}
	});

	it("enforces a narrow allowlist", async () => {
		const [limited] = tools(["scout"]);
		const denied = await execute(limited, {
			subagent_type: "reviewer",
			description: "review evidence",
			prompt: "Review it",
		});
		expect(denied.isError).toBe(true);
		expect(denied.content[0].text).toContain("not allowed");
		expect(spawnAndWait).not.toHaveBeenCalled();

		const allowed = await execute(limited, {
			subagent_type: "scout",
			description: "find files",
			prompt: "Find them",
		});
		expect(allowed.isError).toBe(false);
		expect(spawnAndWait).toHaveBeenCalledTimes(1);
	});

	it("resolves nested types without touching the process-global registry", async () => {
		// A worktree-isolated parent hands its own config root down. Resolving from
		// it must not swap the registry the main session and every other agent read.
		const otherCwd = makeTestTempDir("nested-tools-config-", onTestFinished);
		const otherAgentDir = join(otherCwd, ".pi", "agents");
		mkdirSync(otherAgentDir, { recursive: true });
		writeFileSync(join(otherAgentDir, "branch-only.md"), "---\ndescription: branch-only\n---\nbranch-only\n");
		const before = getAvailableTypes();

		const [agent] = tools("all", 1, 2, otherCwd);
		const result = await execute(agent, {
			subagent_type: "branch-only",
			description: "branch agent",
			prompt: "Do work",
		});

		// Resolved from the inherited root...
		expect(result.isError).toBe(false);
		// ...without leaking it into the shared registry.
		expect(getAvailableTypes()).toEqual(before);
		expect(getAvailableTypes()).not.toContain("branch-only");
	});

	it("applies the scopeModels allowlist to a caller-supplied model", async () => {
		writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ enabledModels: ["anthropic/allowed"] }));
		setScopeModelsEnabled(true);
		const roster = new AgentRoster(() => []);
		const overrides = new OverridePolicy(true, undefined, roster);
		overrides.bind({ ...ctx(), sessionManager: { getSessionId: () => "root" } });
		manager = { ...manager, overrides };
		const [agent] = tools();

		const blocked = await execute(agent, {
			subagent_type: "scout",
			description: "find files",
			prompt: "Find them",
			model: "anthropic/blocked",
		});
		expect(blocked.isError).toBe(true);
		expect(blocked.content[0].text).toContain("Model not in scope");
		expect(roster.audit("root")).toMatchObject([
			{
				caller: expect.stringMatching(/^agent\//),
				data: { source: "param", effective: "unknown", outcome: "selection failed", reason: "model not in scope" },
			},
		]);
		expect(spawnAndWait).not.toHaveBeenCalled();

		manager = { ...manager, overrides: undefined };
		const inScope = await execute(tools()[0], {
			subagent_type: "scout",
			description: "find files",
			prompt: "Find them",
			model: "anthropic/allowed",
		});
		expect(inScope.isError).toBe(false);
	});

	it("queues a steer for an owned child whose session is not ready yet", async () => {
		const [, , steer] = tools();
		const record: Record<string, unknown> = {
			id: "child-1",
			status: "running",
			parentAgentId: "parent-1",
		};
		records.set("child-1", record);

		const result = await execute(steer, { agent_id: "child-1", message: "focus on tests" });

		expect(result.isError).toBe(false);
		expect(record.pendingSteers).toEqual(["focus on tests"]);
	});

	it("appends to the steers already queued for a child without a session", async () => {
		const [, , steer] = tools();
		const record: Record<string, unknown> = {
			id: "child-1",
			status: "running",
			parentAgentId: "parent-1",
			pendingSteers: ["first"],
		};
		records.set("child-1", record);

		await execute(steer, { agent_id: "child-1", message: "second" });

		expect(record.pendingSteers).toEqual(["first", "second"]);
	});

	// #442 made the top-level steer_subagent resume a finished agent; the nested
	// tool keeps its own contract, where a finished child resumes through Agent.
	it("still refuses to steer its own finished child", async () => {
		const [, , steer] = tools();
		const sessionSteer = vi.fn();
		records.set("child-1", {
			id: "child-1",
			status: "completed",
			result: "done",
			parentAgentId: "parent-1",
			session: { steer: sessionSteer },
		});

		const result = await execute(steer, { agent_id: "child-1", message: "more" });

		expect(result.isError).toBe(true);
		expect(sessionSteer).not.toHaveBeenCalled();
		expect(manager.resume).not.toHaveBeenCalled();
	});

	it("blocks delegation at the inherited depth cap", async () => {
		const [agent] = tools("all", 2, 2);
		const result = await execute(agent, {
			subagent_type: "scout",
			description: "find files",
			prompt: "Find them",
		});

		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("depth=2, max=2");
		expect(spawnAndWait).not.toHaveBeenCalled();
	});

	it("rejects unknown or disabled nested agent types instead of falling back", async () => {
		writeAgent("disabled", "enabled: false\n");
		registerAgents(loadCustomAgents(cwd));
		const [agent] = tools();

		for (const subagentType of ["missing", "disabled"]) {
			const result = await execute(agent, {
				subagent_type: subagentType,
				description: "invalid agent",
				prompt: "Do work",
			});
			expect(result.isError).toBe(true);
			expect(result.content[0].text).toContain("Unknown or disabled");
		}
	});

	it("launches a background child owned by this parent, with its transcript, and returns at once (#1490)", async () => {
		records.set("parent-1", { id: "parent-1", status: "running", rootSessionId: "root-session" });
		spawn.mockImplementation((_pi, _ctx, type, _prompt, options) => {
			records.set("child-1", { id: "child-1", type, status: "running", parentAgentId: options.parentAgentId });
			options.onPrepare?.("child-1");
			return "child-1";
		});
		const cwdRoot = join(transcriptRoot(), encodeCwd(cwd));
		onTestFinished(() => rmSync(cwdRoot, { recursive: true, force: true }));
		const [agent] = tools(["scout"]);
		const launched = await execute(agent, {
			subagent_type: "scout",
			description: "find files",
			prompt: "Find them",
			run_in_background: true,
		});

		expect(launched.isError).toBe(false);
		const outputFile = records.get("child-1").outputFile;
		expect(outputFile).toContain(join("root-session", "tasks", "child-1.output"));
		expect(launched.content[0].text).toContain("Agent started in background.\nAgent ID: child-1\n");
		expect(launched.content[0].text).toContain(`Output file: ${outputFile}\n`);
		expect(launched.content[0].text).toContain("You will be notified when it completes");
		expect(launched.details).toMatchObject({ agentId: "child-1", outputFile });
		expect(spawnAndWait).not.toHaveBeenCalled();
		expect(spawn.mock.calls[0]![2]).toBe("scout");
		// Detached from this tool call: no signal, so ending the call cannot stop the child.
		expect(spawn.mock.calls[0]![4]).toMatchObject({ isBackground: true, parentAgentId: "parent-1", depth: 2 });
		expect(spawn.mock.calls[0]![4].signal).toBeUndefined();
		expect(manager.awaitStartup).toHaveBeenCalledWith("child-1");
	});

	it("says a background child is queued, and omits a transcript it does not have", async () => {
		spawn.mockImplementation((_pi, _ctx, type, _prompt, options) => {
			records.set("child-1", { id: "child-1", type, status: "queued", parentAgentId: options.parentAgentId });
			return "child-1";
		});
		const [agent] = tools(["scout"]);
		const launched = await execute(agent, {
			subagent_type: "scout",
			description: "later",
			prompt: "Go",
			run_in_background: true,
		});
		expect(launched.content[0].text).toContain("Agent queued in background.\nAgent ID: child-1\nType: scout\n");
		expect(launched.content[0].text).not.toContain("Output file");
		expect(launched.details).toEqual({ agentId: "child-1" });
	});

	it("reports a background child whose record is already gone, and a background resume the manager refuses", async () => {
		spawn.mockImplementation(() => "vanished");
		const [agent] = tools(["scout"]);
		const launched = await execute(agent, {
			subagent_type: "scout",
			description: "gone",
			prompt: "Go",
			run_in_background: true,
		});
		expect(launched).toMatchObject({ isError: true, content: [{ text: "Nested agent vanished did not start." }] });

		records.set("child-2", {
			id: "child-2",
			type: "scout",
			status: "completed",
			parentAgentId: "parent-1",
			session: {},
		});
		vi.mocked(manager.resume).mockResolvedValueOnce(undefined);
		const resumed = await execute(agent, {
			resume: "child-2",
			subagent_type: "scout",
			description: "again",
			prompt: "Again",
			run_in_background: true,
		});
		expect(resumed).toMatchObject({ isError: true, content: [{ text: 'Failed to resume nested agent "child-2".' }] });
		// No transcript to extend, so nothing is streamed on start.
		const [, , , options] = vi.mocked(manager.resume).mock.calls[0]!;
		options?.onStarted?.();
		expect(records.get("child-2").outputCleanup).toBeUndefined();
	});

	it("reports a background startup failure as a tool error", async () => {
		vi.mocked(manager.awaitStartup).mockRejectedValueOnce(new Error("worktree copy failed"));
		const [agent] = tools(["scout"]);
		const launched = await execute(agent, {
			subagent_type: "scout",
			description: "find files",
			prompt: "Find them",
			run_in_background: true,
		});
		expect(launched).toMatchObject({ isError: true, content: [{ text: "worktree copy failed" }] });
	});

	it("keeps a Plan-mode parent foreground-only and never spawns (#1490)", async () => {
		records.set("parent-1", { id: "parent-1", status: "running", planGate: { policy: { mode: "plan" } } });
		const [agent] = tools(["scout"]);
		for (const params of [
			{ subagent_type: "scout", description: "find files", prompt: "Find them", run_in_background: true },
			{ resume: "child-1", subagent_type: "scout", description: "again", prompt: "Again", run_in_background: true },
		]) {
			const launched = await execute(agent, params);
			expect(launched.isError).toBe(true);
			expect(launched.content[0].text).toBe(NESTED_BACKGROUND_ERROR);
			expect(launched.content[0].text).toContain("Plan mode");
		}
		expect(spawn).not.toHaveBeenCalled();
		expect(spawnAndWait).not.toHaveBeenCalled();
		expect(manager.resume).not.toHaveBeenCalled();
	});

	it("keeps the depth cap for background launches", async () => {
		const [agent] = tools(["scout"], 2, 2);
		const launched = await execute(agent, {
			subagent_type: "scout",
			description: "too deep",
			prompt: "Go",
			run_in_background: true,
		});
		expect(launched.isError).toBe(true);
		expect(launched.content[0].text).toContain("Nested subagent call blocked (depth=2, max=2)");
		expect(spawn).not.toHaveBeenCalled();
	});

	it("resumes a finished child in the background, streaming the new turns to its transcript", async () => {
		const session = { messages: [] as unknown[], subscribe: vi.fn(() => () => {}) };
		records.set("child-1", {
			id: "child-1",
			type: "scout",
			status: "completed",
			parentAgentId: "parent-1",
			outputFile: join(cwd, "child-1.output"),
			session,
		});
		vi.mocked(manager.resume).mockImplementation(async (id, _prompt, _signal, options) => {
			const record = records.get(id);
			record.status = "running";
			(options as { onStarted?: () => void }).onStarted?.();
			return record;
		});
		const [agent] = tools(["scout"]);
		const resumed = await execute(agent, {
			resume: "child-1",
			subagent_type: "scout",
			description: "again",
			prompt: "Again",
			run_in_background: true,
		});

		expect(resumed.isError).toBe(false);
		expect(resumed.content[0].text).toContain("Agent resumed in background.\nAgent ID: child-1\n");
		expect(resumed.content[0].text).toContain(`Output file: ${join(cwd, "child-1.output")}\n`);
		const [, , signal, options] = vi.mocked(manager.resume).mock.calls[0]!;
		expect(signal).toBeUndefined();
		expect(options).toMatchObject({ isBackground: true });
		expect(session.subscribe).toHaveBeenCalledTimes(1);
		expect(records.get("child-1").outputCleanup).toEqual(expect.any(Function));
	});

	it("does not consume a terminal child until its result is finalized", async () => {
		const [, getResult] = tools();
		let finish!: () => void;
		const result = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const record = {
			id: "finishing",
			status: "completed",
			result: "partial",
			parentAgentId: "parent-1",
			resultFinalizing: true,
			resultConsumed: false,
			promise: result,
		};
		records.set(record.id, record);
		const peek = await execute(getResult, { agent_id: record.id });
		expect(peek.content[0].text).toContain("finalizing its result");
		expect(record.resultConsumed).toBe(false);
		const wait = execute(getResult, { agent_id: record.id, wait: true });
		record.result = "final result";
		record.resultFinalizing = false;
		finish();
		expect((await wait).content[0].text).toContain("final result");
		expect(record.resultConsumed).toBe(true);
	});

	it.each(["running", "queued"])("keeps a %s child pending during finalization", async (status) => {
		const [, getResult] = tools();
		records.set("pending", { id: "pending", status, parentAgentId: "parent-1", resultFinalizing: true });
		expect((await execute(getResult, { agent_id: "pending" })).content[0].text).toContain(status);
		expect(records.get("pending").resultConsumed).not.toBe(true);
	});

	it("marks a settled child read when get_subagent_result returns it, so no wake repeats it", async () => {
		records.set("done", { id: "done", status: "completed", result: "r", parentAgentId: "parent-1" });
		records.set("busy", { id: "busy", status: "running", parentAgentId: "parent-1" });
		const [, getResult] = tools();
		await execute(getResult, { agent_id: "done" });
		await execute(getResult, { agent_id: "busy" });
		expect(records.get("done").resultConsumed).toBe(true);
		expect(records.get("busy").resultConsumed).toBeUndefined();
	});

	it("runs an explicit run_in_background: false, and a background-by-config agent, in the foreground", async () => {
		writeAgent("bg", "run_in_background: true\n");
		registerAgents(loadCustomAgents(cwd));
		const [agent] = tools(["scout", "bg"]);
		for (const [type, extra] of [
			["scout", { run_in_background: false }],
			["bg", {}],
		] as const) {
			spawnAndWait.mockClear();
			await execute(agent, { subagent_type: type, description: "fg", prompt: "Go", ...extra });
			expect(spawnAndWait).toHaveBeenCalledTimes(1);
		}
		expect(spawn).not.toHaveBeenCalled();
	});

	it("ownership-scopes result, resume, steer and stop through one id or run id lookup", async () => {
		const [agent, getResult, steer] = tools(["scout"]);
		records.set("child-1", { id: "child-1", status: "running", result: "mine", parentAgentId: "parent-1" });

		const own = await execute(getResult, { agent_id: "child-1" });
		expect(own.isError).toBe(false);

		records.set("foreign", {
			id: "foreign",
			status: "running",
			result: "secret",
			parentAgentId: "other",
			session: { steer: vi.fn() },
		});
		expect((await execute(getResult, { agent_id: "foreign" })).isError).toBe(true);
		expect((await execute(steer, { agent_id: "foreign", message: "stop" })).isError).toBe(true);
		const resumeForeign = (id: string) =>
			execute(agent, { resume: id, subagent_type: "scout", description: "resume foreign", prompt: "Continue" });
		expect(await resumeForeign("foreign")).toMatchObject({
			isError: true,
			content: [{ text: 'Nested agent not found or not owned by this parent: "foreign".' }],
		});
		records.set("foreign-finished", {
			id: "foreign-finished",
			runId: "run-foreign-finished",
			type: "scout",
			status: "completed",
			parentAgentId: "other",
			session: {},
		});
		for (const id of ["foreign-finished", "run-foreign-finished"]) {
			expect(await resumeForeign(id)).toMatchObject({
				isError: true,
				content: [{ text: `Nested agent not found or not owned by this parent: "${id}".` }],
			});
		}
		expect(manager.resume).not.toHaveBeenCalled();
		// One lookup (#1204): `@` and spaces ignored, an owned child's run id answers, and an
		// exact id or run id that is not this parent's own is refused like a miss.
		const stop = tools(["scout"])[3]!;
		const childSteer = vi.fn();
		Object.assign(records.get("child-1"), { type: "scout", runId: "run-1", session: { steer: childSteer } });
		records.get("foreign").runId = "run-foreign";
		records.set("top", { id: "top", status: "running", runId: "run-top", session: { steer: vi.fn() } });
		expect((await execute(getResult, { agent_id: " @child-1 " })).isError).toBe(false);
		expect((await execute(getResult, { agent_id: "run-1" })).content[0].text).toBe(own.content[0].text);
		for (const id of ["run-foreign", "top", "run-top"]) {
			expect((await execute(getResult, { agent_id: id })).content[0].text).toBe(
				`Nested agent not found or not owned by this parent: "${id}".`,
			);
			expect((await execute(steer, { agent_id: id, message: "x" })).isError).toBe(true);
			expect((await execute(stop, { agent_id: id })).isError).toBe(true);
		}
		expect(await execute(steer, { agent_id: "@run-1", message: "focus" })).toMatchObject({ isError: false });
		expect(childSteer).toHaveBeenCalledWith("focus");
		expect(await execute(stop, { agent_id: "run-1" })).toMatchObject({ isError: false });
		expect(vi.mocked(manager.abort).mock.calls).toEqual([["child-1", "parent"]]);
		const resume = (id: string) =>
			execute(agent, { resume: id, subagent_type: "scout", description: "again", prompt: "Again" });
		await resume(" run-1 ");
		expect(vi.mocked(manager.resume).mock.calls).toEqual([["child-1", "Again", undefined, expect.anything()]]);
		// A finished child with no session left is refused before the manager is asked.
		records.set("bare", { id: "bare", status: "completed", parentAgentId: "parent-1" });
		expect((await resume("bare")).content[0].text).toBe('Failed to resume nested agent "bare".');
		expect(manager.resume).toHaveBeenCalledTimes(1);
	});

	it("checks ownership of the successor after forwarding an old id", async () => {
		const [agent, getResult] = tools(["scout"]);
		records.set("mine", { id: "mine", type: "scout", status: "completed", parentAgentId: "parent-1", result: "mine" });
		records.set("foreign", { id: "foreign", type: "scout", status: "completed", parentAgentId: "other", session: {} });
		manager.latestId = (id) => ({ "old-owned": "mine", "old-foreign": "foreign" })[id] ?? id;
		expect((await execute(getResult, { agent_id: "old-owned" })).content[0].text).toContain("mine");
		expect(
			await execute(agent, {
				resume: "old-foreign",
				subagent_type: "scout",
				description: "resume",
				prompt: "Continue",
			}),
		).toMatchObject({
			isError: true,
			content: [{ text: 'Nested agent not found or not owned by this parent: "old-foreign".' }],
		});
		expect(manager.resume).not.toHaveBeenCalled();
	});

	// #443 — a nested parent may stop its own running or queued child, never a
	// sibling's, and never one that already finished.
	it("stops its own running or queued child, and refuses a sibling's or a finished one", async () => {
		const stop = tools().find((tool) => tool.name === "stop_subagent")!;
		records.set("mine", { id: "mine", status: "running", parentAgentId: "parent-1" });
		records.set("waiting", { id: "waiting", status: "queued", parentAgentId: "parent-1" });
		records.set("foreign", { id: "foreign", status: "running", parentAgentId: "other" });
		records.set("done", { id: "done", status: "completed", parentAgentId: "parent-1" });

		for (const id of ["mine", "waiting"]) {
			const result = await execute(stop, { agent_id: id });
			expect(result).toMatchObject({ isError: false, content: [{ text: `Nested agent ${id} stopped.` }] });
			expect(records.get(id)).toMatchObject({ status: "stopped", stoppedBy: "parent" });
		}
		for (const id of ["foreign", "done", "missing"]) {
			const result = await execute(stop, { agent_id: id });
			expect(result).toMatchObject({
				isError: true,
				content: [{ text: `Running nested agent not found or not owned by this parent: "${id}".` }],
			});
		}
		expect(vi.mocked(manager.abort).mock.calls).toEqual([
			["mine", "parent"],
			["waiting", "parent"],
		]);
		expect(records.get("foreign").status).toBe("running");
	});

	it("words a parent-stopped child as the parent's stop, not the user's", async () => {
		const [, getResult] = tools();
		records.set("mine", {
			id: "mine",
			status: "stopped",
			stoppedBy: "parent",
			result: "partial",
			parentAgentId: "parent-1",
		});

		const text = (await execute(getResult, { agent_id: "mine" })).content[0].text;

		expect(text).toContain("stopped by the parent with stop_subagent before completion");
		expect(text).not.toContain("STOPPED BY THE USER");
	});

	it.each([
		[40, 12],
		[3, 3],
	])("resumes nested Explore with requested cap %i at cap %i", async (requested, cap) => {
		const [agent] = tools(["Explore"]);
		await execute(agent, { subagent_type: "Explore", description: "find files", prompt: "Find them" });

		await execute(agent, {
			resume: "child-1",
			subagent_type: "Explore",
			description: "continue",
			prompt: "Continue",
			max_turns: requested,
		});

		expect(manager.resume).toHaveBeenCalledWith(
			"child-1",
			"Continue",
			undefined,
			expect.objectContaining({ maxTurns: cap }),
		);
	});

	it.each([
		{ type: "Explore", requested: undefined, cap: 3 },
		{ type: "Explore", requested: 0, cap: 12 },
		{ type: "scout", requested: 0, cap: 0 },
	])(
		"resumes nested $type spawned at 3 with requested cap $requested at cap $cap",
		async ({ type, requested, cap }) => {
			const [agent] = tools([type]);
			await execute(agent, {
				subagent_type: type,
				description: "find files",
				prompt: "Find them",
				max_turns: 3,
			});
			records.get("child-1")!.invocation = { maxTurns: 3 };

			await execute(agent, {
				resume: "child-1",
				subagent_type: type,
				description: "continue",
				prompt: "Continue",
				...(requested === undefined ? {} : { max_turns: requested }),
			});

			expect(manager.resume).toHaveBeenCalledWith(
				"child-1",
				"Continue",
				undefined,
				expect.objectContaining({ maxTurns: cap }),
			);
		},
	);

	it("refuses to resume a child that is still running, naming why", async () => {
		const [agent] = tools(["scout"]);
		await execute(agent, { subagent_type: "scout", description: "find files", prompt: "Find them" });
		manager.getRecord("child-1")!.status = "running";

		const result = await execute(agent, {
			resume: "child-1",
			subagent_type: "scout",
			description: "again",
			prompt: "Again",
		});

		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("is still running");
		expect(manager.resume).not.toHaveBeenCalled();
	});

	it("waits for a queued owned child to start and settle", async () => {
		const [, getResult] = tools();
		const record = {
			id: "queued-child",
			status: "queued",
			parentAgentId: "parent-1",
			promise: undefined as Promise<unknown> | undefined,
			result: undefined as string | undefined,
		};
		records.set(record.id, record);
		setTimeout(() => {
			record.status = "running";
			record.promise = Promise.resolve().then(() => {
				record.status = "completed";
				record.result = "queued done";
			});
		}, 10);

		const result = await execute(getResult, { agent_id: record.id, wait: true });

		expect(result.content[0].text).toBe("queued done");
	});

	it("returns the child's current state when a queued child starts with no promise to await", async () => {
		const [, getResult] = tools();
		const record = { id: "queued-child", status: "queued", parentAgentId: "parent-1" };
		records.set(record.id, record);
		setTimeout(() => {
			record.status = "running";
		}, 10);

		const result = await execute(getResult, { agent_id: record.id, wait: true });

		expect(result.content[0].text).toBe("Agent queued-child is running.");
	});

	it("aborts a nested result wait without aborting the owned child", async () => {
		const [, getResult] = tools();
		let settleChild: (() => void) | undefined;
		const record = {
			id: "running-child",
			status: "running",
			parentAgentId: "parent-1",
			promise: new Promise<void>((resolve) => {
				settleChild = resolve;
			}),
		};
		records.set(record.id, record);

		const controller = new AbortController();
		const outcome = getResult!
			.execute("call-abort", { agent_id: record.id, wait: true }, controller.signal, undefined, ctx())
			.then(
				() => "resolved",
				(e: unknown) => (e instanceof Error ? e.name : String(e)),
			);

		controller.abort();
		const settled = await Promise.race([outcome, new Promise((r) => setTimeout(() => r("timed-out"), 100))]);

		expect(settled).toBe("AbortError");
		// The wait was cancelled but the child was never aborted or consumed.
		expect(record.status).toBe("running");
		settleChild?.();
	});

	it("still rejects unknown types when the project configures a fallback", async () => {
		// The contract nested delegation documents is "rejected rather than falling
		// back" — a top-level fallback must not hand a nested caller an agent its
		// allowlist never named.
		setFallbackSubagent("scout");
		try {
			const [agent] = tools(["scout"]);
			const result = await execute(agent, {
				subagent_type: "definitely-missing",
				description: "typo",
				prompt: "Do work",
			});

			expect(result.isError).toBe(true);
			expect(result.content[0].text).toContain("Unknown or disabled nested agent type");
			expect(spawnAndWait).not.toHaveBeenCalled();
		} finally {
			setFallbackSubagent(undefined);
		}
	});

	it("hands the branch cap down to the child it spawns", async () => {
		const [agent] = tools("all", 1, 3);
		const result = await execute(agent, {
			subagent_type: "scout",
			description: "child",
			prompt: "Do work",
		});

		expect(result.isError).toBe(false);
		expect(spawnAndWait).toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			"scout",
			"Do work",
			expect.objectContaining({ depth: 2, maxSubagentDepth: 3, onPrepare: expect.any(Function) }),
		);
	});

	it("flags a truncated child run instead of passing partial output off as complete", async () => {
		spawnAndWait.mockImplementation(async () => ({
			id: "child-1",
			record: { id: "child-1", status: "steered", result: "half an answer", parentAgentId: "parent-1" },
		}));
		const [agent] = tools();
		const result = await execute(agent, {
			subagent_type: "scout",
			description: "truncated",
			prompt: "Do work",
		});

		expect(result.isError).toBe(false);
		// Foreground: the whole output is inline and no id came back, so the note
		// must not invite a get_subagent_result call the parent cannot make (#174).
		expect(result.content[0].text).toContain("everything the agent produced is above");
		expect(result.content[0].text).not.toContain("output is partial");
		// The warning leads, so it can't read as part of the child's own answer.
		expect(result.content[0].text.indexOf("half an answer")).toBeGreaterThan(0);
	});

	it("uses the fetchable wording when the parent polls a background child by id", async () => {
		records.set("child-1", {
			id: "child-1",
			status: "aborted",
			result: "partial work",
			parentAgentId: "parent-1",
		});
		const [, getResult] = tools();
		const result = await execute(getResult, { agent_id: "child-1" });

		// Here the parent does hold a valid id, so the background wording applies.
		expect(result.content[0].text).toContain("output may be incomplete");
		expect(result.content[0].text).not.toContain("everything the agent produced is above");
	});

	it("keeps a failed child's partial output alongside the error", async () => {
		spawnAndWait.mockImplementation(async () => ({
			id: "child-1",
			record: {
				id: "child-1",
				status: "error",
				error: "provider exploded",
				result: "got this far",
				parentAgentId: "parent-1",
			},
		}));
		const [agent] = tools();
		const result = await execute(agent, {
			subagent_type: "scout",
			description: "failing",
			prompt: "Do work",
		});

		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("provider exploded");
		expect(result.content[0].text).toContain("got this far");
	});

	it("reports a failed child that carries no error text as an unknown error", async () => {
		spawnAndWait.mockImplementation(async () => ({
			id: "child-1",
			record: { id: "child-1", status: "error", parentAgentId: "parent-1" },
		}));
		const [agent] = tools();
		const result = await execute(agent, { subagent_type: "scout", description: "failing", prompt: "Do work" });

		expect(result.isError).toBe(true);
		expect(result.content[0].text).toBe("Agent failed: unknown error");
	});

	it("falls back from a blank result to the error text, then to `No output.`", async () => {
		const [, getResult] = tools();
		records.set("with-error", {
			id: "with-error",
			status: "completed",
			result: "  ",
			error: " late failure ",
			parentAgentId: "parent-1",
		});
		records.set("empty", { id: "empty", status: "completed", result: "", parentAgentId: "parent-1" });

		expect((await execute(getResult, { agent_id: "with-error" })).content[0].text).toBe("late failure");
		expect((await execute(getResult, { agent_id: "empty" })).content[0].text).toBe("No output.");
	});

	it("streams a blocking resume into the child's transcript and returns its path", async () => {
		const outputFile = join(cwd, "child-1.output");
		writeFileSync(outputFile, "");
		const listeners: Array<(event: { type: string }) => void> = [];
		const session = {
			messages: [{ role: "user", content: "first" }] as unknown[],
			subscribe: vi.fn((fn: (event: { type: string }) => void) => {
				listeners.push(fn);
				return () => listeners.splice(listeners.indexOf(fn), 1);
			}),
		};
		records.set("child-1", {
			id: "child-1",
			type: "scout",
			status: "completed",
			parentAgentId: "parent-1",
			outputFile,
			session,
		});
		vi.mocked(manager.resume).mockImplementation(async (id) => {
			session.messages.push({ role: "user", content: "Again" }, { role: "assistant", content: [] });
			return { ...records.get(id), status: "completed", result: "second answer" };
		});
		const [agent] = tools(["scout"]);
		const result = await execute(agent, {
			resume: "child-1",
			subagent_type: "scout",
			description: "d",
			prompt: "Again",
		});

		expect(result.content[0].text).toBe(`Output file: ${outputFile}\n\nsecond answer`);
		// Only this run's turns are appended, and the stream is closed once the call returns.
		const lines = readFileSync(outputFile, "utf-8").trim().split("\n");
		expect(lines.map((l) => JSON.parse(l).type)).toEqual(["user", "assistant"]);
		expect(listeners).toHaveLength(0);
	});

	it("returns the resumed child's outcome when the manager resumes it", async () => {
		const [agent] = tools(["scout"]);
		await execute(agent, { subagent_type: "scout", description: "find files", prompt: "Find them" });
		(manager.resume as ReturnType<typeof vi.fn>).mockResolvedValue({
			id: "child-1",
			type: "scout",
			status: "completed",
			result: "resumed answer",
			parentAgentId: "parent-1",
		});

		const result = await execute(agent, {
			resume: "child-1",
			subagent_type: "scout",
			description: "continue",
			prompt: "Continue",
		});

		expect(result.isError).toBe(false);
		expect(result.content[0].text).toBe("resumed answer");
	});

	it("tolerates an ancestor record that is gone when folding in spend", async () => {
		// The parent record was removed (e.g. cleaned up) while its child is still reporting turns.
		spawnAndWait.mockImplementation(async (_pi, _ctx, _type, _prompt, options) => {
			options.onAssistantUsage?.({ input: 1, output: 1, cacheWrite: 0 });
			return { id: "child-1", record: { id: "child-1", status: "completed", result: "ok", parentAgentId: "parent-1" } };
		});
		const [agent] = tools();

		const result = await execute(agent, { subagent_type: "scout", description: "orphan", prompt: "Do work" });

		expect(result.isError).toBe(false);
		expect(result.content[0].text).toBe("ok");
	});

	it("skips transcript wiring for a child the manager has no record of, and for a session seen before its id", async () => {
		records.set("parent-1", { id: "parent-1", status: "running", rootSessionId: "root-session" });
		spawnAndWait.mockImplementation(async (_pi, _ctx, _type, _prompt, options) => {
			options.onSessionCreated?.({ subscribe: vi.fn() });
			options.onPrepare?.("ghost");
			return { id: "child-1", record: { id: "child-1", status: "completed", result: "ok", parentAgentId: "parent-1" } };
		});
		const [agent] = tools();

		const result = await execute(agent, { subagent_type: "scout", description: "ghost", prompt: "Do work" });

		expect(result.isError).toBe(false);
		expect(records.has("ghost")).toBe(false);
	});

	it("attributes a nested child's token spend to the owning parent", async () => {
		const parent = { id: "parent-1", status: "running", lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 } };
		records.set("parent-1", parent);
		spawnAndWait.mockImplementation(async (_pi, _ctx, _type, _prompt, options) => {
			options.onAssistantUsage?.({ input: 100, output: 20, cacheWrite: 5 });
			return { id: "child-1", record: { id: "child-1", status: "completed", result: "ok", parentAgentId: "parent-1" } };
		});

		const [agent] = tools();
		await execute(agent, {
			subagent_type: "scout",
			description: "spender",
			prompt: "Do work",
		});

		expect(parent.lifetimeUsage).toEqual({ input: 100, output: 20, cacheWrite: 5, pricedCalls: 1 });
	});

	it("attributes spend up the whole ancestor chain, not just one level", async () => {
		// A spawn callback fires only for that child's own turns, so a deeper
		// descendant would otherwise never reach the one record anyone can see.
		const top = { id: "top", status: "running", lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 } };
		const middle = {
			id: "parent-1",
			status: "running",
			parentAgentId: "top",
			lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
		};
		records.set("top", top);
		records.set("parent-1", middle);
		spawnAndWait.mockImplementation(async (_pi, _ctx, _type, _prompt, options) => {
			options.onAssistantUsage?.({ input: 7, output: 3, cacheWrite: 1 });
			return { id: "child-1", record: { id: "child-1", status: "completed", result: "ok", parentAgentId: "parent-1" } };
		});

		const [agent] = tools();
		await execute(agent, {
			subagent_type: "scout",
			description: "deep spender",
			prompt: "Do work",
		});

		expect(middle.lifetimeUsage).toEqual({ input: 7, output: 3, cacheWrite: 1, pricedCalls: 1 });
		expect(top.lifetimeUsage).toEqual({ input: 7, output: 3, cacheWrite: 1, pricedCalls: 1 });
	});

	it("files a nested transcript under the root session and returns its path, honoring output_transcript", async () => {
		records.set("parent-1", { id: "parent-1", status: "running", rootSessionId: "root-session" });
		spawnAndWait.mockImplementation(async (_pi, _ctx, type, _prompt, options) => {
			const record = { id: "child-1", type, status: "completed", result: "done", parentAgentId: options.parentAgentId };
			records.set("child-1", record);
			options.onPrepare?.("child-1");
			return { id: "child-1", record };
		});

		// Real path construction (not mocked here), so clean up what it writes.
		const cwdRoot = join(transcriptRoot(), encodeCwd(cwd));
		try {
			const [agent] = tools();
			const traced = await execute(agent, { subagent_type: "scout", description: "traced", prompt: "Do work" });
			const outputFile = records.get("child-1").outputFile;
			expect(outputFile).toContain(join("root-session", "tasks", "child-1.output"));
			// A blocking call hands back the child transcript path ahead of the child's text.
			expect(traced.content[0].text).toBe(`Output file: ${outputFile}\n\ndone`);
			expect(traced.details).toEqual({ outputFile });

			// The child's own frontmatter still wins, and the result says why there is no path.
			writeAgent("quiet", "output_transcript: false\n");
			registerAgents(loadCustomAgents(cwd));
			records.delete("child-1");
			const quiet = await execute(agent, { subagent_type: "quiet", description: "untraced", prompt: "Do work" });
			expect(records.get("child-1").outputFile).toBeUndefined();
			expect(quiet.content[0].text).toBe(`${NO_TRANSCRIPT_LINE}\n\ndone`);
			const child = records.get("child-1")!;
			child.session = { messages: [] };
			vi.mocked(manager.resume).mockResolvedValue(child);
			const resumed = await execute(agent, {
				resume: "child-1",
				subagent_type: "quiet",
				description: "continue",
				prompt: "Continue",
			});
			expect(resumed.content[0].text).toBe(`${NO_TRANSCRIPT_LINE}\n\ndone`);
		} finally {
			rmSync(cwdRoot, { recursive: true, force: true });
		}
	});

	it("forwards the execution context to the manager unmodified", async () => {
		// Each AgentSession builds its own ExtensionRunner, so the ctx handed to
		// execute is the CHILD's — capturing one at tool-build time instead would
		// silently misroute the grandchild's cwd, conversation, and model.
		const [agent] = tools();
		const executionCtx = ctx();
		await agent!.execute(
			"call-1",
			{
				subagent_type: "scout",
				description: "ctx check",
				prompt: "Do work",
			} as any,
			undefined,
			undefined,
			executionCtx,
		);

		expect(spawnAndWait.mock.calls[0]![1]).toBe(executionCtx);
	});
});

// setMaxSubagentDepth clamps its input, but test/settings.test.ts only asserts
// the applier SPY was called — the real Math.max(0, Math.floor(n)) never runs
// there. A hand-edited subagents.json reaches this unfiltered, and losing the
// clamp is silent in the worst direction: a negative depth makes the
// `depth >= maxSubagentDepth` check true everywhere, disabling nested
// delegation project-wide with no error.
describe("setMaxSubagentDepth clamping", () => {
	let previous: number;
	beforeEach(() => {
		previous = getMaxSubagentDepth();
	});
	afterEach(() => {
		setMaxSubagentDepth(previous);
	});

	it("floors a negative depth at 0 rather than storing it", () => {
		setMaxSubagentDepth(-1);
		expect(getMaxSubagentDepth()).toBe(0);
	});

	it("truncates a fractional depth toward zero", () => {
		setMaxSubagentDepth(2.9);
		expect(getMaxSubagentDepth()).toBe(2);
	});

	it("stores a valid depth unchanged", () => {
		setMaxSubagentDepth(3);
		expect(getMaxSubagentDepth()).toBe(3);
	});
});

describe("workflow refusal messages", () => {
	it("points at Agent only when the child has it", () => {
		expect(NESTED_WORKFLOW_ERROR).toContain("call Agent (blocking, or with run_in_background)");
		expect(NESTED_WORKFLOW_NO_AGENT_ERROR).not.toMatch(/call Agent/i);
		expect(NESTED_WORKFLOW_NO_AGENT_ERROR).toContain("no Agent tool");
		expect(NESTED_WORKFLOW_NO_AGENT_ERROR).toContain("Do the work directly");
	});
});

describe("child-deferred todos on nested Agent results", () => {
	it("prepends deferred-by-child details to settled and failed nested outcomes", async () => {
		spawnAndWait.mockResolvedValueOnce({
			id: "child-d",
			record: {
				id: "child-d",
				type: "scout",
				status: "completed",
				result: "nested ok",
				parentAgentId: "parent-1",
				deferredTodos: [{ id: 1, subject: "Subtask", reason: "needs parent check" }],
			},
		});
		const [agent] = tools();
		const res = await execute(agent, { subagent_type: "scout", description: "d", prompt: "p" });
		expect(res.content[0].text).toContain("[deferred-by-child]\n- #1 Subtask: needs parent check");
		expect(res.content[0].text).toContain("nested ok");

		spawnAndWait.mockResolvedValueOnce({
			id: "child-e",
			record: {
				id: "child-e",
				type: "scout",
				status: "error",
				error: "boom",
				parentAgentId: "parent-1",
				deferredTodos: [{ id: 2, subject: "Failed subtask", reason: "gate failed" }],
			},
		});
		const errRes = await execute(agent, { subagent_type: "scout", description: "e", prompt: "p" });
		expect(errRes.content[0].text).toContain("[deferred-by-child]\n- #2 Failed subtask: gate failed");
		expect(errRes.content[0].text).toContain("Agent failed: boom");
	});
});
