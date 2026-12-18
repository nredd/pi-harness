/** Real annotations consumed by the real Plan policy, never a copied admission table. */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { git } from "@nredd/pi-test-lib/git";
import type { Harness } from "@nredd/pi-test-lib/harness";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDevTools } from "../../../dev-tools/src/index.ts";
import { runTools } from "../../../dev-tools/tests/fixtures/session.ts";
import { createSessionKit } from "../../../session-kit/src/index.ts";
import { ControlledProcesses, configFor } from "../../../session-kit/tests/fixtures/session.ts";
import { isolateStackHome, loadExtension, loadFactory, startStack } from "../../../subagents/tests/host/support.ts";
import { createSubscriptionRouter, type RouterUsage } from "../../../subscription-router/src/index.ts";

const SSH = new URL("../../../dev-tools/tests/fixtures/ssh/fake-ssh.mjs", import.meta.url).pathname;
const SCP = new URL("../../../dev-tools/tests/fixtures/ssh/fake-scp.mjs", import.meta.url).pathname;
const FAKE_VITEST = new URL("../../../dev-tools/tests/fixtures/js/fake-vitest.mjs", import.meta.url).pathname;
const GH = new URL("../../../dev-tools/tests/fixtures/gh/fake-gh.mjs", import.meta.url).pathname;

const ROUTER_USAGE: RouterUsage = {
	get: async () => ({
		provider: "anthropic",
		status: "available",
		windows: [],
		retrievedAt: 0,
		expiresAt: Number.MAX_SAFE_INTEGER,
	}),
	peek: () => ({
		provider: "anthropic",
		status: "available",
		windows: [],
		retrievedAt: 0,
		expiresAt: Number.MAX_SAFE_INTEGER,
	}),
	decisionFor: () => ({ block: false }),
	format: () => "available",
	formatForPrompt: () => "available",
};

const COMPUTER_USE_ENTRY = new URL("../../../computer-use/src/index.ts", import.meta.url);
const COMPUTER_USE_PLATFORM = new URL("../../../computer-use/src/platform/index.ts", import.meta.url);

/** Register all 13 computer-use tools (including darwin-only desktop tools) on every OS. */
async function loadComputerUseAllTools(): Promise<ExtensionFactory> {
	const computerUseExtension = await loadFactory(COMPUTER_USE_ENTRY);
	return (pi) => {
		const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		if (realPlatform) Object.defineProperty(process, "platform", { ...realPlatform, value: "darwin" });
		try {
			return computerUseExtension(pi);
		} finally {
			if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
		}
	};
}

