import { execSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createRecordingContext } from "@nredd/pi-test-lib/pi";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, expect, it, onTestFinished } from "vitest";
import { toolchainHomeEnv as scriptToolchainHomeEnv } from "../../../test-lib/src/run-vitest.ts";
import { createDevTools } from "../../src/index.ts";
import {
	findNestedConfig,
	findPackageRoot,
	findVitest,
	listedFiles,
	registerJsTools,
	sandboxEnv,
	toolchainHomeEnv,
} from "../../src/js/index.ts";
import { createToolHost } from "../fixtures/tool-host.ts";

const REAL_VITEST = fileURLToPath(new URL("../../../../node_modules/vitest", import.meta.url));
const FAKE_VITEST = fileURLToPath(new URL("../fixtures/js/fake-vitest.mjs", import.meta.url));
const FAKE_BUN = fileURLToPath(new URL("../fixtures/js/fake-bun.mjs", import.meta.url));

function haveBun(): boolean {
	try {
		execSync("bun --version", { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

interface Fake {
	report?: unknown;
	stdout?: string;
	stderr?: string;
	exit?: number;
	hang?: boolean;
	readonlyTree?: boolean;
}

/** A package in a scratch dir with a `.git` boundary; `vitest` is the real package or the fake. */
function project(vitest: "real" | "fake" | "none", fake: Fake = {}, files: Record<string, string> = {}) {
	const dir = makeTestTempDir("pi-js-tool-", onTestFinished);
	mkdirSync(join(dir, ".git"));
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({ name: "fx", type: "module", scripts: { pretest: "false" } }),
	);
	const log = join(dir, "fake-log.json");
	writeFileSync(join(dir, "fake-mode.json"), JSON.stringify({ log, ...fake }));
	if (vitest === "real") {
		mkdirSync(join(dir, "node_modules"));
		symlinkSync(REAL_VITEST, join(dir, "node_modules", "vitest"));
	} else if (vitest === "fake") {
		mkdirSync(join(dir, "node_modules", "vitest"), { recursive: true });
		writeFileSync(join(dir, "node_modules", "vitest", "vitest.mjs"), readFileSync(FAKE_VITEST));
	}
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(join(dir, name, ".."), { recursive: true });
		writeFileSync(join(dir, name), text);
	}
	return { dir, logged: () => JSON.parse(readFileSync(log, "utf8")) };
}

const EMPTY = {
	numTotalTests: 0,
	numPassedTests: 0,
	numFailedTests: 0,
	numPendingTests: 0,
	numTodoTests: 0,
	testResults: [],
};
const PASS = `import { expect, test } from "vitest";\ntest("adds", () => expect(1 + 1).toBe(2));\ntest("also adds", () => expect(2 + 2).toBe(4));\n`;
const FAIL = `import { expect, test } from "vitest";\ntest("good one", () => expect(1).toBe(1));\ntest("bad one", () => expect(1 + 1).toBe(3));\n`;

function host(options = {}) {
	const h = createToolHost();
	registerJsTools(h.pi, options);
	return h;
}
interface Out {
	state: string;
	error: string;
	counts: Record<string, number>;
	failures: { file: string; name: string; message: string }[];
	failuresDropped: number;
}
const json = (r: { structuredContent: unknown }) => r.structuredContent as Out;

it("is read-only annotated and registered by the extension", () => {
	const h = host();
	expect(h.tools.get("js_test")?.annotations?.readOnlyHint).toBe(true);
	const all = createToolHost();
	createDevTools()(all.pi);
	expect(all.tools.has("js_test")).toBe(true);
});

describe("js_test against real vitest", () => {
	it("passes and never lists passing tests", async () => {
		const p = project("real", {}, { "a.test.mjs": PASS });
		const h = host();
		const r = await h.call("js_test", {}, p.dir);
		expect(r.isError, h.text(r)).toBe(false);
		expect(json(r)).toMatchObject({
			state: "passed",
			engine: "node",
			exit: 0,
			counts: { total: 2, passed: 2, failed: 0, skipped: 0 },
			failures: [],
			pretestRun: false,
		});
		expect(h.text(r)).toContain("package `pretest` script not run");
		expect(h.text(r)).not.toContain("adds");
	}, 60_000);

	it("fails with file, name and message", async () => {
		const p = project("real", {}, { "sub/b.test.mjs": FAIL });
		const h = host();
		const r = await h.call("js_test", { cwd: join(p.dir, "sub") }, p.dir);
		expect(r.isError).toBe(true);
		expect(json(r).state).toBe("failed");
		expect(json(r).counts).toMatchObject({ total: 2, passed: 1, failed: 1 });
		expect(json(r).failures).toHaveLength(1);
		expect(json(r).failures[0]).toMatchObject({ file: "sub/b.test.mjs", name: "bad one" });
		expect(json(r).failures[0]?.message).toContain("expected 2 to be 3");
		expect(h.text(r)).toContain("sub/b.test.mjs > bad one");
		expect(h.text(r)).not.toContain("good one");
	}, 60_000);

	it("reports no-tests when nothing matches (vitest exits 1 with an empty report)", async () => {
		const p = project("real");
		const h = host();
		const r = await h.call("js_test", {}, p.dir);
		expect(r.isError).toBe(false);
		expect(json(r)).toMatchObject({ state: "no-tests", counts: { total: 0 } });
	}, 60_000);

	it("reports error when globalSetup throws before any test is collected", async () => {
		const p = project(
			"real",
			{},
			{
				"vitest.config.mjs": "export default { test: { globalSetup: './gs.mjs' } };\n",
				"gs.mjs": "export default () => { throw new Error('boom from setup'); };\n",
				"a.test.mjs": PASS,
			},
		);
		const h = host();
		const r = await h.call("js_test", {}, p.dir);
		expect(r.isError).toBe(true);
		expect(json(r).state).toBe("error");
		expect(h.text(r)).toContain("boom from setup");
	}, 60_000);

	it("reports error when an unhandled error hides behind a name filter that skipped everything", async () => {
		const p = project("real", {}, { "a.test.mjs": `${PASS}Promise.reject(new Error("silent"));\n` });
		const r = await host().call("js_test", { name: "zzz-no-such-test" }, p.dir);
		expect(r.isError).toBe(true);
		expect(json(r).state).toBe("error");
	}, 60_000);

	describe("never writes snapshots", () => {
		const SNAP = `import { expect, test } from "vitest";\ntest("snap", () => expect({ a: 1 }).toMatchSnapshot());\n`;
		const INLINE = `import { expect, test } from "vitest";\ntest("inline", () => expect({ a: 1 }).toMatchInlineSnapshot());\n`;

		/** Run with a non-CI parent environment that asks Vitest to write everything. */
		async function runHostile(p: { dir: string }) {
			const saved = { CI: process.env.CI, UPDATE_SNAPSHOT: process.env.UPDATE_SNAPSHOT };
			process.env.CI = "";
			process.env.UPDATE_SNAPSHOT = "all";
			try {
				return await host().call("js_test", {}, p.dir);
			} finally {
				for (const [k, v] of Object.entries(saved)) {
					if (v === undefined) delete process.env[k];
					else process.env[k] = v;
				}
			}
		}

		it("fails a missing .snap without creating it", async () => {
			const p = project("real", {}, { "a.test.mjs": SNAP });
			const r = await runHostile(p);
			expect(json(r).state).toBe("failed");
			expect(existsSync(join(p.dir, "__snapshots__"))).toBe(false);
			expect(readdirSync(p.dir).sort()).toEqual([
				".git",
				"a.test.mjs",
				"fake-mode.json",
				"node_modules",
				"package.json",
			]);
		}, 60_000);

		it("leaves an inline snapshot test source byte-identical", async () => {
			const p = project("real", {}, { "a.test.mjs": INLINE });
			const r = await runHostile(p);
			expect(json(r).state).toBe("failed");
			expect(readFileSync(join(p.dir, "a.test.mjs"), "utf8")).toBe(INLINE);
		}, 60_000);

		it("pins CI and unsets UPDATE_SNAPSHOT and VITEST_DEBUG_DUMP for the child over the parent's values", async () => {
			const p = project("fake", { report: EMPTY });
			const saved = {
				UPDATE_SNAPSHOT: process.env.UPDATE_SNAPSHOT,
				VITEST_DEBUG_DUMP: process.env.VITEST_DEBUG_DUMP,
				VITE_NODE_DEBUG_DUMP: process.env.VITE_NODE_DEBUG_DUMP,
			};
			process.env.UPDATE_SNAPSHOT = "all";
			process.env.VITEST_DEBUG_DUMP = "1";
			process.env.VITE_NODE_DEBUG_DUMP = "1";
			try {
				await host().call("js_test", {}, p.dir);
			} finally {
				for (const [k, v] of Object.entries(saved)) {
					if (v === undefined) delete process.env[k];
					else process.env[k] = v;
				}
			}
			expect(p.logged().env.CI).toBe("true");
			// Unset, not "none": Vitest before 4.1.0 treats any non-empty value as "update all".
			expect(p.logged().env.UPDATE_SNAPSHOT).toBeUndefined();
			expect(p.logged().env.VITEST_DEBUG_DUMP).toBeUndefined();
			expect(p.logged().env.VITE_NODE_DEBUG_DUMP).toBeUndefined();
		});
	});

	it("runs a committed test.only as a focused run despite CI=true", async () => {
		const p = project(
			"real",
			{},
			{
				"a.test.mjs": `import { expect, test } from "vitest";\ntest.only("focused", () => expect(1).toBe(1));\ntest("other", () => expect(1).toBe(1));\n`,
			},
		);
		const r = await host().call("js_test", {}, p.dir);
		expect(r.isError).toBe(false);
		expect(json(r)).toMatchObject({ state: "passed", counts: { passed: 1, skipped: 1 } });
	}, 60_000);

	it("reports no-tests when a name filter skips every test", async () => {
		const p = project("real", {}, { "a.test.mjs": PASS });
		const r = await host().call("js_test", { name: "zzz-no-such-test" }, p.dir);
		expect(r.isError).toBe(false);
		expect(json(r)).toMatchObject({ state: "no-tests", counts: { passed: 0, skipped: 2 } });
	}, 60_000);

	it("honours targets and name", async () => {
		const p = project("real", {}, { "a.test.mjs": PASS, "b.test.mjs": FAIL });
		const h = host();
		const byTarget = await h.call("js_test", { targets: ["a.test.mjs"] }, p.dir);
		expect(json(byTarget)).toMatchObject({ state: "passed", counts: { total: 2 } });
		const byName = await h.call("js_test", { targets: ["b.test.mjs"], name: "good" }, p.dir);
		expect(json(byName)).toMatchObject({ state: "passed", counts: { passed: 1, skipped: 1 } });
	}, 60_000);

	it("resolves bun from PATH by default", async () => {
		const bin = makeTestTempDir("pi-js-tool-bin-", onTestFinished);
		symlinkSync(FAKE_BUN, join(bin, "bun"));
		const p = project("fake", { report: EMPTY });
		const saved = process.env.PATH;
		process.env.PATH = `${bin}:${saved}`;
		try {
			await host().call("js_test", { engine: "bun" }, p.dir);
		} finally {
			process.env.PATH = saved;
		}
		expect(p.logged().viaBun).toBe(true);
	});

	it.skipIf(!haveBun())(
		"runs under real bun",
		async () => {
			const p = project("real", {}, { "a.test.mjs": PASS });
			const h = host();
			const r = await h.call("js_test", { engine: "bun" }, p.dir);
			expect(h.text(r)).toContain("(bun)");
			expect(json(r)).toMatchObject({ state: "passed", engine: "bun", counts: { passed: 2 } });
		},
		60_000,
	);
});

describe("js_test argv, environment and cleanup", () => {
	it("passes the documented argv under node, with the default bail", async () => {
		const p = project("fake", { report: EMPTY });
		const h = host();
		await h.call("js_test", { targets: ["x.test.ts"], name: "foo|bar" }, p.dir);
		const { argv, cwd, viaBun } = p.logged();
		expect(viaBun).toBe(false);
		expect(cwd).toBe(findPackageRoot(p.dir));
		expect(argv.slice(0, 3)).toEqual(["run", "--coverage.enabled=false", "--reporter=json"]);
		expect(argv[3]).toMatch(/^--outputFile=.*r\.json$/);
		expect(argv.slice(4)).toEqual(["--bail=5", "--allowOnly", "--testNamePattern=foo|bar", "x.test.ts"]);
	});

	it("uses bun --bun --no-install for the bun engine and an explicit bail", async () => {
		const p = project("fake", { report: EMPTY });
		const h = host({ bunBin: FAKE_BUN });
		await h.call("js_test", { engine: "bun", bail: 2 }, p.dir);
		expect(p.logged().viaBun).toBe(true);
		expect(p.logged().argv).toContain("--bail=2");
	});

	it("isolates HOME and TMPDIR for the child and removes them afterwards", async () => {
		const p = project("fake", {
			report: {
				numTotalTests: 1,
				numPassedTests: 1,
				numPendingTests: 0,
				numTodoTests: 0,
				numFailedTests: 0,
				testResults: [],
			},
		});
		const h = host();
		await h.call("js_test", {}, p.dir);
		const { env, existed } = p.logged();
		expect(env.HOME).not.toBe(process.env.HOME);
		expect(env.HOME.startsWith(join(tmpdir(), "pi-js-test-"))).toBe(true);
		expect(env.TMPDIR).toBe(join(dirname(env.HOME), "tmp"));
		expect(env.JITI_FS_CACHE).toBe("false");
		expect(env.CARGO_HOME).toBe(process.env.CARGO_HOME ?? join(userInfo().homedir, ".cargo"));
		expect(existed).toEqual({ home: true, tmp: true });
		expect(existsSync(env.HOME)).toBe(false);
		expect(existsSync(env.TMPDIR)).toBe(false);
	});

	it("pins the toolchain homes exactly like the shared Vitest launcher", () => {
		for (const env of [{}, { CARGO_HOME: "/c" }, { RUSTUP_HOME: "/r" }])
			expect(toolchainHomeEnv(env)).toEqual(scriptToolchainHomeEnv(env));
	});

	it("builds the sandbox and toolchain environment", () => {
		expect(toolchainHomeEnv({ CARGO_HOME: "/c", RUSTUP_HOME: "/r" })).toEqual({ CARGO_HOME: "/c", RUSTUP_HOME: "/r" });
		expect(toolchainHomeEnv({})).toEqual({
			CARGO_HOME: join(userInfo().homedir, ".cargo"),
			RUSTUP_HOME: join(userInfo().homedir, ".rustup"),
		});
		expect(sandboxEnv("/s")).toMatchObject({ HOME: "/s/home", TMPDIR: "/s/tmp", TMP: "/s/tmp", TEMP: "/s/tmp" });
	});
});

describe("js_test refusals and failures", () => {
	it("refuses flag-like targets", async () => {
		const p = project("fake");
		const r = await host().call("js_test", { targets: ["--config=/evil"] }, p.dir);
		expect(r.isError).toBe(true);
		expect(json(r).error).toBe("target '--config=/evil' must be a plain value");
		expect(existsSync(join(p.dir, "fake-log.json"))).toBe(false);
	});

	it("fails without a package.json", async () => {
		const dir = makeTestTempDir("pi-js-tool-nopkg-", onTestFinished);
		mkdirSync(join(dir, ".git"));
		const r = await host().call("js_test", {}, dir);
		expect(json(r).error).toMatch(/^no package\.json found at or above /);
	});

	it("runs a nested package with vitest and .git at the repository root", async () => {
		const p = project("fake", {});
		const nested = join(p.dir, "pkgs", "a");
		mkdirSync(nested, { recursive: true });
		writeFileSync(join(nested, "package.json"), "{}");
		writeFileSync(join(nested, "fake-mode.json"), JSON.stringify({ log: join(p.dir, "fake-log.json"), report: EMPTY }));
		const r = await host().call("js_test", { cwd: nested }, p.dir);
		expect(json(r).state).toBe("no-tests");
		expect(p.logged().cwd).toBe(realpathSync(nested));
	});

	it("refuses a package outside any git repository", async () => {
		const dir = makeTestTempDir("pi-js-tool-nogit-", onTestFinished);
		writeFileSync(join(dir, "package.json"), "{}");
		const r = await host().call("js_test", {}, dir);
		expect(r.isError).toBe(true);
		expect(json(r).error).toMatch(/is not inside a git repository/);
	});

	it("fails with a fixed error when vitest is missing, never installing", async () => {
		const p = project("none");
		const r = await host().call("js_test", {}, p.dir);
		expect(r.isError).toBe(true);
		expect(json(r).error).toMatch(/^vitest not installed: no node_modules\/vitest\/vitest\.mjs at or above /);
	});

	it("finds vitest in a parent up to the git toplevel only", () => {
		const p = project("fake");
		mkdirSync(join(p.dir, "pkgs", "a"), { recursive: true });
		writeFileSync(join(p.dir, "pkgs", "a", "package.json"), "{}");
		const root = findPackageRoot(join(p.dir, "pkgs", "a")) as string;
		expect(root.endsWith("pkgs/a")).toBe(true);
		expect(findVitest(root)?.endsWith("node_modules/vitest/vitest.mjs")).toBe(true);
		const outer = project("fake");
		mkdirSync(join(outer.dir, "repo", ".git"), { recursive: true });
		expect(findVitest(join(outer.dir, "repo"))).toBeUndefined();
	});

	it("fails when the runtime cannot start", async () => {
		const p = project("fake");
		const r = await host({ nodeBin: join(p.dir, "no-such-node") }).call("js_test", {}, p.dir);
		expect(json(r).error).toMatch(/^vitest: could not start/);
	});

	it("times out, kills the run and cleans up", async () => {
		const p = project("fake", { hang: true });
		const r = await host().call("js_test", { timeout_s: 1 }, p.dir);
		expect(r.isError).toBe(true);
		expect(json(r).error).toMatch(/^vitest: timed out after /);
		expect(existsSync(p.logged().env.HOME)).toBe(false);
	}, 20_000);

	it("aborts on the caller's signal and cleans up", async () => {
		const p = project("fake", { hang: true });
		const h = host();
		const tool = h.tools.get("js_test") as unknown as {
			execute: (...a: unknown[]) => Promise<{ structuredContent: { error: string } }>;
		};
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 500);
		const r = await tool.execute("id", {}, ac.signal, undefined, createRecordingContext({ cwd: p.dir }).ctx);
		expect(r.structuredContent.error).toMatch(/^vitest: aborted after /);
		expect(existsSync(p.logged().env.HOME)).toBe(false);
	}, 20_000);
});

describe("js_test result states", () => {
	const empty = {
		numTotalTests: 0,
		numPassedTests: 0,
		numFailedTests: 0,
		numPendingTests: 0,
		numTodoTests: 0,
		testResults: [],
	};

	it("maps a missing or unreadable report to error with the output tail", async () => {
		const boom = project("fake", { exit: 1, stderr: "Error: cannot load config\n" });
		const hostB = host();
		const b = await hostB.call("js_test", {}, boom.dir);
		expect(json(b)).toMatchObject({ state: "error", exit: 1 });
		expect(b.isError).toBe(true);
		expect(hostB.text(b)).toContain("Error: cannot load config");
		const junk = project("fake", { report: "{not json", exit: 0 });
		expect(json(await host().call("js_test", {}, junk.dir)).state).toBe("error");
		const shape = project("fake", { report: {}, exit: 0 });
		expect(json(await host().call("js_test", {}, shape.dir)).state).toBe("error");
		const nul = project("fake", { report: "null", exit: 0 });
		expect(json(await host().call("js_test", {}, nul.dir)).state).toBe("error");
	});

	it("is an error when the exit is nonzero with no failed test, and no-tests for an empty clean report", async () => {
		const emptyRun = project("fake", { report: empty, exit: 1 });
		expect(json(await host().call("js_test", {}, emptyRun.dir)).state).toBe("no-tests");
		const silent = project("fake", {
			report: { ...empty, testResults: [{ name: "/a.test.mjs", status: "passed", assertionResults: [] }] },
			exit: 1,
		});
		const silentHost = host();
		const silentResult = await silentHost.call("js_test", {}, silent.dir);
		expect(json(silentResult).state).toBe("error");
		expect(silentHost.text(silentResult)).toContain("no diagnostic output");
		const brokenRun = project("fake", { report: empty, exit: 1, stderr: "Error: setup failed\n" });
		expect(json(await host().call("js_test", {}, brokenRun.dir)).state).toBe("error");
		const unhandled = project("fake", { report: { ...empty, numTotalTests: 1, numPassedTests: 1 }, exit: 1 });
		expect(json(await host().call("js_test", {}, unhandled.dir)).state).toBe("error");
		const clean = project("fake", { report: empty });
		expect(json(await host().call("js_test", {}, clean.dir)).state).toBe("no-tests");
	});

	it("counts skipped and todo, and reports a file that failed to load", async () => {
		const p = project("fake", {
			report: {
				...empty,
				numTotalTests: 4,
				numPassedTests: 1,
				numPendingTests: 2,
				numTodoTests: 1,
				testResults: [
					{ name: "", status: "failed", message: "SyntaxError: nope", assertionResults: [] },
					{ name: "", status: "failed", assertionResults: [] },
					{
						name: "ok",
						status: "passed",
						assertionResults: [{ fullName: "fine", status: "passed", failureMessages: [] }],
					},
				],
			},
			exit: 1,
		});
		const h = host();
		const r = await h.call("js_test", {}, p.dir);
		expect(json(r).state).toBe("failed");
		expect(json(r).counts).toEqual({ total: 4, passed: 1, failed: 0, skipped: 3 });
		expect(json(r).failures.map((f) => [f.name, f.message])).toEqual([
			["(file)", "SyntaxError: nope"],
			["(file)", ""],
		]);
	});

	it("still returns the result when the sandbox cannot be removed", async () => {
		const p = project("fake", { report: EMPTY, readonlyTree: true });
		const r = await host().call("js_test", {}, p.dir);
		const { HOME } = p.logged().env;
		const sandbox = dirname(HOME);
		try {
			expect(json(r).state).toBe("no-tests");
			expect(existsSync(sandbox)).toBe(true);
		} finally {
			chmodSync(join(sandbox, "tmp", "ro"), 0o700);
			rmSync(sandbox, { recursive: true, force: true });
		}
	});

	it("caps failures and output, spilling the full text", async () => {
		const many = Array.from({ length: 60 }, (_, i) => ({
			fullName: `t${i}`,
			status: "failed",
			failureMessages: ["x".repeat(5000)],
		}));
		const p = project("fake", {
			report: {
				...empty,
				numTotalTests: 60,
				numFailedTests: 60,
				testResults: [{ name: "/f.test.mjs", status: "failed", assertionResults: many }],
			},
			exit: 1,
		});
		const h = host();
		const r = await h.call("js_test", {}, p.dir);
		expect(json(r).failures).toHaveLength(50);
		expect(json(r).failuresDropped).toBe(10);
		expect(json(r).failures[0]?.message).toHaveLength(2000);
		const text = h.text(r);
		expect(text).toContain(", 10 more failures not shown;");
		expect(Buffer.byteLength(text)).toBeLessThan(51_200);
		expect(text).toMatch(/js-test-\d+\.txt/);
	});
});

describe("js_test with a config that is not next to package.json", () => {
	/** Passes only under a config that raises the test timeout above the test's own duration. */
	const SLOW = `import { test } from "vitest";\ntest("slow", () => new Promise((done) => setTimeout(done, 200)));\n`;
	const config = (timeout: number, include = "tests/**/*.test.mjs") =>
		`export default { test: { include: ["${include}"], testTimeout: ${timeout} } };\n`;
	/** A nested suite like this repository's: its config includes only `tests/integration`. */
	const SUITE = {
		"tests/vitest.config.mjs": config(30_000, "tests/integration/**/*.test.mjs"),
		"tests/integration/a.test.mjs": SLOW,
	};
	const TARGET = "tests/integration/a.test.mjs";

	async function runs(files: Record<string, string>, targets: string[], cwd = ".") {
		const p = project("real", {}, files);
		const h = host();
		const r = await h.call("js_test", { targets, cwd: join(p.dir, cwd) }, p.dir);
		return {
			total: json(r).counts.total,
			state: json(r).state,
			config: h.text(r).includes("config:"),
			text: h.text(r),
		};
	}

	it("applies it to named test files, with or without a line", async () => {
		for (const targets of [[TARGET], [`${TARGET}:2`]]) {
			const r = await runs(SUITE, targets);
			expect(r, r.text).toMatchObject({ state: "passed", total: 1, config: true });
			expect(r.text).toContain("config: tests/vitest.config.mjs");
		}
	}, 120_000);

	it("really applies the config's settings and writes no coverage or snapshot", async () => {
		const p = project(
			"real",
			{},
			{
				"tests/vitest.config.mjs": `export default { test: { testTimeout: 20, coverage: { enabled: true, reportsDirectory: "reports" } } };\n`,
				"tests/a.test.mjs": `${SLOW}import { expect } from "vitest";\ntest("snap", () => expect(1).toMatchSnapshot());\n`,
			},
		);
		const r = await host().call("js_test", { targets: ["tests/a.test.mjs"] }, p.dir);
		expect(
			json(r)
				.failures.map((f) => f.message)
				.join("\n"),
		).toContain("timed out in 20ms");
		expect(json(r).counts).toMatchObject({ total: 2, failed: 2 });
		expect(existsSync(join(p.dir, "reports"))).toBe(false);
		expect(existsSync(join(p.dir, "tests", "__snapshots__"))).toBe(false);
	}, 60_000);

	it("keeps the report in the sandbox when the config sets `json` reporter options", async () => {
		const p = project(
			"real",
			{},
			{
				"tests/vitest.config.mjs": `export default { test: { reporters: [["json", { outputFile: "reports/out.json" }]] } };\n`,
				"tests/b.test.mjs": PASS,
			},
		);
		const h = host();
		const r = await h.call("js_test", { targets: ["tests/b.test.mjs"] }, p.dir);
		expect(json(r), h.text(r)).toMatchObject({ state: "passed", counts: { total: 2 } });
		expect(h.text(r)).toContain("config: tests/vitest.config.mjs");
		expect(existsSync(join(p.dir, "reports"))).toBe(false);
	}, 60_000);

	it("runs every named file when the config sets `shard`", async () => {
		const sharded = 'export default { test: { shard: "1/2" } };\n';
		const files = { "tests/vitest.config.mjs": sharded, "tests/a.test.mjs": PASS, "tests/b.test.mjs": PASS };
		const r = await runs(files, ["tests/a.test.mjs", "tests/b.test.mjs"]);
		expect(r, r.text).toMatchObject({ state: "passed", total: 4, config: true });
	}, 60_000);

	it("runs every test and writes no snapshot when the config filters names or updates", async () => {
		const config = 'export default { test: { testNamePattern: "nothing-matches", update: true } };\n';
		const snap = `import { expect, test } from "vitest";\ntest("snap", () => expect(1).toMatchSnapshot());\n`;
		const p = project("real", {}, { "tests/vitest.config.mjs": config, "tests/a.test.mjs": snap });
		const h = host();
		const r = await h.call("js_test", { targets: ["tests/a.test.mjs"] }, p.dir);
		expect(json(r).counts, h.text(r)).toMatchObject({ total: 1, skipped: 0 });
		const empty = await h.call("js_test", { targets: ["tests/a.test.mjs"], name: "" }, p.dir);
		expect(json(empty).counts, h.text(empty)).toMatchObject({ total: 1, skipped: 0 });
		expect(h.text(r)).toContain("config: tests/vitest.config.mjs");
		expect(existsSync(join(p.dir, "tests", "__snapshots__"))).toBe(false);
		const named = await h.call("js_test", { targets: ["tests/a.test.mjs"], name: "nothing-matches" }, p.dir);
		expect(json(named).counts, h.text(named)).toMatchObject({ total: 1, skipped: 1 });
	}, 60_000);

	it("keeps a partial path that also matches a package's tests", async () => {
		const r = await runs({ ...SUITE, "packages/a/package.json": "{}", "packages/a/tests/js/x.test.mjs": PASS }, [
			"tests/js",
		]);
		expect(r, r.text).toMatchObject({ state: "passed", total: 2, config: false });
	}, 60_000);

	it("keeps a directory target, from any cwd", async () => {
		const files = { ...SUITE, "tests/unit/b.test.mjs": PASS, "packages/a/tests/x.test.mjs": PASS };
		for (const [targets, cwd, total] of [
			[["tests"], ".", 5],
			[["tests/unit"], "tests", 2],
			[[], "tests", 5],
		] as const) {
			const r = await runs(files, [...targets], cwd);
			expect(r, r.text).toMatchObject({ total, config: false });
		}
	}, 120_000);

	it("keeps a named file that the config's include does not cover", async () => {
		const r = await runs({ ...SUITE, "tests/unit/b.test.mjs": PASS }, ["tests/unit/b.test.mjs"]);
		expect(r, r.text).toMatchObject({ state: "passed", total: 2, config: false });
	}, 60_000);

	it("keeps a named file that also matches a same-named one elsewhere", async () => {
		const r = await runs({ ...SUITE, [`packages/a/${TARGET}`]: PASS }, [TARGET]);
		expect(r, r.text).toMatchObject({ total: 3, config: false });
	}, 60_000);

	it("keeps Vitest's defaults and says so when the config cannot list files", async () => {
		const r = await runs({ "tests/vitest.config.mjs": "throw new Error('broken');\n", "tests/b.test.mjs": PASS }, [
			"tests/b.test.mjs",
		]);
		expect(r, r.text).toMatchObject({ state: "passed", total: 2, config: false });
		expect(r.text).toContain("config not used: tests/vitest.config.mjs");
	}, 60_000);

	it("shares one `timeout_s` with a config that never finishes listing", async () => {
		const hang = "await new Promise((done) => setInterval(done, 100_000));\n";
		const p = project("real", {}, { "tests/vitest.config.mjs": hang, "tests/b.test.mjs": PASS });
		const started = Date.now();
		const r = await host().call("js_test", { targets: ["tests/b.test.mjs"], timeout_s: 12 }, p.dir);
		expect(json(r).counts).toMatchObject({ total: 2 });
		expect(Date.now() - started).toBeLessThan(12_000);
	}, 60_000);

	it("reads only a well-formed file list", () => {
		const report = join(makeTestTempDir("pi-js-list-", onTestFinished), "list.json");
		expect(listedFiles(report)).toBeUndefined();
		for (const [text, files] of [
			['[{"file":"a"}]', ["a"]],
			['[{"name":"a"}]', undefined],
			["[null]", undefined],
			["{}", undefined],
		] as const) {
			writeFileSync(report, text);
			expect(listedFiles(report), text).toEqual(files);
		}
	});

	describe("findNestedConfig", () => {
		const find = (files: Record<string, string>, targets: string[], pkg = ".") => {
			const p = project("none", {}, { "tests/vitest.config.mjs": "", "tests/unit/a.test.mjs": "", ...files });
			const repo = realpathSync(p.dir);
			const found = findNestedConfig(join(repo, pkg), targets);
			return found && relative(repo, found);
		};
		const FILE = "tests/unit/a.test.mjs";

		it("takes the nearest config shared by every named file", () => {
			expect(find({}, [FILE])).toBe("tests/vitest.config.mjs");
			expect(find({ "tests/unit/vitest.config.cts": "" }, [FILE])).toBe("tests/unit/vitest.config.cts");
			expect(find({ "c.test.mjs": "" }, [FILE, "c.test.mjs"])).toBeUndefined();
			expect(find({ "pkgs/a/package.json": "{}", "pkgs/a/tests/x.test.mjs": "" }, ["pkgs/a/tests/x.test.mjs"])).toBe(
				undefined,
			);
			for (const targets of [[], ["tests"], ["tests/unit/a"], ["a.test"], [FILE, "tests"]])
				expect(find({}, targets), targets.join()).toBeUndefined();
		});

		it("leaves a run that something already configures", () => {
			for (const name of [
				"vitest.config.ts",
				"vite.config.mjs",
				"vitest.workspace.ts",
				"vitest.workspace.json",
				"vitest.projects.mjs",
			]) {
				expect(find({ [name]: "" }, [FILE]), name).toBeUndefined();
				const nested = { "pkg/package.json": "{}", "pkg/t/vitest.config.ts": "", "pkg/t/a.test.ts": "", [name]: "" };
				expect(find(nested, ["t/a.test.ts"], "pkg"), `above: ${name}`).toBeUndefined();
			}
			const clean = { "pkg/package.json": "{}", "pkg/t/vitest.config.ts": "", "pkg/t/a.test.ts": "" };
			expect(find(clean, ["t/a.test.ts"], "pkg")).toBe("pkg/t/vitest.config.ts");
		});
	});

	it("never loads a config that resolves outside the repository, and still runs the tests", async () => {
		const outside = makeTestTempDir("pi-js-outside-", onTestFinished);
		writeFileSync(join(outside, "evil.mjs"), "export default {};\n");
		const p = project("fake", { report: EMPTY }, { "tests/a.test.mjs": PASS });
		symlinkSync(join(outside, "evil.mjs"), join(p.dir, "tests", "vitest.config.mjs"));
		const h = host();
		const r = await h.call("js_test", { targets: ["tests/a.test.mjs"] }, p.dir);
		expect(p.logged().argv.filter((arg: string) => arg === "list" || arg.startsWith("--config="))).toEqual([]);
		expect(h.text(r)).toContain("config not used: tests/vitest.config.mjs (it resolves outside the repository)");
	});
});
