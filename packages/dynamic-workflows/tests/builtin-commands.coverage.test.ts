import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, onTestFinished, test, vi } from "vitest";
import {
	captureCommandPrefix,
	classifyCodeReviewArtifact,
	parseDiffNumstat,
	registerBuiltinWorkflows,
} from "../src/builtin-commands.js";
import { MAX_DIFF_CHARS } from "../src/code-review.js";
import type { WorkflowManager } from "../src/workflow-manager.js";
import type { SavedWorkflow, WorkflowStorage } from "../src/workflow-saved.js";
import { makeCommandRegistryPi, makeNotifyCtx } from "./fixtures/mock-pi.js";

/** What a scripted child process does; `error` models a spawn failure with an arbitrary rejection value. */
interface ChildOutcome {
	stdout?: string;
	stderr?: string;
	code?: number;
	error?: unknown;
}

const hooks = vi.hoisted(() => ({
	spawn: undefined as undefined | ((command: string, args: string[]) => unknown),
	builtin: undefined as undefined | ((name: string) => unknown),
}));

// Delegating wrappers: every call goes to the real implementation unless a test scripts it.
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	const { EventEmitter } = await import("node:events");
	const { PassThrough } = await import("node:stream");
	return {
		...actual,
		spawn: (command: string, args: string[], options: never) => {
			const outcome = hooks.spawn?.(command, args) as ChildOutcome | undefined;
			if (!outcome) return actual.spawn(command, args, options);
			const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
			setImmediate(() => {
				if (outcome.error !== undefined) {
					child.emit("error", outcome.error);
					return;
				}
				child.stdout.end(outcome.stdout ?? "");
				child.stderr.end(outcome.stderr ?? "");
				setTimeout(() => child.emit("close", outcome.code ?? 0, null), 5);
			});
			return child;
		},
	};
});
vi.mock("../src/builtin-workflows.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/builtin-workflows.js")>();
	return {
		...actual,
		findBuiltinWorkflow: (name: string) => (hooks.builtin ? hooks.builtin(name) : actual.findBuiltinWorkflow(name)),
	};
});

afterEach(() => {
	hooks.spawn = undefined;
	hooks.builtin = undefined;
});

const NODE = process.execPath;

function makeFakeStorage(saved: Record<string, Pick<SavedWorkflow, "script" | "parameters">>): WorkflowStorage {
	return {
		load(name: string) {
			const entry = saved[name];
			if (!entry) return null;
			return {
				name,
				description: "saved override",
				script: entry.script,
				parameters: entry.parameters,
				location: "project",
				source: "user",
				path: `/fake/${name}.json`,
				savedAt: new Date(0).toISOString(),
			};
		},
		save() {
			throw new Error("unused");
		},
		list() {
			return [];
		},
		delete() {
			return false;
		},
		rename() {
			throw new Error("unused");
		},
	};
}

function makeFakeManager() {
	const started: Array<{ script: string; args: unknown }> = [];
	const manager = {
		startInBackground(script: string, args?: unknown) {
			started.push({ script, args });
			return { runId: `run-${started.length}`, promise: new Promise(() => {}) };
		},
	} as unknown as WorkflowManager;
	return { manager, started };
}

