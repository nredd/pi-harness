/** Coverage for worktree naming and teardown edges: unslugged names, no-op removal and non-Error git failures. */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeAll, describe, it, onTestFinished, vi } from "vitest";

const failure = vi.hoisted(() => ({ with: undefined as unknown }));

let createWorktree: typeof import("../src/worktree.js").createWorktree;
let removeWorktree: typeof import("../src/worktree.js").removeWorktree;

// The suite setup already loaded src/worktree.ts, so mock child_process and load one fresh instance that
// every test in this file shares (a second instance would replace the first one's coverage).
beforeAll(async () => {
	vi.resetModules();
	vi.doMock("node:child_process", async (importOriginal) => {
		const actual = await importOriginal<typeof import("node:child_process")>();
		const { promisify } = await import("node:util");
		const real = promisify(actual.execFile);
		const execFile = Object.assign(actual.execFile.bind(actual), {
			[promisify.custom]: async (...args: Parameters<typeof real>) => {
				if (failure.with !== undefined) throw failure.with;
				return real(...args);
			},
		});
		return { ...actual, execFile };
	});
	({ createWorktree, removeWorktree } = await import("../src/worktree.js"));
});

afterEach(() => {
	failure.with = undefined;
});

function repo(): string {
	const dir = makeTestTempDir("dw-worktree-cov-", onTestFinished);
	const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
	git("init", "-q");
	git("config", "user.email", "t@t.t");
	git("config", "user.name", "t");
	writeFileSync(join(dir, "file.txt"), "base\n");
	git("add", ".");
	git("commit", "-q", "-m", "init");
	return dir;
}

describe("worktree edges", () => {
	it("names a worktree 'agent' when the label has no usable characters, and removes it without a branch", async () => {
		const dir = repo();
		const wt = await createWorktree(dir, "!!!");
		assert.equal(wt.isolated, true);
		assert.match(basename(wt.cwd), /^agent-/);
		await removeWorktree({ ...wt, branch: undefined });
		assert.equal(execFileSync("git", ["-C", dir, "worktree", "list"], { encoding: "utf8" }).includes(wt.cwd), false);
	});

	it("does nothing for a worktree that was never isolated", async () => {
		await removeWorktree({ isolated: false, cwd: "/nowhere" });
	});

	it("reports a git failure that is not an Error by its string form", async () => {
		failure.with = "git exploded";
		const wt = await createWorktree("/anywhere", "x");
		assert.equal(wt.isolated, false);
		assert.equal(wt.reason, "not a git repository");
	});
});
