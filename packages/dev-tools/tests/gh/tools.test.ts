import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "@nredd/pi-test-lib/git";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { registerGhTools } from "../../src/gh/index.ts";
import { createToolHost } from "../fixtures/tool-host.ts";

const FAKE = join(import.meta.dirname, "..", "fixtures", "gh", "fake-gh.mjs");
const TOOLS = [
	"gh_issue_view",
	"gh_issue_list",
	"gh_pr_view",
	"gh_pr_list",
	"gh_pr_diff",
	"gh_pr_checks",
	"gh_run_view",
	"gh_api",
];
const mock = createToolHost();
let work: string;
let log: string;
let dispose: (() => void) | undefined;

beforeAll(() => {
	work = makeTestTempDir("pi-dev-tools-gh-", (cleanup) => {
		dispose = cleanup;
	});
	log = join(work, "argv.log");
	git(work, "init", "-q");
	git(work, "remote", "add", "origin", "https://github.com/o/r.git");
	registerGhTools(mock.pi, { ghBin: FAKE });
});
afterAll(() => dispose?.());
afterEach(() => {
	for (const key of ["FAKE_GH_MODE", "FAKE_GH_LOG", "FAKE_GH_RL", "GH_TOKEN", "GH_DEBUG"]) delete process.env[key];
	rmSync(log, { force: true });
});

const argv = () => readFileSync(log, "utf8").trim().split("\n");
const use = (mode: string) => {
	process.env.FAKE_GH_MODE = mode;
	process.env.FAKE_GH_LOG = log;
};

describe("registration", () => {
	it("annotates every tool read-only so Plan mode admits it", () => {
		for (const name of TOOLS) {
			const tool = mock.tools.get(name);
			expect(tool, name).toBeDefined();
			expect(tool?.annotations, name).toMatchObject({
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
			});
		}
	});

	it("exposes no tool that can mutate", () => {
		const ghTools = [...mock.tools.keys()].filter((n) => n.startsWith("gh_"));
		expect(ghTools.sort()).toEqual([...TOOLS].sort());
		for (const name of ghTools) {
			const schema = mock.tools.get(name)?.parameters as unknown as { properties: object };
			const props = Object.keys(schema.properties);
			expect(props, name).not.toEqual(expect.arrayContaining(["args", "command", "subcommand", "body", "fields"]));
		}
	});
});

describe("argv", () => {
	it("builds the fixed read argv for each tool", async () => {
		use("ok");
		await mock.call("gh_issue_view", { number: 5, comments: true, repo: "o/r" }, work);
		await mock.call("gh_issue_list", { state: "all", label: "bug", limit: 7 }, work);
		await mock.call("gh_pr_view", { number: 6, reviews: true, files: true }, work);
		await mock.call("gh_pr_list", { state: "merged", base: "main", search: "x y" }, work);
		await mock.call("gh_pr_diff", { number: 6, files_only: true }, work);
		await mock.call("gh_pr_checks", { number: 6 }, work);
		await mock.call("gh_run_view", { run_id: 9, log_failed: true, job: 3 }, work);
		await mock.call("gh_api", { path: "repos/o/r/pulls/1/comments?per_page=5" }, work);
		const lines = argv();
		expect(lines[0]).toMatch(/^issue view 5 --json=number,.*,url,comments --repo=github\.com\/o\/r$/);
		expect(lines[1]).toBe(
			"issue list --json=number,title,state,labels,author,updatedAt,url --state=all --limit=7 --label=bug",
		);
		expect(lines[2]).toMatch(/^pr view 6 --json=number,.*,reviews,files$/);
		expect(lines[3]).toMatch(/^pr list --json=.* --state=merged --limit=30 --search=x y --base=main$/);
		expect(lines[4]).toBe("pr diff 6 --color=never --name-only");
		expect(lines[5]).toMatch(/^pr checks 6 --json=name,state,bucket,workflow,link,startedAt,completedAt$/);
		expect(lines[6]).toBe("run view 9 --job=3 --log-failed");
		expect(lines[7]).toBe("api --hostname github.com --method GET -- repos/o/r/pulls/1/comments?per_page=5");
	});

	it("never prompts or debug-logs, even when the caller env asks", async () => {
		use("ok");
		process.env.GH_DEBUG = "api";
		const r = await mock.call("gh_issue_view", { number: 1 }, work);
		expect(mock.text(r)).toContain('"debug":"unset"');
	});
});

describe("defaults", () => {
	it("builds minimal argv when optional parameters are omitted", async () => {
		use("ok");
		await mock.call("gh_pr_view", { number: 2, comments: true }, work);
		await mock.call("gh_pr_view", { number: 2 }, work);
		await mock.call("gh_pr_list", {}, work);
		await mock.call("gh_run_view", { run_id: 4 }, work);
		await mock.call("gh_pr_diff", { number: 2 }, work);
		const lines = argv();
		expect(lines[0]).toMatch(/,url,comments$/);
		expect(lines[1]).toMatch(/,url$/);
		expect(lines[2]).toMatch(/^pr list --json=.* --state=open --limit=30$/);
		expect(lines[3]).toMatch(/^run view 4 --json=databaseId,.*,jobs$/);
		expect(lines[4]).toBe("pr diff 2 --color=never");
	});
});

