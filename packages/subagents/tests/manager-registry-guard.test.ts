/**
 * manager-registry-guard.test.ts — the Symbol.for("pi-subagents:manager")
 * global registry across multiple activations in one process.
 *
 * Subagent sessions re-activate this extension in the same process
 * (session.bindExtensions in agent-runner.ts). The old code let every
 * activation overwrite the global slot — pointing cross-package consumers at
 * a short-lived child manager — and every child's session_shutdown DELETED
 * the slot, so the root session's entry was lost as soon as any subagent ran.
 *
 * The fix: the first activation claims the slot, later activations leave it
 * alone, and only the owner's shutdown releases it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.ts", async () => {
	const actual = await vi.importActual<typeof import("../src/agent-runner.ts")>("../src/agent-runner.ts");
	return { ...actual, runAgent: vi.fn() };
});

import { runAgent } from "../src/agent-runner.ts";
import subagentsExtension from "../src/index.ts";
import { bootPi } from "./fixtures/boot-extension.ts";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");

function ctx() {
	return {
		hasUI: false,
		ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
		cwd: process.cwd(),
		model: undefined,
		modelRegistry: { find: vi.fn(), getAvailable: vi.fn(() => []) },
		sessionManager: { getSessionId: vi.fn(() => "s1"), getBranch: vi.fn(() => []) },
		getSystemPrompt: vi.fn(() => "parent"),
	} as any;
}

const textOf = (r: any): string => r.content[0].text;

async function spawnBackground(tools: Map<string, any>): Promise<string> {
	vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}) as any); // never resolves
	const r = await tools
		.get("Agent")
		.execute(
			"tc-spawn",
			{ prompt: "go", description: "registry test agent", subagent_type: "general-purpose", run_in_background: true },
			undefined,
			undefined,
			ctx(),
		);
	return /Agent ID: (\S+)/.exec(textOf(r))![1]!;
}

// Restore the global slot around every test.
const priorGlobal = (globalThis as any)[MANAGER_KEY];
afterEach(() => {
	if (priorGlobal === undefined) delete (globalThis as any)[MANAGER_KEY];
	else (globalThis as any)[MANAGER_KEY] = priorGlobal;
	vi.mocked(runAgent).mockReset();
});

describe("Symbol.for manager registry across activations", () => {
	it("child activation does not overwrite the root entry; child shutdown does not delete it", async () => {
		delete (globalThis as any)[MANAGER_KEY];

		// Root session activates first and owns the registry.
		const root = bootPi();
		subagentsExtension(root.pi);
		const rootEntry = (globalThis as any)[MANAGER_KEY];
		expect(rootEntry).toBeDefined();

		// Spawn a background agent through the ROOT so its record is findable.
		const id = await spawnBackground(root.tools);
		expect(rootEntry.getRecord(id)).toBeDefined();

		// A child agent session re-activates the extension in-process.
		const child = bootPi();
		subagentsExtension(child.pi);

		// Registry still points at the root's entry (child did not clobber it) …
		expect((globalThis as any)[MANAGER_KEY]).toBe(rootEntry);
		expect((globalThis as any)[MANAGER_KEY].getRecord(id)).toBeDefined();

		// … and the child's shutdown does not delete the root's entry.
		await child.lifecycle.get("session_shutdown")?.();
		expect((globalThis as any)[MANAGER_KEY]).toBe(rootEntry);

		// The root's own shutdown releases the slot.
		await root.lifecycle.get("session_shutdown")?.();
		expect((globalThis as any)[MANAGER_KEY]).toBeUndefined();
	});
});

// The registry's `spawn` is reachable from any package in the process, so its
// options are attacker-controlled in the only sense that matters here: nothing
// downstream re-checks them. Four are internal capabilities the extension
// issues to itself, and a forged value for each buys something real.
describe("the registry spawn strips internal capabilities", () => {
	/** Boot a fresh owner and spawn through the registry with forged options. */
	function forge(options: Record<string, unknown>) {
		delete (globalThis as any)[MANAGER_KEY];
		const root = bootPi();
		subagentsExtension(root.pi);
		vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}) as any);
		const entry = (globalThis as any)[MANAGER_KEY];
		const id = entry.spawn(root.pi, ctx(), "general-purpose", "go", {
			description: "forged",
			isBackground: true,
			...options,
		});
		return { entry, id, root, runOpts: () => vi.mocked(runAgent).mock.calls[0]![3] as any };
	}

	it("a spawn with no description still renders in the parent roster", async () => {
		const { root } = forge({ description: undefined });
		const context = { hasUI: true, ui: { notify: vi.fn() }, sessionManager: { getSessionId: () => "s1" } };
		await root.commands.get("agents").handler("roster", context);
		const [body, level] = context.ui.notify.mock.calls.at(-1)!;
		expect(level).toBe("info");
		expect(JSON.parse(body).agents).toMatchObject([
			{ type: "orchestrator" },
			{ type: "general-purpose", assignment: "" },
		]);
		await root.lifecycle.get("session_shutdown")?.();
	});

	it("refuses a forged nesting, so the agent cannot hide under someone else's id", async () => {
		// A nested record is filtered out of every top-level surface and inherits
		// its parent's delegation budget.
		const { entry, id, root } = forge({ parentAgentId: "victim-agent-id", depth: 9, maxSubagentDepth: 99 });

		expect(entry.getRecord(id)).toMatchObject({
			parentAgentId: undefined,
			depth: 1,
			maxSubagentDepth: undefined,
		});
		await root.lifecycle.get("session_shutdown")?.();
	});

	it("refuses a forged transcript directory and config root", async () => {
		// rootSessionId names a directory the transcript is written into, and
		// configCwd names where agent files and memory are resolved from.
		const { entry, id, root, runOpts } = forge({ rootSessionId: "../../elsewhere", configCwd: "/etc" });

		expect(entry.getRecord(id).rootSessionId).toBeUndefined();
		// Roster membership is separate and never taken from the forged option.
		expect(entry.getRecord(id).rosterRootId).toBe("s1");
		expect(runOpts().configCwd).toBeUndefined();
		await root.lifecycle.get("session_shutdown")?.();
	});

	it("refuses a forged config-root trust, which would trust a directory the user never opened", async () => {
		const { runOpts, root } = forge({ configCwd: "/etc", configProjectTrusted: true });

		expect(runOpts().configCwd).toBeUndefined();
		expect(runOpts().configProjectTrusted).toBeUndefined();
		await root.lifecycle.get("session_shutdown")?.();
	});

	it("refuses a forged session file, which would replay someone else's conversation", async () => {
		const { root, runOpts } = forge({ resumeSessionFile: "/home/victim/.pi/agent/sessions/private.jsonl" });

		expect(runOpts().resumeSessionFile).toBeUndefined();
		await root.lifecycle.get("session_shutdown")?.();
	});

	it("refuses a forged reopen recheck, which would wave a transcript through under its writer claim", async () => {
		const { root, runOpts } = forge({ verifyResumeFile: () => undefined });

		expect(runOpts().verifyResumeFile).toBeUndefined();
		await root.lifecycle.get("session_shutdown")?.();
	});

	it("refuses a forged effort reset, which only a confirmed reopen may ask for", async () => {
		const { root, runOpts } = forge({ restoreConfiguredRoute: true });

		expect(runOpts().restoreConfiguredRoute).toBeUndefined();
		await root.lifecycle.get("session_shutdown")?.();
	});

	it("refuses a forged parent prompt, which would rewrite what the agent inherits", async () => {
		const { root, runOpts } = forge({ parentPrompt: { sent: "rules", inherit: "" } });

		expect(runOpts().parentPrompt).toBeUndefined();
		await root.lifecycle.get("session_shutdown")?.();
	});

	it("refuses a forged reclaim and allocates a handle the ordinary way", async () => {
		// reclaim bypasses assignHandle, so a forged value could duplicate a live
		// agent's name and make `@handle` resolve to either of two records.
		const { entry, id, root } = forge({ reclaim: { handle: "explore", alias: "auth-audit" } });

		expect(entry.getRecord(id)).toMatchObject({ handle: "general-purpose", alias: undefined });
		await root.lifecycle.get("session_shutdown")?.();
	});

	it("refuses a forged previousId, which would claim an evicted agent's id on lifecycle events", async () => {
		const { entry, id, root } = forge({ previousId: "victim-agent-id" });

		expect(entry.getRecord(id).previousId).toBeUndefined();
		const started = root.pi.events.emit.mock.calls.find((c: any[]) => c[0] === "subagents:started")?.[1];
		expect(started).not.toHaveProperty("previousId");
		await root.lifecycle.get("session_shutdown")?.();
	});
});