function git(repo: string, args: string[]): string {
	return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** A repo with one commit per entry of `commits` (each a path -> content map). */
async function makeRepo(...commits: Record<string, string>[]): Promise<string> {
	const repo = makeOwnedTempDir("pi-builtin-commands-coverage-").dir;
	onTestFinished(() => rm(repo, { recursive: true, force: true }));
	git(repo, ["init", "-q"]);
	for (const files of commits) {
		for (const [path, content] of Object.entries(files)) await writeFile(join(repo, path), content);
		git(repo, ["add", "-A"]);
		git(repo, ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm", "c"]);
	}
	return repo;
}

type Handler = (args: string, ctx: unknown) => Promise<void>;

function setup(opts: { cwd?: string; saved?: Parameters<typeof makeFakeStorage>[0]; manager?: WorkflowManager } = {}) {
	const { pi, commands } = makeCommandRegistryPi();
	const fake = makeFakeManager();
	registerBuiltinWorkflows(pi, {
		cwd: opts.cwd ?? "/nonexistent-cwd",
		manager: opts.manager ?? fake.manager,
		storage: makeFakeStorage(opts.saved ?? {}),
	});
	const handler = (name: string) => commands.find((c) => c.name === name)?.handler as unknown as Handler;
	return { handler, started: fake.started, ...makeNotifyCtx() };
}

const SCOPED = (args: string[]) => args.includes("--literal-pathspecs");
const NUMSTAT = (args: string[]) => args.includes("--numstat");
const DIFF_TEXT = "diff --git a/src/a.ts b/src/a.ts\n+changed\n";

// ---------------------------------------------------------------- captureCommandPrefix

test("captureCommandPrefix rejects a non-positive or non-integer maxChars", async () => {
	for (const maxChars of [0, -1, 1.5, Number.NaN]) {
		await assert.rejects(captureCommandPrefix(NODE, ["-e", ""], { cwd: process.cwd(), maxChars }), /maxChars must be/);
	}
});

test("captureCommandPrefix reports a failing exit code with bounded stderr and a truncation note", async () => {
	const script = `
		const fs = require("node:fs");
		let n = 0;
		const timer = setInterval(() => {
			fs.writeSync(2, "e".repeat(20000));
			if (++n === 4) { clearInterval(timer); process.exit(3); }
		}, 10);
	`;
	const error = await captureCommandPrefix(NODE, ["-e", script], { cwd: process.cwd(), maxChars: 10 }).then(
		() => assert.fail("expected rejection"),
		(e: Error) => e,
	);
	assert.match(error.message, /failed with exit code 3: e+ \[stderr truncated\]$/);
	// 32_000 retained stderr characters, not the 80_000 written.
	assert.ok(error.message.length < 33_000);
});

test("captureCommandPrefix reports a short stderr without a truncation note, and a bare exit code without detail", async () => {
	await assert.rejects(
		captureCommandPrefix(NODE, ["-e", 'process.stderr.write("short problem\\n"); process.exit(2)'], {
			cwd: process.cwd(),
			maxChars: 10,
		}),
		(e: Error) => /failed with exit code 2: short problem$/.test(e.message),
	);
	await assert.rejects(
		captureCommandPrefix(NODE, ["-e", "process.exit(5)"], { cwd: process.cwd(), maxChars: 10 }),
		(e: Error) => e.message.endsWith("failed with exit code 5"),
	);
});

test("captureCommandPrefix reports a signal termination", async () => {
	await assert.rejects(
		captureCommandPrefix(NODE, ["-e", 'process.kill(process.pid, "SIGKILL")'], { cwd: process.cwd(), maxChars: 10 }),
		/failed with signal SIGKILL/,
	);
});

test("captureCommandPrefix rejects when the command cannot be spawned", async () => {
	await assert.rejects(
		captureCommandPrefix("definitely-not-a-real-binary-xyz", [], { cwd: process.cwd(), maxChars: 10 }),
		/ENOENT|Executable not found/,
	);
});

// ---------------------------------------------------------------- parseDiffNumstat / classify

test("parseDiffNumstat handles empty output and rejects malformed records", () => {
	assert.deepEqual(parseDiffNumstat(""), []);
	assert.throws(() => parseDiffNumstat("nonsense\0"), /record 1 is malformed/);
	assert.throws(() => parseDiffNumstat("1\t2\0"), /record 1 is malformed/);
	assert.throws(() => parseDiffNumstat("1\t2\t\0"), /unsupported path/);
	assert.throws(() => parseDiffNumstat("1\tx\tfile\0"), /invalid line counts/);
	assert.throws(() => parseDiffNumstat("99999999999999999999\t1\tfile\0"), /exceeds safe integer limits/);
	assert.throws(() => parseDiffNumstat("1\t99999999999999999999\tfile\0"), /exceeds safe integer limits/);
});

test("classifyCodeReviewArtifact recognizes source maps of every script and style flavor", () => {
	for (const name of ["a.js.map", "a.mjs.map", "a.cjs.map", "a.css.map"]) {
		assert.equal(classifyCodeReviewArtifact(`src/${name}`), "source map");
	}
	assert.equal(classifyCodeReviewArtifact("a.map"), undefined);
});

// ---------------------------------------------------------------- code-review: diff sources

test("bare code-review with no changes reports an empty diff", async () => {
	const repo = await makeRepo({ "a.ts": "one\n" });
	const t = setup({ cwd: repo });
	await t.handler("code-review")("", t.ctx);
	assert.equal(t.started.length, 0);
	assert.deepEqual(t.notified, [{ message: "No diff output from: git diff HEAD", type: "warning" }]);
});

test("bare code-review with changes but no artifacts reviews the plain diff", async () => {
	const repo = await makeRepo({ "a.ts": "one\n" });
	await writeFile(join(repo, "a.ts"), "two\n");
	const t = setup({ cwd: repo });
	await t.handler("code-review")("", t.ctx);
	assert.equal(t.started.length, 1);
	const args = t.started[0].args as { diff: string; diffSource: string };
	assert.equal(args.diffSource, "git diff HEAD");
	assert.match(args.diff, /\+two/);
});

test("code-review accepts a revision range", async () => {
	const repo = await makeRepo({ "a.ts": "one\n" }, { "a.ts": "two\n" });
	const t = setup({ cwd: repo });
	await t.handler("code-review")("HEAD~1..HEAD", t.ctx);
	const args = t.started[0].args as { diff: string; diffSource: string };
	assert.equal(args.diffSource, "git diff HEAD~1..HEAD");
	assert.match(args.diff, /\+two/);
});

test("code-review reports a failing explicit diff command", async () => {
	const repo = await makeRepo({ "a.ts": "one\n" });
	const t = setup({ cwd: repo });
	await t.handler("code-review")("nope..alsonope", t.ctx);
	assert.equal(t.started.length, 0);
	assert.equal(t.notified.length, 1);
	assert.equal(t.notified[0].type, "error");
	assert.match(t.notified[0].message, /^Failed to get diff \(git diff nope\.\.alsonope\): git failed with exit code/);
});

test("code-review truncates a diff past MAX_DIFF_CHARS with a visible warning", async () => {
	const repo = await makeRepo({ "a.ts": "one\n" });
	await writeFile(join(repo, "a.ts"), `${"x".repeat(MAX_DIFF_CHARS + 500)}\n`);
	const t = setup({ cwd: repo });
	await t.handler("code-review")("", t.ctx);
	const warning = t.notified.find((n) => /truncated to the first/.test(n.message));
	assert.ok(warning);
	assert.equal(warning.type, "warning");
	assert.equal((t.started[0].args as { diff: string }).diff.length, MAX_DIFF_CHARS);
});

test("code-review with a pull request number reads `gh pr diff`", async () => {
	const calls: [string, string[]][] = [];
	hooks.spawn = (command, args) => {
		calls.push([command, args]);
		return { stdout: DIFF_TEXT };
	};
	const t = setup();
	await t.handler("code-review")("42", t.ctx);
	assert.deepEqual(calls, [["gh", ["pr", "diff", "42"]]]);
	assert.equal((t.started[0].args as { diffSource: string }).diffSource, "gh pr diff 42");
});

// ---------------------------------------------------------------- code-review: auto-scope failure modes

/** Numstat for one reviewable file, one skipped artifact and (optionally) skipped/included binaries. */
const MIXED_NUMSTAT = [
	"2\t1\tsrc/a.ts",
	"-\t-\tassets/logo.png",
	"300\t0\tcoverage/lcov.info",
	"-\t-\tcoverage/data.bin",
	"",
].join("\0");

test("auto-scope notice counts binaries and tolerates binary entries in the reviewed set", async () => {
	hooks.spawn = (_command, args) => {
		if (NUMSTAT(args)) return { stdout: MIXED_NUMSTAT };
		return { stdout: DIFF_TEXT };
	};
	const t = setup();
	await t.handler("code-review")("", t.ctx);
	const notice = t.notified.find((n) => n.message.startsWith("Auto-scope:"));
	assert.ok(notice);
	assert.match(notice.message, /reviewing 2 tracked files \(~3 changed lines\)/);
	assert.match(notice.message, /skipped 2 high-confidence artifacts \(~300 changed lines; 1 binary\)/);
	assert.match(notice.message, /Rules: coverage output: 2\./);
	assert.equal(t.started.length, 1);
});

test("auto-scope falls back to the full diff when tracked-change metadata is too large", async () => {
	hooks.spawn = (_command, args) => (NUMSTAT(args) ? { stdout: "x".repeat(2_000_001) } : { stdout: DIFF_TEXT });
	const t = setup();
	await t.handler("code-review")("", t.ctx);
	assert.match(
		t.notified[0].message,
		/^Auto-scope unavailable \(tracked-change metadata exceeds 2,000,000 characters\)/,
	);
	assert.equal(t.notified[0].type, "warning");
	assert.equal((t.started[0].args as { diffSource: string }).diffSource, "git diff HEAD");
});

test("auto-scope falls back when it would select too many paths", async () => {
	const files = Array.from({ length: 4097 }, (_, i) => `1\t0\tsrc/f${i}.ts\0`).join("");
	hooks.spawn = (_command, args) =>
		NUMSTAT(args) ? { stdout: `${files}1\t0\tcoverage/x.json\0` } : { stdout: DIFF_TEXT };
	const t = setup();
	await t.handler("code-review")("", t.ctx);
	assert.match(t.notified[0].message, /auto-scope selected 4,097 paths \(limit 4096\)/);
	assert.equal(t.started.length, 1);
});

test("auto-scope falls back when the path arguments would be too large", async () => {
	const dir = "d".repeat(200);
	const files = Array.from({ length: 1400 }, (_, i) => `1\t0\t${dir}/${i}.ts\0`).join("");
	hooks.spawn = (_command, args) =>
		NUMSTAT(args) ? { stdout: `${files}1\t0\tcoverage/x.json\0` } : { stdout: DIFF_TEXT };
	const t = setup();
	await t.handler("code-review")("", t.ctx);
	assert.match(t.notified[0].message, /auto-scope path arguments use [\d,]+ bytes \(limit 262,144\)/);
	assert.equal(t.started.length, 1);
});

test("a failing scoped diff retries the full diff, truncating a long error message", async () => {
	hooks.spawn = (_command, args) => {
		if (NUMSTAT(args)) return { stdout: MIXED_NUMSTAT };
		if (SCOPED(args)) return { code: 1, stderr: "s".repeat(700) };
		return { stdout: DIFF_TEXT };
	};
	const t = setup();
	await t.handler("code-review")("", t.ctx);
	assert.match(
		t.notified[0].message,
		/^Auto-scoped diff failed \(git failed with exit code 1: s{450,}…\); retrying the full/,
	);
	assert.equal(t.notified[0].type, "warning");
	assert.equal((t.started[0].args as { diffSource: string }).diffSource, "git diff HEAD");
	assert.equal(
		t.notified.some((n) => n.message.startsWith("Auto-scope:")),
		false,
		"the notice describes a scope that is no longer in effect",
	);
});

test("a failing scoped diff and a failing retry report the retry's error", async () => {
	hooks.spawn = (_command, args) => (NUMSTAT(args) ? { stdout: MIXED_NUMSTAT } : { code: 1, stderr: "nope" });
	const t = setup();
	await t.handler("code-review")("", t.ctx);
	assert.equal(t.started.length, 0);
	assert.equal(t.notified.at(-1)?.type, "error");
	assert.match(
		t.notified.at(-1)?.message ?? "",
		/^Failed to get diff \(git diff HEAD\): git failed with exit code 1: nope$/,
	);
});

test("an empty scoped diff retries the full diff", async () => {
	hooks.spawn = (_command, args) => {
		if (NUMSTAT(args)) return { stdout: MIXED_NUMSTAT };
		return { stdout: SCOPED(args) ? "  \n" : DIFF_TEXT };
	};
	const t = setup();
	await t.handler("code-review")("", t.ctx);
	assert.match(t.notified[0].message, /^Auto-scoped diff became empty/);
	assert.equal((t.started[0].args as { diffSource: string }).diffSource, "git diff HEAD");
});

test("an empty scoped diff followed by a failing retry reports the retry's error", async () => {
	hooks.spawn = (_command, args) => {
		if (NUMSTAT(args)) return { stdout: MIXED_NUMSTAT };
		return SCOPED(args) ? { stdout: "" } : { code: 128, stderr: "fatal" };
	};
	const t = setup();
	await t.handler("code-review")("", t.ctx);
	assert.equal(t.started.length, 0);
	assert.match(t.notified.at(-1)?.message ?? "", /^Failed to get diff \(git diff HEAD\): .*fatal$/);
});

test("a non-Error spawn failure is reported verbatim", async () => {
	hooks.spawn = () => ({ error: "plain string failure" });
	const t = setup();
	await t.handler("code-review")("some/path", t.ctx);
	assert.deepEqual(t.notified, [
		{ message: "Failed to get diff (git diff HEAD -- some/path): plain string failure", type: "error" },
	]);
});

// ---------------------------------------------------------------- handlers: registry, shadows, failures

test("a handler without a manager throws a clear error", async () => {
	const { pi, commands } = makeCommandRegistryPi();
	registerBuiltinWorkflows(pi, { cwd: "/nonexistent-cwd", storage: makeFakeStorage({}) });
	const handler = commands.find((c) => c.name === "adversarial-review")?.handler as unknown as Handler;
	await assert.rejects(handler("task", makeNotifyCtx().ctx), /no WorkflowManager/);
});

test("without cwd options the process directory and its saved workflows are used", async () => {
	const { pi, commands } = makeCommandRegistryPi();
	const { manager, started } = makeFakeManager();
	registerBuiltinWorkflows(pi, { manager });
	const handler = commands.find((c) => c.name === "adversarial-review")?.handler as unknown as Handler;
	await handler("task", makeNotifyCtx().ctx);
	assert.equal(started.length, 1);
});

test("saved workflows shadow adversarial-review and code-review", async () => {
	const t = setup({
		saved: {
			"adversarial-review": { script: "export const meta = { name: 'a', description: 'a' }" },
			"code-review": { script: "export const meta = { name: 'c', description: 'c' }" },
		},
	});
	await t.handler("adversarial-review")("anything", t.ctx);
	await t.handler("code-review")("anything", t.ctx);
	assert.deepEqual(
		t.started.map((s) => s.script.match(/name: '(\w)'/)?.[1]),
		["a", "c"],
	);
	assert.equal((t.started[0].args as Record<string, unknown>).task, "anything");
});

test("a shadow of multi-perspective keeps its own secondary default when only a topic is given", async () => {
	const t = setup({
		saved: {
			"multi-perspective": {
				script: "export const meta = { name: 'm', description: 'm' }",
				parameters: { perspectives: { default: ["x", "y"] } as never },
			},
		},
	});
	await t.handler("multi-perspective")("topic-only", t.ctx);
	await t.handler("multi-perspective")("topic extra1 extra2", t.ctx);
	const [lone, extra] = t.started.map((s) => s.args as Record<string, unknown>);
	assert.equal(lone.topic, "topic-only");
	assert.deepEqual(lone.perspectives, ["x", "y"]);
	assert.equal(extra.topic, "topic");
	assert.deepEqual(extra.perspectives, ["x", "y"], "an existing value is not overwritten by positional tokens");
});

test("a quoted empty argument is kept as an empty token", async () => {
	const t = setup({ saved: { "codebase-audit": { script: "export const meta = { name: 'c', description: 'c' }" } } });
	await t.handler("codebase-audit")('"" check', t.ctx);
	assert.equal((t.started[0].args as Record<string, unknown>).scope, "");
});

test("a non-Error startInBackground failure is reported as text", async () => {
	const manager = {
		startInBackground() {
			throw "lease exploded";
		},
	} as unknown as WorkflowManager;
	const t = setup({ manager });
	await t.handler("adversarial-review")("task", t.ctx);
	assert.deepEqual(t.notified, [{ message: "adversarial-review failed to start: lease exploded", type: "error" }]);
});

test("a built-in missing from the registry is surfaced as a warning, not a throw", async () => {
	hooks.builtin = () => undefined;
	const t = setup();
	await t.handler("deep-research")("question", t.ctx);
	assert.equal(t.started.length, 0);
	assert.deepEqual(t.notified, [
		{ message: '/deep-research: internal error: no built-in workflow registered for "deep-research"', type: "warning" },
	]);
});

test("a built-in whose resolution fails stops every command with a warning", async () => {
	hooks.builtin = () => ({
		resolve() {
			throw "resolution refused";
		},
	});
	hooks.spawn = () => ({ stdout: DIFF_TEXT });
	const t = setup();
	const cases: [string, string][] = [
		["deep-research", "question"],
		["adversarial-review", "task"],
		["code-review", "9"],
		["multi-perspective", "topic"],
		["codebase-audit", "scope check"],
	];
	for (const [name, args] of cases) await t.handler(name)(args, t.ctx);
	assert.equal(t.started.length, 0);
	assert.deepEqual(
		t.notified.map((n) => n.message),
		cases.map(([name]) => `/${name}: resolution refused`),
	);
});