describe("mutation refusal", () => {
	it("ignores an unexpected repo field for gh_api", async () => {
		use("ok");
		const r = await mock.call("gh_api", { path: "rate_limit", repo: "o/r" }, work);
		expect(r.isError).toBe(false);
		expect(argv()).toEqual(["api --hostname github.com --method GET -- rate_limit"]);
	});
	it.each(["POST", "PATCH", "DELETE", "PUT", "post"])("gh_api refuses method %s without running gh", async (method) => {
		use("ok");
		const r = await mock.call("gh_api", { path: "repos/o/r/issues/1", method }, work);
		expect(r.isError).toBe(true);
		expect(mock.text(r)).toMatch(/GET-only/);
		expect(() => readFileSync(log)).toThrow();
	});

	it.each(["https://api.github.com/user", "graphql", "repos/o/r/../../../user", "-X", "repos/o/r/issues -f body=x"])(
		"gh_api refuses path %j without running gh",
		async (path) => {
			use("ok");
			const r = await mock.call("gh_api", { path }, work);
			expect(r.isError).toBe(true);
			expect(() => readFileSync(log)).toThrow();
		},
	);

	it("refuses a hostile repo, label and search before running gh", async () => {
		use("ok");
		for (const [tool, params] of [
			["gh_pr_view", { number: 1, repo: "o/r --web" }],
			["gh_issue_list", { label: "a\nb" }],
			["gh_pr_list", { search: "" }],
			["gh_pr_list", { base: "x".repeat(300) }],
		] as const) {
			const r = await mock.call(tool, params, work);
			expect(r.isError, tool).toBe(true);
		}
		expect(() => readFileSync(log)).toThrow();
	});

	it("passes a flag-looking value as an inert --flag= value", async () => {
		use("ok");
		await mock.call("gh_issue_list", { label: "--web", search: "-w" }, work);
		expect(argv()[0]).toContain("--label=--web --search=-w");
	});
});

describe("output", () => {
	it("bounds large output and spills the rest", async () => {
		use("big");
		const r = await mock.call("gh_pr_diff", { number: 1 }, work);
		expect(r.isError).toBe(false);
		const structured = r.structuredContent as { output: string; truncated: boolean; fullOutputPath?: string };
		expect(structured.truncated).toBe(true);
		expect(structured.fullOutputPath).toBeDefined();
		expect(Buffer.byteLength(mock.text(r))).toBeLessThanOrEqual(50 * 1024);
		expect(mock.text(r).split("\n").length).toBeLessThanOrEqual(2000);
		expect(Buffer.byteLength(structured.output)).toBeLessThanOrEqual(50 * 1024);
	});

	it("redacts tokens from output and the spill file", async () => {
		use("token");
		process.env.GH_TOKEN = "LITERALTOKEN12345";
		const r = await mock.call("gh_api", { path: "user" }, work);
		const text = mock.text(r);
		expect(text).not.toMatch(/ghp_|LITERALTOKEN12345|abcdefgh12345678/);
		expect(text).toContain("<redacted>");
		const { fullOutputPath, truncated } = r.structuredContent as { fullOutputPath?: string; truncated: boolean };
		expect(truncated).toBe(true);
		const spill = readFileSync(fullOutputPath as string, "utf8");
		// Both copies of the leak (head and tail) are in the spill, so redaction happened before bounding.
		expect(spill.match(/<redacted>/g)?.length).toBeGreaterThanOrEqual(6);
		expect(spill).not.toMatch(/ghp_|LITERALTOKEN12345|abcdefgh12345678/);
	});

	it("treats pending and failing checks as results", async () => {
		use("pending");
		const pending = await mock.call("gh_pr_checks", { number: 1 }, work);
		expect(pending.isError).toBe(false);
		expect(mock.text(pending)).toContain("pending");
		use("failing");
		const failing = await mock.call("gh_pr_checks", { number: 1 }, work);
		expect(failing.isError).toBe(false);
	});
});

