/** A real package agent's scope, not a stub parser's interpretation of its frontmatter. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { makeGitFixture } from "@nredd/pi-test-lib/git";
import type { Harness } from "@nredd/pi-test-lib/harness";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
	isolateResearchPackages,
	isolateStackHome,
	loadExtension,
	packageDir,
} from "../../../subagents/tests/host/support.ts";
import { agentStack, ask, closeAgentStack, listTools, report, unavailable } from "./agents-support.ts";

let home: ReturnType<typeof isolateStackHome>;
let restoreDependencies: (() => void) | undefined;
let h: Harness;
let fixture: ReturnType<typeof makeGitFixture>;
let removeFixture: (() => void) | undefined;
beforeAll(async () => {
	home = isolateStackHome();
	restoreDependencies = isolateResearchPackages(home.root);
	fixture = makeGitFixture((cleanup) => {
		removeFixture = cleanup;
	});
});
beforeEach(async () => {
	// Read tools must use provisioned rg/fd, never a live latest-release download.
	vi.stubEnv("PI_OFFLINE", "1");
	h = await agentStack(home.root, {
		factories: [await loadExtension("web-access")],
		packages: [packageDir("web-access")],
	});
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
		restoreDependencies?.();
		home.cleanup();
	}
});

it.each(["review-standards", "review-spec"])(
	"reviewer %s exposes read-only file, git, and web tools without edit, write, or shell",
	async (type) => {
		const answer = await ask(h, type, [listTools]);
		expect(answer.startsWith("TOOLS "), answer).toBe(true);
		expect(answer.slice(6).trim().split(",").sort()).toEqual([
			"SubagentWorkflow",
			"fetch_content",
			"find",
			"get_search_content",
			"git_diff",
			"git_log",
			"git_show",
			"git_status",
			"grep",
			"read",
			"source_check",
			"web_search",
		]);
	},
);

it("reviewer review-coherence exposes read-only file and git tools without web, edit, write, or shell", async () => {
	const answer = await ask(h, "review-coherence", [listTools]);
	expect(answer.startsWith("TOOLS "), answer).toBe(true);
	expect(answer.slice(6).trim().split(",").sort()).toEqual([
		"SubagentWorkflow",
		"find",
		"git_diff",
		"git_log",
		"git_show",
		"git_status",
		"grep",
		"read",
	]);
});

it("reviewer executes read-only file and git inspection tools", async () => {
	// The checkout has a real bare remote.
	const { repo } = fixture;
	const calls: { name: string; args: Parameters<typeof toolCall>[1]; expectText?: string }[] = [
		{ name: "read", args: { path: join(repo, "a.txt") }, expectText: "one" },
		{ name: "git_diff", args: { cwd: repo } },
		{ name: "git_show", args: { cwd: repo, rev: "HEAD" } },
		{ name: "git_log", args: { cwd: repo } },
		{ name: "git_status", args: { cwd: repo } },
		{ name: "grep", args: { pattern: "one", path: join(repo, "a.txt") }, expectText: "one" },
		{ name: "find", args: { pattern: "a.txt", path: repo }, expectText: "a.txt" },
	];
	for (const entry of calls) {
		const answer = await ask(h, "review-standards", [toolCall(entry.name, entry.args), report]);
		expect(answer.startsWith("REPORT\n"), entry.name).toBe(true);
		expect(answer, entry.name).not.toMatch(unavailable());
		if (entry.expectText) expect(answer, entry.name).toContain(entry.expectText);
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
		const answer = await ask(h, "review-standards", [toolCall(name, args), report]);
		expect(answer).toMatch(unavailable(name));
		expect(readFileSync(path, "utf8"), name).toBe(original);
	}
	for (const type of ["review-standards", "review-spec", "review-coherence"]) {
		const workflowAnswer = await ask(h, type, [toolCall("SubagentWorkflow", { script: "print(1)" }), report]);
		expect(workflowAnswer, type).toContain("Workflows are not available inside a subagent");
	}
});