describe("Plan consumes stack annotations", () => {
	let home: ReturnType<typeof isolateStackHome>;
	let plan: ExtensionFactory;
	let h: Harness | undefined;
	let serial = 0;
	beforeAll(async () => {
		home = isolateStackHome();
		plan = await loadExtension("plan-mode");
	});
	afterEach(async () => {
		if (h) {
			await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			h.cleanup();
			h = undefined;
		}
	});
	afterAll(() => home.cleanup());

	/** Seed safe roots and an actual git repository; no owner config or SSH connections. */
	async function open(extra: ExtensionFactory[] = []) {
		const cwd = join(home.root, `repo-${++serial}`);
		mkdirSync(cwd, { recursive: true });
		writeFileSync(join(cwd, "README.md"), "MUST NOT CHANGE\n");
		git(cwd, "init", "-q");
		git(cwd, "add", "README.md");
		git(cwd, "commit", "-q", "-m", "Initial");
		const cfg = join(home.root, "agent");
		mkdirSync(cfg, { recursive: true });
		writeFileSync(join(cfg, "pi-plan-mode.json"), JSON.stringify({ safeSubcommands: { ssh: ["home"] } }));
		h = await startStack({
			cwd,
			factories: [
				plan,
				createDevTools({ ssh: { knownHosts: () => new Set(["home"]), sshBin: SSH, scpBin: SCP }, gh: { ghBin: GH } }),
				...extra,
			],
		});
		return h;
	}

	it("Plan admits annotated dev-tools reads", async () => {
		const h = await open();
		await h.session.prompt("/plan start");
		const results = await runTools(h, [
			{ name: "git_status", args: {} },
			{ name: "git_log", args: { max_count: 1 } },
			{ name: "git_worktree_list", args: {} },
			{ name: "ssh_exec", args: { host: "home", command: "printf SAFE_SSH" } },
		]);
		for (const result of results) {
			expect(result.text).not.toContain("Plan mode blocks");
			expect(result.isError, result.text).toBe(false);
		}
		const ssh = results.find((result) => result.name === "ssh_exec");
		expect(ssh?.text).toContain("SAFE_SSH");
	});

	it("Plan admits js_test by its read-only annotation", async () => {
		const h = await open();
		await h.session.prompt("/plan start");
		const { cwd } = h;
		mkdirSync(join(cwd, "node_modules", "vitest"), { recursive: true });
		writeFileSync(join(cwd, "package.json"), "{}");
		writeFileSync(join(cwd, "node_modules", "vitest", "vitest.mjs"), readFileSync(FAKE_VITEST));
		writeFileSync(
			join(cwd, "fake-mode.json"),
			JSON.stringify({
				log: join(cwd, "fake-log.json"),
				report: {
					numTotalTests: 0,
					numPassedTests: 0,
					numFailedTests: 0,
					numPendingTests: 0,
					numTodoTests: 0,
					testResults: [],
				},
			}),
		);
		const [result] = await runTools(h, [{ name: "js_test", args: {} }]);
		expect(result?.text).not.toContain("Plan mode blocks");
		expect(result?.isError, result?.text).toBe(false);
		expect(result?.structured).toMatchObject({ state: "no-tests", pretestRun: false });
	});

	it("Plan admits the read-only gh tools and still refuses a non-GET gh_api", async () => {
		const h = await open();
		await h.session.prompt("/plan start");
		const results = await runTools(h, [
			{ name: "gh_issue_view", args: { number: 1, comments: true } },
			{ name: "gh_issue_list", args: {} },
			{ name: "gh_pr_view", args: { number: 1 } },
			{ name: "gh_pr_list", args: {} },
			{ name: "gh_pr_diff", args: { number: 1 } },
			{ name: "gh_pr_checks", args: { number: 1 } },
			{ name: "gh_run_view", args: { run_id: 1 } },
			{ name: "gh_api", args: { path: "rate_limit" } },
			{ name: "gh_api", args: { path: "repos/o/r/issues/1", method: "POST" } },
		]);
		const post = results[8];
		for (const result of results.slice(0, 8)) {
			expect(result.text).not.toContain("Plan mode blocks");
			expect(result.isError, `${result.name}: ${result.text}`).toBe(false);
		}
		expect(post?.text).not.toContain("Plan mode blocks");
		expect(post?.isError).toBe(true);
		expect(post?.text).toMatch(/GET-only/);
	});

	it("Plan blocks mutating tools and unsafe typed ssh", async () => {
		const h = await open();
		const head = git(h.cwd, "rev-parse", "HEAD");
		const missing = join(h.cwd, "nope");
		const remote = join(h.cwd, "remote.txt");
		writeFileSync(remote, "MUST NOT COPY\n");
		await h.session.prompt("/plan start");
		const results = await runTools(h, [
			{ name: "git_commit", args: { subject: "Nope", paths: ["README.md"] } },
			{ name: "git_worktree_add", args: { branch: "nope" } },
			{ name: "git_worktree_remove", args: { path: missing } },
			{ name: "git_worktree_prune", args: { dry_run: true } },
			{ name: "ssh_exec", args: { host: "home", command: "rm -rf ~" } },
			{ name: "ssh_exec", args: { host: "home", command: "ls; rm x" } },
			{ name: "ssh_exec", args: { host: "evil", command: "ls" } },
			{ name: "ssh_pull", args: { host: "home", remote_path: remote, local_path: "README.md", overwrite: true } },
		]);
		for (const result of results) {
			expect(result.isError, result.text).toBe(true);
			if (result.name === "ssh_exec") {
				expect(result.text).toContain("Plan mode blocks");
				expect(result.text).toContain("blocks ssh_exec calls");
			} else {
				expect(h.session.getActiveToolNames()).not.toContain(result.name);
				expect(result.text).toContain(`Tool ${result.name} not found`);
			}
		}
		expect(readFileSync(join(h.cwd, "README.md"), "utf8")).toBe("MUST NOT CHANGE\n");
		expect(git(h.cwd, "rev-parse", "HEAD")).toBe(head);
		expect(git(h.cwd, "branch", "--list", "nope").trim()).toBe("");
		expect(existsSync(missing)).toBe(false);
	});

	// #443, #1476: stopping a child or reading its status/result edits nothing
	// and starts nothing, so default Plan must keep both callable without any
	// `defaultPlanTools` override. Spawning and steering remain gated.
	it("Plan admits stop_subagent and get_subagent_result by readOnlyHint while blocking Agent, SubagentWorkflow, and steer_subagent", async () => {
		const h = await open([await loadExtension("subagents")]);
		await h.session.prompt("/plan start");
		const [stop, result, spawn, workflow, steer] = await runTools(h, [
			{ name: "stop_subagent", args: { agent_id: "nope" } },
			{ name: "get_subagent_result", args: { agent_id: "nope" } },
			{ name: "Agent", args: { subagent_type: "Explore", prompt: "hi", description: "test" } },
			{ name: "SubagentWorkflow", args: { name: "test", code: "return 'ok';" } },
			{ name: "steer_subagent", args: { agent_id: "nope", message: "hi" } },
		]);
		expect(stop.text).not.toContain("Plan mode blocks");
		expect(stop.text.toLowerCase()).not.toContain("plan mode");
		expect(stop.text).toBe('No agent or workflow "nope", so there is nothing to stop.\nNothing is running or queued.');
		expect(result.text).not.toContain("Plan mode blocks");
		expect(result.text.toLowerCase()).not.toContain("plan mode");
		expect(result.text).toBe('Agent not found: "nope". It may have been cleaned up.');
		for (const blocked of [spawn, workflow, steer]) {
			expect(blocked.isError, blocked.name).toBe(true);
			expect(h.session.getActiveToolNames()).not.toContain(blocked.name);
			expect(blocked.text, blocked.name).toContain(`Tool ${blocked.name} not found`);
		}
	});

	it("Plan admits subscription_usage directly and when deferred via search_tools", async () => {
		const router = () =>
			createSubscriptionRouter({
				config: {
					ok: true,
					profiles: [{ id: "test", name: "test", strategy: "ordered", chain: [{ provider: "anthropic", id: "test" }] }],
				},
				usage: ROUTER_USAGE,
			});

		// Direct exposure (no deferred engine).
		const direct = await open([router()]);
		await direct.session.prompt("/plan start");
		const [directUsage] = await runTools(direct, [{ name: "subscription_usage", args: { provider: "anthropic" } }]);
		expect(directUsage.isError, directUsage.text).toBe(false);
		expect(directUsage.text).toContain("anthropic: available");

		// Clean up first harness before starting the deferred session.
		await direct.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		direct.cleanup();
		h = undefined;

		// Deferred exposure: subscription_usage is promoted via search_tools, not in defaultPlanTools.
		const deferredPath = join(home.root, "agent", "deferred-tools.json");
		writeFileSync(deferredPath, JSON.stringify({ promotionLifetime: "session", alwaysActive: ["search_tools"] }));
		try {
			const deferred = await open([await loadExtension("deferred-context-engine"), router()]);
			await deferred.session.prompt("/plan start");
			const [searched] = await runTools(deferred, [
				{ name: "search_tools", args: { query: "subscription_usage quota windows", kind: "tool" } },
			]);
			expect(searched.isError, searched.text).toBe(false);
			expect(searched.text).toContain("subscription_usage");
			const [deferredUsage] = await runTools(deferred, [
				{ name: "subscription_usage", args: { provider: "anthropic" } },
			]);
			expect(deferredUsage.isError, deferredUsage.text).toBe(false);
			expect(deferredUsage.text).toContain("anthropic: available");
		} finally {
			rmSync(deferredPath, { force: true });
		}
	});

	it("Plan admits read-only computer-use tools and blocks mutating, browser-control, and screenshot tools", async () => {
		const { currentPlatformBackend } = (await import(/* @vite-ignore */ COMPUTER_USE_PLATFORM.href)) as {
			currentPlatformBackend: { listRoots: (...args: unknown[]) => Promise<unknown[]> };
		};
		const listRootsSpy = vi.spyOn(currentPlatformBackend, "listRoots").mockResolvedValue([]);
		try {
			const h = await open([await loadComputerUseAllTools()]);
			await h.session.prompt("/plan start");
			const readOnlyResults = await runTools(h, [
				{ name: "find_roots", args: {} },
				{ name: "observe_ui", args: { root: "invalid" } },
				{ name: "search_ui", args: { stateId: "missing", text: "ok" } },
				{ name: "expand_ui", args: { stateId: "missing", ref: "@e1" } },
				{ name: "inspect_ui", args: { stateId: "missing", ref: "@e1" } },
				{ name: "read_text", args: { stateId: "missing", ref: "@e1" } },
				{ name: "wait_for", args: { stateId: "missing", text: "ok" } },
			]);
			for (const result of readOnlyResults) {
				expect(result.text, result.name).not.toContain("Plan mode blocks");
				expect(result.text.toLowerCase(), result.name).not.toContain("plan mode");
			}
			const blockedResults = await runTools(h, [
				{ name: "act_ui", args: { stateId: "missing", actions: [{ action: "press", ref: "@e1" }] } },
				{ name: "desktop_input", args: { action: "click", x: 1, y: 1 } },
				{ name: "desktop_screenshot", args: {} },
				{ name: "launch_browser", args: {} },
				{ name: "navigate_browser", args: { stateId: "missing", url: "https://example.com" } },
				{ name: "evaluate_browser", args: { stateId: "missing", expression: "1 + 1" } },
			]);
			for (const result of blockedResults) {
				expect(result.isError, result.name).toBe(true);
				expect(h.session.getActiveToolNames()).not.toContain(result.name);
				expect(result.text, result.name).toContain(`Tool ${result.name} not found`);
			}
		} finally {
			listRootsSpy.mockRestore();
		}
	});

	it("Plan admits only monitor_read", async () => {
		const clock = new FakeClock();
		const processes = new ControlledProcesses(clock);
		const h = await open([
			createSessionKit({
				config: configFor("monitor"),
				agentDir: join(home.root, "kit"),
				monitorRoot: join(home.root, "monitors"),
				clock,
				spawnMonitor: processes.spawn,
			}),
		]);
		const [started] = await runTools(h, [
			{ name: "monitor_start", args: { name: "pre", argv: ["/bin/echo", "before-plan"] } },
		]);
		expect(started.isError, started.text).toBe(false);
		await processes.last.stdout("before-plan\n");
		await h.session.prompt("/plan start");
		const [read, start, stop] = await runTools(h, [
			{ name: "monitor_read", args: { id: "pre" } },
			{ name: "monitor_start", args: { name: "during", argv: ["/bin/echo", "MUST NOT SPAWN"] } },
			{ name: "monitor_stop", args: { id: "pre" } },
		]);
		expect(read.isError, read.text).toBe(false);
		expect(read.text).toContain("before-plan");
		for (const blocked of [start, stop]) {
			expect(blocked.isError).toBe(true);
			expect(h.session.getActiveToolNames()).not.toContain(blocked.name);
			expect(blocked.text).toContain(`Tool ${blocked.name} not found`);
		}
		expect(processes.calls).toHaveLength(1);
		expect(processes.last.alive).toBe(true);
		await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		expect(processes.last.alive).toBe(false);
		expect(clock.pending).toBe(0);
	});
});