describe("failures", () => {
	it.each([
		["notfound", /^gh issue view: not found/],
		["auth", /^gh issue view: not authenticated/],
		["forbidden", /^gh issue view: forbidden/],
	])("names %s", async (mode, pattern) => {
		use(mode);
		const r = await mock.call("gh_issue_view", { number: 1 }, work);
		expect(r.isError).toBe(true);
		expect(mock.text(r)).toMatch(pattern);
	});

	it("reports the rate-limit reset once and never retries the call", async () => {
		use("rate");
		const r = await mock.call("gh_pr_view", { number: 1 }, work);
		expect(r.isError).toBe(true);
		const text = mock.text(r);
		expect(text).toMatch(/^gh pr view: rate limited/);
		expect(text).toMatch(/rate limit: core 0\/5000 resets \d{4}-\d\d-\d\dT.* \(in \d+m\); graphql 4000\/5000/);
		const lines = argv();
		expect(lines.filter((l) => l.startsWith("pr view"))).toHaveLength(1);
		expect(lines.filter((l) => l.startsWith("api"))).toHaveLength(1);
	});

	it("never echoes raw stderr: capped, escaped, token-free", async () => {
		use("ctrl");
		const r = await mock.call("gh_issue_view", { number: 1 }, work);
		const text = mock.text(r);
		expect(text).not.toMatch(/[^\P{Cc}\n]/u);
		expect(text).toContain("\\u001b");
		expect(text.length).toBeLessThan(400);
		use("tokenerr");
		process.env.GH_TOKEN = "LITERALTOKEN12345";
		const t = await mock.call("gh_issue_view", { number: 1 }, work);
		expect(mock.text(t)).not.toMatch(/ghp_|LITERALTOKEN12345/);
	});

	it.each([
		["checks-notfound", /^gh pr checks: not found\nstderr: "gh: Not Found \(HTTP 404\)"$/],
		["checks-auth", /^gh pr checks: not authenticated/],
		["checks-none", /^gh pr checks: failed \(exit 1\)\nstderr: "no checks reported/],
		["checks-garbage", /^gh pr checks: failed \(exit 1\)$/],
		["forbidden", /^gh pr checks: forbidden\nstderr: .*\nrate limit: core 0\/5000/],
		["rate", /^gh pr checks: rate limited\nstderr: .*\nrate limit: core 0\/5000/],
	])("surfaces a generic gh error from gh_pr_checks (%s) instead of a result", async (mode, pattern) => {
		use(mode);
		const r = await mock.call("gh_pr_checks", { number: 1 }, work);
		expect(r.isError).toBe(true);
		expect(mock.text(r)).toMatch(pattern);
	});

	it("says so when the rate-limit reset cannot be read", async () => {
		use("rate");
		process.env.FAKE_GH_RL = "fail";
		expect(mock.text(await mock.call("gh_pr_view", { number: 1 }, work))).toContain(
			"rate limit: reset unknown (gh api rate_limit failed); do not retry",
		);
		process.env.FAKE_GH_RL = "junk";
		expect(mock.text(await mock.call("gh_pr_view", { number: 1 }, work))).toContain(
			"rate limit: reset unknown; do not retry",
		);
	});

	it("reports a silent failure by exit code and empty output as such", async () => {
		use("silent");
		const r = await mock.call("gh_issue_view", { number: 1 }, work);
		expect(mock.text(r)).toBe("gh issue view: failed (exit 1)");
		use("empty");
		const e = await mock.call("gh_issue_list", {}, work);
		expect(e.isError).toBe(false);
		expect(mock.text(e)).toBe("(no output)");
	});

	it("adds the reset to a 403 only when a resource is exhausted", async () => {
		use("forbidden");
		const spent = mock.text(await mock.call("gh_issue_view", { number: 1 }, work));
		expect(spent).toContain("wait for the reset, do not retry");
		for (const rl of ["plenty", "fail", "junk"]) {
			process.env.FAKE_GH_RL = rl;
			const text = mock.text(await mock.call("gh_issue_view", { number: 1 }, work));
			expect(text, rl).toBe('gh issue view: forbidden\nstderr: "gh: Resource not accessible (HTTP 403)"');
		}
	});

	it("does not call a bad cwd or a permission error a missing gh", async () => {
		const missingCwd = await mock.call("gh_issue_view", { number: 1, cwd: join(work, "no-such-dir") }, work);
		expect(missingCwd.isError).toBe(true);
		expect(mock.text(missingCwd)).toMatch(/^gh issue view: could not start: .*ENOENT/);
		expect(mock.text(missingCwd)).not.toContain("not installed");
		const noExec = join(work, "not-executable");
		writeFileSync(noExec, "#!/bin/sh\n", { mode: 0o644 });
		const host = createToolHost();
		registerGhTools(host.pi, { ghBin: noExec });
		const denied = await host.call("gh_issue_view", { number: 1 }, work);
		expect(host.text(denied)).toMatch(/^gh issue view: could not start: .*EACCES/);
	});

	it("shares one list builder: merged is a PR state only", async () => {
		use("ok");
		await mock.call("gh_pr_list", { state: "merged" }, work);
		expect(argv()[0]).toContain("--state=merged");
		await expect(mock.call("gh_issue_list", { state: "merged" }, work)).rejects.toThrow(/schema/);
		const names = ["gh_issue_list", "gh_pr_list"].map((n) => mock.tools.get(n)?.promptSnippet);
		expect(names).toEqual(["List GitHub issues (read-only `gh`)", "List GitHub PRs (read-only `gh`)"]);
	});

	it("keeps the reviewer-workflow rule out of the tool descriptions", () => {
		for (const name of TOOLS) expect(mock.tools.get(name)?.description, name).not.toMatch(/evidence bundle/i);
	});

	it("reports a missing gh binary", async () => {
		const host = createToolHost();
		registerGhTools(host.pi, { ghBin: join(work, "no-such-gh") });
		const r = await host.call("gh_issue_view", { number: 1 }, work);
		expect(r.isError).toBe(true);
		expect(host.text(r)).toBe("gh issue view: gh not installed");
	});
});
