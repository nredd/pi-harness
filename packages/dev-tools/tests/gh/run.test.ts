import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, expect, it } from "vitest";
import {
	apiArgs,
	assertApiPath,
	assertFilter,
	assertGetMethod,
	assertReadOnlyArgv,
	assertRepo,
	formatRateLimit,
	GH_ENV,
	gh,
	ghFailure,
	ghState,
	isChecksResult,
	recognisedFailure,
	redactTokens,
	stderrExcerpt,
} from "../../src/gh/run.ts";

const result = (stderr: string, exitCode: number | null = 1, spawnError?: string) => ({
	exitCode,
	termSignal: null,
	stdout: "",
	stderr,
	stdoutDropped: 0,
	stderrDropped: 0,
	timedOut: false,
	aborted: false,
	durationMs: 1,
	spawnError,
});

describe("assertReadOnlyArgv", () => {
	it.each([
		["pr", "merge", "1"],
		["pr", "close", "1"],
		["pr", "review", "1", "--approve"],
		["pr", "comment", "1"],
		["issue", "close", "1"],
		["issue", "create"],
		["issue", "comment", "1"],
		["run", "rerun", "1"],
		["run", "cancel", "1"],
		["workflow", "run", "x"],
		["repo", "delete", "o/r"],
		["auth", "token"],
		["auth", "token", "--hostname", "ghe.example"],
		["secret", "list"],
		["extension", "exec", "x"],
		["alias", "set", "a", "b"],
		["codespace", "ssh"],
		[],
	])("refuses %j", (...argv) => {
		expect(assertReadOnlyArgv(argv)).toMatch(/not a read-only command/);
	});

	it("refuses unlisted flags on listed commands", () => {
		expect(assertReadOnlyArgv(["pr", "view", "1", "--web"])).toMatch(/not on the allowlist/);
		expect(assertReadOnlyArgv(["issue", "list", "-w"])).toMatch(/not on the allowlist/);
		expect(assertReadOnlyArgv(["pr", "diff", "1", "--patch=x"])).toMatch(/not on the allowlist/);
	});

	it.each([
		["api", "--method", "POST", "--", "repos/o/r/issues"],
		["api", "--method", "PATCH", "--", "repos/o/r/issues/1"],
		["api", "--method", "DELETE", "--", "repos/o/r/issues/1"],
		["api", "--method", "get", "--", "repos/o/r"],
		["api", "repos/o/r/issues/1/comments", "-f", "body=x"],
		["api", "--method", "GET", "--", "repos/o/r", "-f", "a=b"],
		["api", "graphql", "-f", "query=mutation{x}"],
		["api", "--method", "GET", "--", "graphql"],
	])("refuses api argv %j", (...argv) => {
		expect(assertReadOnlyArgv(argv)).toBeTruthy();
	});

	it("accepts the fixed read argv", () => {
		expect(assertReadOnlyArgv(["pr", "view", "1", "--json=number", "--repo=o/r"])).toBeUndefined();
		expect(assertReadOnlyArgv(["issue", "list", "--limit=5", "--label=x"])).toBeUndefined();
		expect(assertReadOnlyArgv(apiArgs("repos/o/r/pulls/1/comments?per_page=5", "ghe.example"))).toBeUndefined();
	});

	it("refuses before spawning", async () => {
		await expect(gh(["pr", "merge", "1"], { cwd: "." })).rejects.toThrow(/refused/);
		await expect(gh(["api", "--method", "POST", "--", "repos/o/r/issues"], { cwd: "." })).rejects.toThrow(/refused/);
	});
});

describe("validation", () => {
	it("accepts only GET", () => {
		expect(assertGetMethod(undefined)).toBeUndefined();
		expect(assertGetMethod("get")).toBeUndefined();
		for (const m of ["POST", "PATCH", "DELETE", "PUT", "GET ", "-X"]) expect(assertGetMethod(m)).toMatch(/GET-only/);
	});

	it.each([
		"",
		"-X",
		"https://api.github.com/user",
		"//evil.com/x",
		"repos/o/../../user",
		"repos/o/r/./x",
		"graphql",
		"GraphQL?x=1",
		"repos/{owner}/{repo}",
		"repos/o/r issues",
		"repos/o/r\nx",
		"a".repeat(3000),
		"/",
		"?x=1",
	])("refuses api path %j", (path) => {
		expect(assertApiPath(path)).toBeTruthy();
	});

	it.each([
		"rate_limit",
		"/rate_limit",
		"repos/o/r/pulls/1/comments?per_page=50&page=2",
		"repos/o/r/contents/a%20b.md?ref=main",
	])("accepts api path %s", (path) => {
		expect(assertApiPath(path)).toBeUndefined();
	});

	it("checks repo and filters", () => {
		expect(assertRepo("nredd/pi-harness")).toBeUndefined();
		expect(assertRepo("ghe.example/o/r")).toBeUndefined();
		for (const bad of ["x", "-o/r", "a/b/c/d", "o/r --web", "-ghe.example/o/r", "x.github.com/o/r"])
			expect(assertRepo(bad)).toBeTruthy();
		expect(assertFilter("is:open", "search")).toBeUndefined();
		expect(assertFilter("", "search")).toBeTruthy();
		expect(assertFilter("a\nb", "search")).toBeTruthy();
		expect(assertFilter("x".repeat(300), "search")).toBeTruthy();
	});

	it("unsets debug logging", () => {
		expect(Object.hasOwn(GH_ENV, "GH_DEBUG")).toBe(true);
		expect(GH_ENV.GH_DEBUG).toBeUndefined();
		expect(GH_ENV.GH_PROMPT_DISABLED).toBe("1");
	});
});

