import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { FakeClock } from "../src/clock.ts";
import { deferred } from "../src/deferred.ts";
import { git, makeGitFixture } from "../src/git.ts";
import { createRecordingContext, createRecordingPi } from "../src/pi.ts";
import { runTree } from "../src/run-tree.ts";
// @ts-expect-error runtime-builder.mjs is an untyped ESM build helper
import { createRuntimeBuilder } from "../src/runtime-builder.mjs";
import { makeTestTempDir } from "../src/temp-dir.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function spyStreams() {
	const stdout: string[] = [];
	const stderr: string[] = [];
	const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((
		chunk: string | Uint8Array,
		encodingOrCallback?: unknown,
		callback?: unknown,
	) => {
		stdout.push(String(chunk));
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		if (typeof done === "function") done();
		return true;
	}) as typeof process.stdout.write);
	const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((
		chunk: string | Uint8Array,
		encodingOrCallback?: unknown,
		callback?: unknown,
	) => {
		stderr.push(String(chunk));
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		if (typeof done === "function") done();
		return true;
	}) as typeof process.stderr.write);
	return {
		stdout: () => stdout.join(""),
		stderr: () => stderr.join(""),
		restore: () => {
			stdoutSpy.mockRestore();
			stderrSpy.mockRestore();
		},
	};
}

