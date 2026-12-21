/** r2 transcript audit: pi-dev-tools (39 tools, bash guard, resource guidance) in the stock TUI host with a faux model. */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentSessionRuntime, runPrintMode, SessionManager } from "@earendil-works/pi-coding-agent";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { openProbe } from "@nredd/pi-test-lib/probe";
import { runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import { createDevTools } from "../../src/index.ts";

vi.setConfig({ testTimeout: 60_000 });

/** A shell stub that prints a synthetic marker and exits 0, standing in for gh/ssh/scp/cargo/uv/node/bun. */
function stub(dir: string, name: string, exit = 0): string {
	const path = join(dir, name);
	writeFileSync(path, `#!/bin/sh\necho "stub-${name}-r2 $*"\nexit ${exit}\n`);
	chmodSync(path, 0o755);
	return path;
}

async function devToolsProbe(onTestFinished: Parameters<typeof openProbe>[0], inGitRepo: boolean) {
	const root = makeTestTempDir("transcript-r2-dt-", onTestFinished);
	const bin = join(root, "bin");
	mkdirSync(bin);
	const work = join(root, "work");
	mkdirSync(work);
	if (inGitRepo) {
		const git = (...args: string[]) => execFileSync("git", args, { cwd: work, stdio: "ignore" });
		git("init", "-q", "-b", "main");
		git("config", "user.email", "synthetic@example.invalid");
		git("config", "user.name", "Synthetic");
		git("config", "commit.gpgsign", "false");
		writeFileSync(join(work, "a.txt"), "synthetic-content-r2\n");
		git("add", "a.txt");
		git("commit", "-q", "-m", "synthetic initial");
	}
	const extension = createDevTools({
		ssh: { knownHosts: () => new Set(["synthhost"]), sshBin: stub(bin, "ssh"), scpBin: stub(bin, "scp") },
		py: { uvBin: stub(bin, "uv") },
		js: { nodeBin: stub(bin, "node"), bunBin: stub(bin, "bun") },
		cargo: { cargoBin: stub(bin, "cargo"), rustupBin: stub(bin, "rustup") },
		gh: { ghBin: stub(bin, "gh") },
		resource: {},
	});
	const probe = await openProbe(onTestFinished, [extension], {
		cwd: work,
		toolNames: [
			...new Set([...ALL.map((tool) => tool.name), "bash", "git_worktree_list", "git_worktree_prune", "git_status"]),
		],
	});
	await probe.host.settle();
	return probe;
}

type Case = { name: string; args: Record<string, unknown> };
const ALL: Case[] = [
	{ name: "git_status", args: {} },
	{ name: "git_diff", args: {} },
	{ name: "git_log", args: { max_count: 3 } },
	{ name: "git_show", args: { rev: "HEAD", stat: true } },
	{ name: "git_show", args: { rev: "no-such-rev-r2" } },
	{ name: "git_commit", args: { subject: "synthetic", paths: ["a.txt"], push: false } },
	{ name: "git_worktree_list", args: {} },
	{ name: "git_worktree_prune", args: { dry_run: true } },
	{ name: "git_worktree_add", args: { branch: "-bad" } },
	{ name: "git_worktree_remove", args: { path: "/nonexistent-r2" } },
	{ name: "gh_api", args: { path: "repos/synthetic/synthetic" } },
	{ name: "gh_issue_list", args: { repo: "synthetic/synthetic" } },
	{ name: "gh_pr_list", args: { repo: "synthetic/synthetic" } },
	{ name: "gh_issue_view", args: { number: 1, repo: "synthetic/synthetic" } },
	{ name: "gh_pr_view", args: { number: 1, repo: "synthetic/synthetic" } },
	{ name: "gh_pr_diff", args: { number: 1, repo: "synthetic/synthetic" } },
	{ name: "gh_pr_checks", args: { number: 1, repo: "synthetic/synthetic" } },
	{ name: "gh_run_view", args: { run_id: 1, repo: "synthetic/synthetic" } },
	{ name: "ssh_exec", args: { host: "synthhost", command: "true" } },
	{ name: "ssh_exec", args: { host: "unknown-host", command: "true" } },
	{ name: "ssh_pull", args: { host: "synthhost", remote_path: "/r", local_path: "out.txt" } },
	{ name: "ssh_push", args: { host: "synthhost", local_path: "a.txt", remote_path: "/r" } },
	{ name: "py_test", args: {} },
	{ name: "py_lint", args: {} },
	{ name: "py_format", args: {} },
	{ name: "py_typecheck", args: {} },
	{ name: "py_uv", args: { action: "sync" } },
	{ name: "js_test", args: {} },
	{ name: "cargo_check", args: {} },
	{ name: "cargo_build", args: {} },
	{ name: "cargo_clippy", args: {} },
	{ name: "cargo_test", args: {} },
	{ name: "cargo_fmt", args: {} },
	{ name: "cargo_doc", args: {} },
	{ name: "cargo_run", args: {} },
	{ name: "cargo_bench", args: {} },
	{ name: "cargo_add", args: { crates: ["synthetic-crate"] } },
	{ name: "resource_snapshot", args: { process_limit: 2, interval_ms: 100 } },
];

for (const [index, tool] of ALL.entries()) {
	test(`tool ${index} ${tool.name} ${JSON.stringify(tool.args).slice(0, 40)}: row, session and next request agree; no stderr bleed`, async ({
		onTestFinished,
	}) => {
		const probe = await devToolsProbe(onTestFinished, true);
		probe.host.harness.setResponses([
			toolCall(tool.name, tool.args as never),
			(context) => {
				probe.record(context);
				return fauxAssistantMessage("after-tool");
			},
		]);
		await probe.host.submit("run-tool");
		// (a) stock default renderer: a row naming the tool, no custom renderer registered
		expect(probe.flat()).toContain(tool.name);
		// (c) a toolResult entry is persisted and (d) travels in the next request
		expect(probe.session()).toContain('"toolResult"');
		expect(probe.contexts).toHaveLength(1);
		expect(probe.contexts[0]?.convo).toContain('"toolResult"');
		expect(probe.contexts[0]?.convo).toContain(tool.name);
		// the tool really ran (a name that is not active would answer "Tool ... not found")
		expect(probe.contexts[0]?.convo).not.toMatch(/Tool \S+ not found/);
		// (b) nothing leaks to the host's stderr/stdout
		// FINDING: resource_snapshot loads `node:ffi` on macOS (resource-sampler/src/darwin.ts:136); Node prints a
		// once-per-process ExperimentalWarning to the host's stderr, painting under the TUI. Pin it as the only allowed bleed.
		const bleed = probe.stderr
			.join("")
			.replace(/\(node:\d+\) ExperimentalWarning: FFI[^\n]*\n\(Use `node --trace-warnings[^\n]*\n/, "");
		expect(bleed).toBe("");
		if (tool.name !== "resource_snapshot") expect(probe.stderr.join("")).toBe("");
		expect(probe.stdout.join("")).not.toContain("stub-");
	});
}

test("merge approval hook failure reaches the tool result without host stderr bleed", async ({ onTestFinished }) => {
	const probe = await devToolsProbe(onTestFinished, true);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: probe.root, stdio: "ignore" });
	git("checkout", "-qb", "side");
	writeFileSync(join(probe.root, "a.txt"), "side change\n");
	git("add", "a.txt");
	git("commit", "-qm", "side");
	git("checkout", "-q", "main");
	writeFileSync(join(probe.root, "main.txt"), "main change\n");
	git("add", "main.txt");
	git("commit", "-qm", "main");
	git("merge", "--no-commit", "--no-ff", "side");
	const hook = join(probe.root, ".git", "hooks", "pre-commit");
	writeFileSync(hook, "#!/bin/sh\nprintf 'hook change\\n' > unapproved.txt\ngit add unapproved.txt\n");
	chmodSync(hook, 0o755);
	probe.host.harness.setResponses([
		toolCall("git_commit", { subject: "synthetic merge", paths: ["a.txt"], push: false }),
		(context) => {
			probe.record(context);
			return fauxAssistantMessage("after-merge");
		},
	]);
	await probe.host.submit("commit merge");
	const marker = "git_commit merge approval: Merge index contains unapproved paths";
	expect(probe.session()).toContain(marker);
	expect(probe.contexts[0]?.convo).toContain(marker);
	expect(probe.contexts[0]?.convo).toContain('"isError":true');
	expect(probe.stderr.join("")).not.toContain(marker);
});

test("outside a git repository: git tools fail through the same toolResult path", async ({ onTestFinished }) => {
	const probe = await devToolsProbe(onTestFinished, false);
	probe.host.harness.setResponses([
		toolCall("git_status", {}),
		(context) => {
			probe.record(context);
			return fauxAssistantMessage("after-tool");
		},
	]);
	await probe.host.submit("status");
	expect(probe.flat()).toContain("git_status");
	expect(probe.contexts[0]?.convo).toMatch(/"isError":true/);
	expect(probe.stderr.join("")).toBe("");
});

test("bash guard: blocked git command renders as a failed tool row; reason reaches session and next request", async ({
	onTestFinished,
}) => {
	const probe = await devToolsProbe(onTestFinished, true);
	probe.host.harness.setResponses([
		toolCall("bash", { command: "git commit --no-verify -m x" }),
		(context) => {
			probe.record(context);
			return fauxAssistantMessage("after-block");
		},
	]);
	await probe.host.submit("commit please");
	expect(probe.flat()).toContain("pi-dev-tools blocks this git command (no-verify)");
	expect(probe.session()).toContain("pi-dev-tools blocks this git command (no-verify)");
	expect(probe.contexts[0]?.convo).toContain("pi-dev-tools blocks this git command (no-verify)");
	expect(probe.stderr.join("")).toBe("");
});

test("bash guard: non-git and non-string commands pass through untouched", async ({ onTestFinished }) => {
	const probe = await devToolsProbe(onTestFinished, true);
	probe.host.harness.setResponses([
		toolCall("bash", { command: "echo synthetic-bash-r2" }),
		(context) => {
			probe.record(context);
			return fauxAssistantMessage("after-bash");
		},
	]);
	await probe.host.submit("echo");
	expect(probe.contexts[0]?.convo).toContain("synthetic-bash-r2");
	expect(probe.contexts[0]?.convo).not.toContain("pi-dev-tools blocks");
});

test("resource guidance: section reaches the system message once, never the conversation or screen", async ({
	onTestFinished,
}) => {
	const probe = await devToolsProbe(onTestFinished, true);
	probe.answer("a", "b");
	await probe.host.submit("one");
	await probe.host.submit("two");
	// resource_snapshot is active, so before_agent_start adds its guidance section
	expect(probe.contexts[0]?.system).toContain("resource_snapshot");
	expect(probe.contexts[0]?.convo).not.toContain("known large test or compile");
	expect(probe.contexts[1]?.system).toBe(probe.contexts[0]?.system);
	expect(probe.flat()).not.toContain("known large test or compile");
	expect(probe.stderr.join("")).toBe("");
});

test("resize and repeat: tool row survives resize and a second identical call", async ({ onTestFinished }) => {
	const probe = await devToolsProbe(onTestFinished, true);
	probe.host.harness.setResponses([
		toolCall("git_status", {}),
		fauxAssistantMessage("ok-1"),
		toolCall("git_status", {}),
		fauxAssistantMessage("ok-2"),
	]);
	await probe.host.submit("first");
	probe.host.resize(50, 30);
	await probe.host.settle();
	await probe.host.submit("second");
	expect((probe.session().match(/"role":"toolResult"/g) ?? []).length).toBeGreaterThanOrEqual(2);
	expect(probe.stderr.join("")).toBe("");
});

function captureWrite(append: (text: string) => void) {
	return ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
		append(String(chunk));
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		if (typeof done === "function") done();
		return true;
	}) as typeof process.stdout.write;
}

test("r2 D10: dev-tools git_status across print text, print JSON, and RPC", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-r2-d10-", onTestFinished);
	const work = join(root, "work");
	mkdirSync(work);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: work, stdio: "ignore" });
	git("init", "-q", "-b", "main");
	git("config", "user.email", "synthetic@example.invalid");
	git("config", "user.name", "Synthetic");
	git("config", "commit.gpgsign", "false");
	writeFileSync(join(work, "a.txt"), "synthetic-d10\n");
	git("add", "a.txt");
	git("commit", "-q", "-m", "init");

	// Print text & JSON modes.
	for (const mode of ["text", "json"] as const) {
		const manager = SessionManager.create(work, join(root, `sessions-${mode}`));
		const harness = await createHarness({
			cwd: work,
			sessionManager: manager,
			extensionFactories: [createDevTools()],
			initialActiveToolNames: ["git_status"],
			allowedToolNames: ["git_status"],
		});
		let secondRequest = "";
		harness.setResponses([
			toolCall("git_status", {}),
			(context) => {
				secondRequest = JSON.stringify(context);
				return fauxAssistantMessage(`dt-done-${mode}`);
			},
		]);
		let stdout = "";
		let stderr = "";
		const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(
			captureWrite((t) => {
				stdout += t;
			}),
		);
		const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(
			captureWrite((t) => {
				stderr += t;
			}),
		);
		const runtime = {
			session: harness.session,
			setRebindSession() {},
			takeUnreportedDiagnostics: () => [],
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;
		try {
			expect(await runPrintMode(runtime, { mode, initialMessage: "check git" })).toBe(0);
			expect(stderr).toBe("");
			expect(stdout).toContain(`dt-done-${mode}`);
			if (mode === "json") expect(stdout).toContain("git_status");
			const file = manager.getSessionFile();
			const persisted = file && existsSync(file) ? readFileSync(file, "utf8") : "";
			expect(persisted).toContain('"toolResult"');
			expect(persisted).toContain("git_status");
			expect(secondRequest).toContain('"toolResult"');
			expect(secondRequest).toContain("git_status");
		} finally {
			outSpy.mockRestore();
			errSpy.mockRestore();
			harness.cleanup();
		}
	}

	// RPC mode.
	const rpcManager = SessionManager.create(work, join(root, "sessions-rpc"));
	const rpcHarness = await createHarness({
		cwd: work,
		sessionManager: rpcManager,
		extensionFactories: [createDevTools()],
		initialActiveToolNames: ["git_status"],
		allowedToolNames: ["git_status"],
	});
	let rpcSecondRequest = "";
	rpcHarness.setResponses([
		toolCall("git_status", {}),
		(context) => {
			rpcSecondRequest = JSON.stringify(context);
			return fauxAssistantMessage("dt-done-rpc");
		},
	]);
	try {
		const rpc = await runStockRpc(rpcHarness, [
			{ message: "check git rpc", settled: (o) => o.lines.some((l) => l.type === "agent_end") },
		]);
		expect(rpc.stderr).toBe("");
		expect(rpc.stdout).toContain("git_status");
		expect(rpc.stdout).toContain("dt-done-rpc");
		const file = rpcManager.getSessionFile();
		const persisted = file && existsSync(file) ? readFileSync(file, "utf8") : "";
		expect(persisted).toContain('"toolResult"');
		expect(persisted).toContain("git_status");
		expect(rpcSecondRequest).toContain('"toolResult"');
		expect(rpcSecondRequest).toContain("git_status");
	} finally {
		rpcHarness.cleanup();
	}
});