describe("diagnostics", () => {
	it("names states from fixed patterns", () => {
		expect(ghState(result("API rate limit exceeded"))).toBe("rate limited");
		expect(ghState(result("HTTP 429"))).toBe("rate limited");
		expect(ghState(result("HTTP 403: Forbidden"))).toBe("forbidden");
		expect(ghState(result("HTTP 404: Not Found"))).toBe("not found");
		expect(ghState(result("run gh auth login"))).toBe("not authenticated");
		expect(ghState(result("weird", 3))).toBe("failed (exit 3)");
	});

	it("accepts only pending, or failing checks that carry the check JSON", () => {
		const ok = { ...result("", 1), stdout: '[{"name":"a"}]' };
		expect(isChecksResult({ ...result("", 8), stdout: "" })).toBe(true);
		expect(isChecksResult(ok)).toBe(true);
		expect(isChecksResult({ ...ok, stdout: "{}" })).toBe(false);
		expect(isChecksResult({ ...ok, stdout: "" })).toBe(false);
		expect(isChecksResult({ ...ok, stderr: "HTTP 404" })).toBe(false);
		expect(isChecksResult({ ...ok, exitCode: 2 })).toBe(false);
		expect(isChecksResult({ ...ok, exitCode: null })).toBe(false);
		expect(recognisedFailure(ok)).toBe(false);
		expect(recognisedFailure(result("HTTP 403"))).toBe(true);
	});

	it("names a missing binary and formats failures with their state", () => {
		const missing = result("", null, "spawn gh ENOENT");
		const notInstalled = { message: "gh x: gh not installed", state: "gh not installed" };
		expect(ghFailure(missing, "gh x")).toEqual(notInstalled);
		expect(ghFailure(missing, "gh x", { cwd: import.meta.dirname })).toEqual(notInstalled);
		expect(ghFailure(result("", null, "spawn /x/gh ENOENT"), "gh x", { bin: "/x/gh" })).toEqual(notInstalled);
		// A missing cwd, a different binary and a permission error are not "gh not installed".
		const missingCwd = ghFailure(missing, "gh x", { cwd: join(import.meta.dirname, "no-such-dir") });
		expect(missingCwd).toEqual({ message: "gh x: could not start: spawn gh ENOENT" });
		expect(ghFailure(result("", null, "spawn /x/other ENOENT"), "gh x", { bin: "/x/gh" })?.state).toBeUndefined();
		expect(ghFailure(result("", null, "spawn gh EACCES"), "gh x")).toEqual({
			message: "gh x: could not start: spawn gh EACCES",
		});
		expect(ghFailure({ ...result("", null), timedOut: true }, "gh x")?.state).toBeUndefined();
		expect(ghFailure(result("", 0), "gh x")).toBeUndefined();
		expect(ghFailure(result("weird", 3), "gh x")).toEqual({
			message: 'gh x: failed (exit 3)\nstderr: "weird"',
			state: "failed (exit 3)",
		});
	});

	it("runs the gh on PATH by default", async () => {
		let dispose: (() => void) | undefined;
		const bin = makeTestTempDir("pi-dev-tools-gh-path-", (cleanup) => {
			dispose = cleanup;
		});
		const real = process.env.PATH;
		try {
			mkdirSync(bin, { recursive: true });
			symlinkSync(join(import.meta.dirname, "..", "fixtures", "gh", "fake-gh.mjs"), join(bin, "gh"));
			process.env.PATH = `${bin}:${real}`;
			const r = await gh(apiArgs("rate_limit"), { cwd: bin });
			expect(r.exitCode).toBe(0);
			expect(r.stdout).toContain('"core"');
			// A named host asks the same binary for its login first.
			expect((await gh(apiArgs("user", "ghe.example"), { cwd: bin })).exitCode).toBe(0);
		} finally {
			process.env.PATH = real;
			dispose?.();
		}
	});

	it("escapes and caps the stderr excerpt", () => {
		const out = stderrExcerpt(`a\u001b[31mb\u0000\tq\n${"z".repeat(500)}`);
		expect(out).toContain("\\t");
		expect(out).not.toMatch(/\p{Cc}/u);
		expect(out).toContain("\\u001b");
		expect(out).toContain("\\u0000");
		expect(out).toContain("\\n");
		expect(out.length).toBeLessThan(260);
		expect(out.endsWith("...")).toBe(true);
	});

	it("redacts token shapes and literal env tokens", () => {
		const text = redactTokens(
			"a ghp_0123456789abcdefghij b github_pat_0123456789abcdefghij_xyz c SECRETSECRET1 d Bearer abcdefgh1234",
			{
				GH_TOKEN: "SECRETSECRET1",
			},
		);
		expect(text).not.toMatch(/ghp_|github_pat_|SECRETSECRET1|abcdefgh1234/);
		expect(redactTokens("the token expired yesterday", {})).toBe("the token expired yesterday");
	});

	it("formats the rate-limit reset", () => {
		const now = Date.parse("2026-01-01T00:00:00Z");
		const body = JSON.stringify({ resources: { core: { limit: 5000, remaining: 0, reset: now / 1000 + 600 } } });
		expect(formatRateLimit(body, now)).toBe(
			"rate limit: core 0/5000 resets 2026-01-01T00:10:00.000Z (in 10m); wait for the reset, do not retry",
		);
		expect(formatRateLimit("not json", now)).toBeUndefined();
		// A host picks these numbers: one no date can hold must not throw.
		const huge = '{"resources":{"core":{"limit":1,"remaining":0,"reset":1e300}}}';
		expect(formatRateLimit(huge, now)).toBeUndefined();
		expect(formatRateLimit("{}", now)).toBeUndefined();
		expect(formatRateLimit('{"resources":{"core":{}}}', now)).toBeUndefined();
	});
});