test("recording pi and recording context record in-memory without direct stdout/stderr", async () => {
	const streams = spyStreams();
	try {
		const rec = createRecordingPi();
		rec.pi.on("turn_start", () => undefined);
		rec.pi.registerCommand("synth-cmd", { description: "d", handler: async () => undefined });
		rec.pi.registerShortcut("ctrl+x", { description: "s", handler: async () => undefined });
		rec.pi.registerFlag("synth-flag", { description: "f", type: "boolean", default: false });
		rec.pi.registerMessageRenderer("synth:msg", () => ({ render: () => [], invalidate: () => undefined }));
		rec.pi.registerEntryRenderer("synth:entry", () => ({ render: () => [], invalidate: () => undefined }));
		rec.pi.sendMessage({ customType: "synth:msg", content: "hi", display: true });
		rec.pi.sendUserMessage("hello");
		rec.pi.appendEntry("synth:entry", { ok: true });
		rec.pi.appendUsage({
			kind: "synthetic",
			provider: "synthetic",
			model: "synthetic-1",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		const execRes = await rec.pi.exec("true", []);
		expect(execRes.code).toBe(0);
		expect(rec.sentMessages).toHaveLength(1);
		expect(rec.sentUserMessages).toHaveLength(1);
		expect(rec.entries).toHaveLength(1);
		expect(rec.usages).toHaveLength(1);

		const recCtx = createRecordingContext({ mode: "tui" });
		recCtx.ctx.ui.notify("synthetic-note", "info");
		recCtx.ctx.ui.setStatus("k", "v");
		recCtx.ctx.ui.setWidget("w", ["line"]);
		recCtx.ctx.ui.setFooter(() => ({ render: () => [], invalidate: () => undefined }));
		const customResult = await recCtx.ctx.ui.custom(async () => ({ render: () => [], invalidate: () => undefined }));
		expect(customResult).toBeUndefined();
		expect(recCtx.notifications).toEqual([{ message: "synthetic-note", level: "info" }]);
		expect(recCtx.statuses.get("k")).toBe("v");
		expect(recCtx.widgets.get("w")).toEqual(["line"]);
		expect(streams.stdout()).toBe("");
		expect(streams.stderr()).toBe("");
	} finally {
		streams.restore();
	}
});

test("runTree captures child stdout and stderr without forwarding to parent streams", async () => {
	const streams = spyStreams();
	try {
		const res = await runTree(
			process.execPath,
			["-e", "process.stdout.write('tree-out-marker'); process.stderr.write('tree-err-marker');"],
			{ timeoutMs: 5_000 },
		);
		expect(res.status).toBe(0);
		expect(res.timedOut).toBe(false);
		expect(res.stdout).toBe("tree-out-marker");
		expect(res.stderr).toBe("tree-err-marker");
		expect(streams.stdout()).not.toContain("tree-out-marker");
		expect(streams.stderr()).not.toContain("tree-err-marker");
	} finally {
		streams.restore();
	}
});

test("runtime-builder builds synthetic package silently and throws on invalid input", async ({ onTestFinished }) => {
	const root = makeTestTempDir("audit-r3-rtbuild-", onTestFinished);
	writeFileSync(join(root, "package.json"), JSON.stringify({ name: "synth-pkg", type: "module" }));
	mkdirSync(join(root, "src"));
	writeFileSync(join(root, "src/index.ts"), "export const answer = 42;\n");
	const streams = spyStreams();
	try {
		const builder = createRuntimeBuilder({
			packageRoot: root,
			temporaryPrefix: "audit-rt-",
			banner: "// synthetic banner",
		});
		await builder.buildRuntime();
		expect(readdirSync(join(root, "dist")).length).toBeGreaterThan(0);
		expect(streams.stdout()).toBe("");
		expect(streams.stderr()).toBe("");

		const badBuilder = createRuntimeBuilder({
			packageRoot: root,
			temporaryPrefix: "audit-rt-bad-",
			banner: "// bad",
			entries: { index: "src/missing.ts" },
		});
		await expect(badBuilder.buildRuntime()).rejects.toThrow();
	} finally {
		streams.restore();
	}
});

test("run-vitest prints timing to stdout and throws on invalid engine", async ({ onTestFinished }) => {
	const root = makeTestTempDir("audit-r3-runvitest-", onTestFinished);
	const summaryFile = join(root, "summary.md");
	const runner = join(REPO_ROOT, "packages/test-lib/src/run-vitest.ts");
	const invalid = await runTree(process.execPath, [runner, "invalid-engine"], {
		cwd: join(REPO_ROOT, "packages/test-lib"),
		timeoutMs: 10_000,
	});
	expect(invalid.status).not.toBe(0);
	expect(invalid.stderr).toContain("Expected engine: node or bun");

	const ok = await runTree(
		process.execPath,
		[runner, "node", "--coverage.enabled=false", "tests/transcript-audit-r1-deferred.test.ts"],
		{
			cwd: join(REPO_ROOT, "packages/test-lib"),
			env: { ...process.env, GITHUB_STEP_SUMMARY: summaryFile },
			timeoutMs: 30_000,
		},
	);
	expect(ok.status).toBe(0);
	expect(ok.stdout).toContain("node Vitest timing:");
	expect(readFileSync(summaryFile, "utf8")).toContain("node Vitest timing:");
}, 40_000);

test("test-lib utility helpers produce no direct stdout/stderr on success", async ({ onTestFinished }) => {
	const streams = spyStreams();
	try {
		const clock = new FakeClock(1_000);
		let fired = false;
		clock.setTimeout(() => {
			fired = true;
		}, 10);
		clock.advance(10);
		expect(fired).toBe(true);
		const d = deferred<string>();
		d.resolve("ok");
		expect(await d.promise).toBe("ok");
		expect(streams.stdout()).toBe("");
		expect(streams.stderr()).toBe("");
		// makeGitFixture uses execFileSync inheriting stderr; git clone of an empty bare repo emits a stderr warning.
		const fixture = makeGitFixture(onTestFinished);
		const branch = git(fixture.repo, "rev-parse", "--abbrev-ref", "HEAD").trim();
		expect(branch).toBe("main");
		expect(streams.stdout()).toBe("");
	} finally {
		streams.restore();
	}
});

test("non-package Python scripts emit expected CLI stdout/stderr and file outputs", async ({ onTestFinished }) => {
	const root = makeTestTempDir("audit-r3-scripts-", onTestFinished);

	// scripts/coverage.py in empty dir: writes artifacts/coverage.md and logs failure to stderr
	const covDir = join(root, "cov");
	mkdirSync(covDir);
	const cov = await runTree("python3", [join(REPO_ROOT, "scripts/coverage.py")], {
		cwd: covDir,
		timeoutMs: 15_000,
	});
	expect(cov.status).not.toBe(0);
	expect(existsSync(join(covDir, "artifacts/coverage.md"))).toBe(true);
	expect(readFileSync(join(covDir, "artifacts/coverage.md"), "utf8")).toContain("**Failed**");
	expect(cov.stderr).toContain("**Failed**");

	// scripts/doctor.py on empty temp agent dir: JSON mode and plain text mode
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	const docJson = await runTree("python3", [join(REPO_ROOT, "scripts/doctor.py"), "--agent-dir", agentDir, "--json"], {
		cwd: REPO_ROOT,
		timeoutMs: 15_000,
	});
	expect(docJson.status).toBe(1);
	const parsed = JSON.parse(docJson.stdout) as { ok: boolean; checks: unknown[] };
	expect(parsed.ok).toBe(false);
	expect(Array.isArray(parsed.checks)).toBe(true);
	expect(docJson.stderr).toBe("");

	const docText = await runTree("python3", [join(REPO_ROOT, "scripts/doctor.py"), "--agent-dir", agentDir], {
		cwd: REPO_ROOT,
		timeoutMs: 15_000,
	});
	expect(docText.status).toBe(1);
	expect(docText.stdout).toContain("FAIL");
	expect(docText.stderr).toBe("");

	// scripts/installer.py configure with missing plan-access file: logs error to stderr, empty stdout
	const inst = await runTree(
		"python3",
		["-m", "scripts.installer", "configure", "--agent-dir", agentDir, "--plan-access", join(root, "missing-plan.json")],
		{ cwd: REPO_ROOT, timeoutMs: 15_000 },
	);
	expect(inst.status).toBe(1);
	expect(inst.stdout).toBe("");
	expect(inst.stderr).toContain("Pi configuration:");

	// scripts/packages.py archive on empty dir: raises ValueError on stderr, empty stdout; --help writes usage to stdout
	const pkgsHelp = await runTree("python3", [join(REPO_ROOT, "scripts/packages.py"), "--help"], {
		cwd: REPO_ROOT,
		timeoutMs: 15_000,
	});
	expect(pkgsHelp.status).toBe(0);
	expect(pkgsHelp.stdout).toContain("usage:");
	expect(pkgsHelp.stderr).toBe("");
	const emptyArchives = join(root, "archives");
	mkdirSync(emptyArchives);
	const pkgsErr = await runTree("python3", [join(REPO_ROOT, "scripts/packages.py"), "archive", emptyArchives], {
		cwd: REPO_ROOT,
		timeoutMs: 15_000,
	});
	expect(pkgsErr.status).not.toBe(0);
	expect(pkgsErr.stdout).toBe("");
	expect(pkgsErr.stderr).toContain("unexpected or incomplete archive set");
}, 45_000);
