/** A real package agent's scope, not a stub parser's interpretation of its frontmatter. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { makeGitFixture } from "@nredd/pi-test-lib/git";
import type { Harness } from "@nredd/pi-test-lib/harness";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { agentStack, ask, closeAgentStack, listTools, report, unavailable } from "./agents-support.ts";
import { isolateStackHome } from "./support.ts";

let home: Awaited<ReturnType<typeof isolateStackHome>>;
let h: Harness;
let fixture: ReturnType<typeof makeGitFixture>;
let removeFixture: (() => void) | undefined;
beforeAll(async () => {
	home = await isolateStackHome();
	fixture = makeGitFixture((cleanup) => {
		removeFixture = cleanup;
	});
});
beforeEach(async () => {
	// Read tools must use provisioned rg/fd, never a live latest-release download.
	vi.stubEnv("PI_OFFLINE", "1");
	h = await agentStack(home.root);
});
afterEach(async () => {
	try {
		if (h) await closeAgentStack(h);
	} finally {
		vi.unstubAllEnvs();
	}
});
afterAll(async () => {
	try {
		removeFixture?.();
	} finally {
		await home.cleanup();
	}
});

it("reviewer exposes only read under isolated portable-evidence mode", async () => {
	const answer = await ask(h, "code-reviewer", [listTools]);
	expect(answer.startsWith("TOOLS "), answer).toBe(true);
	expect(answer.slice(6).trim().split(",").sort()).toEqual(["read"]);
});

it("reviewer executes read and rejects git/search tools", async () => {
	// Shared TS equivalent of tests/integration/harness/git_fixture.py, with a real bare remote.
	const { repo } = fixture;
	const readAnswer = await ask(h, "code-reviewer", [toolCall("read", { path: join(repo, "a.txt") }), report]);
	expect(readAnswer.startsWith("REPORT\n"), readAnswer).toBe(true);
	expect(readAnswer, "read").toContain("one");
	expect(readAnswer).not.toMatch(unavailable());
	const blocked: { name: string; args: Parameters<typeof toolCall>[1] }[] = [
		{ name: "git_diff", args: { cwd: repo } },
		{ name: "git_show", args: { cwd: repo, rev: "HEAD" } },
		{ name: "git_log", args: { cwd: repo } },
		{ name: "git_status", args: { cwd: repo } },
		{ name: "grep", args: { pattern: "two", path: join(repo, "a.txt") } },
		{ name: "find", args: { pattern: "a.txt", path: repo } },
	];
	for (const entry of blocked) {
		const answer = await ask(h, "code-reviewer", [toolCall(entry.name, entry.args), report]);
		expect(answer, entry.name).toMatch(unavailable(entry.name));
	}
});

it("reviewer rejects every explicit mutation", async () => {
	const path = join(home.root, "protected.txt");
	const original = "REVIEWER MUST NOT CHANGE THIS\n";
	writeFileSync(path, original);
	const calls: { name: string; args: Parameters<typeof toolCall>[1] }[] = [
		{ name: "edit", args: { path, oldText: original, newText: "CORRUPTED" } },
		{ name: "write", args: { path, content: "CORRUPTED\n" } },
		{ name: "bash", args: { command: `printf CORRUPTED > ${path}` } },
		{ name: "git_commit", args: { subject: "Corrupt fixture", paths: [path], push: false } },
		{ name: "git_worktree_add", args: { branch: "reviewer-mutation" } },
		{ name: "git_worktree_remove", args: { path: home.root, force: true } },
		{ name: "git_worktree_prune", args: { dry_run: false } },
	];
	for (const { name, args } of calls) {
		const answer = await ask(h, "code-reviewer", [toolCall(name, args), report]);
		expect(answer).toMatch(unavailable(name));
		expect(readFileSync(path, "utf8"), name).toBe(original);
	}
});
