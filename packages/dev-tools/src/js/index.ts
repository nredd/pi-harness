/**
 * JavaScript tools: `js_test` (Vitest under Node or Bun).
 *
 * Runs the project's own `node_modules/vitest/vitest.mjs` by argv, never through a shell, `npx`,
 * an install or an npm script, so a package `pretest` hook does not run and the result says so.
 * The child gets a disposable `HOME` and `TMPDIR`, removed when the run settles.
 */

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	abnormalExit,
	bound,
	capList,
	failed,
	flagLike,
	orFailure,
	READ_ONLY,
	run,
	seconds,
	timeoutMs,
	toolResult,
	walkUp,
} from "../core/index.ts";
import { parseVitestReport } from "./parse.ts";

/** Failures kept in structured output; the rest are counted in `failuresDropped`. */
const MAX_FAILURES = 50;
const JS_STATES = ["passed", "failed", "no-tests", "error"] as const;
type JsState = (typeof JS_STATES)[number];
const PRETEST_NOTE = "package `pretest` script not run";
const CONFIG_EXTENSIONS = ["ts", "mts", "cts", "js", "mjs", "cjs"];
/** Vitest's `file:line` target form. */
const LINE_SUFFIX = /:\d+$/;

export interface JsToolOptions {
	/** Test seam: the Node binary. Default `node` on PATH. */
	nodeBin?: string;
	/** Test seam: the Bun binary. Default `bun` on PATH. */
	bunBin?: string;
}

/**
 * Pin the Rust toolchain homes to the account's before HOME is isolated, so a test that shells
 * out to rustup's `cargo` proxy still finds its toolchain. Explicit values win; the account home
 * comes from the passwd entry, not a possibly isolated HOME. Mirrors `the shared Vitest launcher`.
 */
export function toolchainHomeEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const account = userInfo().homedir;
	return {
		CARGO_HOME: env.CARGO_HOME ?? join(account, ".cargo"),
		RUSTUP_HOME: env.RUSTUP_HOME ?? join(account, ".rustup"),
	};
}

/** The environment overlay for a disposable home and temp directory under `sandbox`. */
export function sandboxEnv(sandbox: string): Record<string, string | undefined> {
	const home = join(sandbox, "home");
	const temp = join(sandbox, "tmp");
	return {
		...toolchainHomeEnv(),
		HOME: home,
		USERPROFILE: home,
		XDG_CONFIG_HOME: join(home, ".config"),
		XDG_CACHE_HOME: join(home, ".cache"),
		XDG_DATA_HOME: join(home, ".local", "share"),
		XDG_STATE_HOME: join(home, ".local", "state"),
		TMPDIR: temp,
		TMP: temp,
		TEMP: temp,
		JITI_FS_CACHE: "false",
		// Keep Vitest from writing by default: `CI` selects snapshot mode `none`; an inherited `UPDATE_SNAPSHOT` is unset, not set
		// to `none`, because Vitest before 4.1.0 reads every non-empty value as "update all"; `VITEST_DEBUG_DUMP` (Vitest 1-3: `VITE_NODE_DEBUG_DUMP`)
		// would write a dump under the repo. The repo's own config or `.env` can still ask for updates (`test.update` wins over `CI`).
		CI: "true",
		UPDATE_SNAPSHOT: undefined,
		VITEST_DEBUG_DUMP: undefined,
		VITE_NODE_DEBUG_DUMP: undefined,
		NO_COLOR: "1",
		FORCE_COLOR: "0",
	};
}

/** Nearest directory at or above `cwd` holding a `package.json`, within the repository. */
export function findPackageRoot(cwd: string): string | undefined {
	return walkUp(cwd, (dir) => (existsSync(join(dir, "package.json")) ? dir : undefined));
}

/** `node_modules/vitest/vitest.mjs` at `root` or any directory up to the git toplevel. */
export function findVitest(root: string): string | undefined {
	return walkUp(root, (dir) => {
		const entry = join(dir, "node_modules", "vitest", "vitest.mjs");
		return existsSync(entry) ? entry : undefined;
	});
}

/** A file that already configures a Vitest run started at or below its directory. */
const CONFIGURES_VITEST = /^(vite\.config|vitest\.(config|workspace|projects))(\.([cm]?[jt]s|json))?$/;

const withoutLine = (target: string) => target.replace(LINE_SUFFIX, "");

/** The directory of `path`, symlinks resolved, when it is an existing file. */
function fileDirectory(path: string): string | undefined {
	try {
		const real = realpathSync(path);
		return statSync(real).isFile() ? dirname(real) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The nested `vitest.config.*` (`tests/vitest.config.ts`) that every one of `targets` names a file
 * under: the nearest one below the package `root`, not across another package. Finds nothing when a
 * target is not an existing file, when the files disagree, or when anything from `root` up to the
 * git toplevel already configures Vitest.
 */
export function findNestedConfig(root: string, targets: readonly string[] = []): string | undefined {
	const configures = (dir: string) => readdirSync(dir).some((name) => CONFIGURES_VITEST.test(name));
	if (walkUp(root, (dir) => configures(dir) || undefined)) return undefined;
	const nearest = (start: string | undefined) => {
		let config: string | undefined;
		for (let dir = start; dir?.startsWith(root + sep); dir = dirname(dir)) {
			if (existsSync(join(dir, "package.json"))) return undefined;
			config ??= CONFIG_EXTENSIONS.map((ext) => join(dir, `vitest.config.${ext}`)).find((path) => existsSync(path));
		}
		return config;
	};
	const found = new Set(targets.map((target) => nearest(fileDirectory(resolve(root, withoutLine(target))))));
	return found.size === 1 ? [...found][0] : undefined;
}

/** The files in a `vitest list --filesOnly --json` report; a missing or unreadable report lists none. */
export function listedFiles(report: string): string[] | undefined {
	try {
		const entries = JSON.parse(readFileSync(report, "utf8")) as unknown[];
		const files = entries.map((entry) => (entry as { file?: unknown }).file);
		return files.every((file) => typeof file === "string") ? files : undefined;
	} catch {
		return undefined;
	}
}

const Counts = Type.Object({
	total: Type.Integer(),
	passed: Type.Integer(),
	failed: Type.Integer(),
	skipped: Type.Integer(),
});

export function registerJsTools(pi: ExtensionAPI, options: JsToolOptions = {}): void {
	pi.registerTool({
		name: "js_test",
		label: "vitest",
		description:
			"Run Vitest from the nearest package.json through the project's own `node_modules/vitest` under Node (default) or Bun. Never installs, never uses `npx` or npm scripts (the package `pretest` is NOT run), coverage off, disposable HOME and TMPDIR. Passing tests are never listed. States: passed, failed, no-tests, error.",
		promptSnippet: "Run JavaScript/TypeScript Vitest suites (prefer over `bash npx vitest`)",
		annotations: READ_ONLY,
		parameters: Type.Object({
			cwd: Type.Optional(Type.String({ description: "Directory inside the package. Default: the session cwd." })),
			engine: Type.Optional(
				Type.Union([Type.Literal("node"), Type.Literal("bun")], { description: "Runtime. Default node." }),
			),
			targets: Type.Optional(
				Type.Array(Type.String(), { description: "Test file filters, relative to the package root." }),
			),
			name: Type.Optional(Type.String({ description: "`--testNamePattern=` regular expression." })),
			bail: Type.Optional(Type.Integer({ minimum: 1, description: "Stop after this many failed tests. Default 5." })),
			timeout_s: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600, description: "Seconds. Default 600." })),
		}),
		outputSchema: orFailure(
			Type.Object({
				state: Type.Union(JS_STATES.map((s) => Type.Literal(s))),
				engine: Type.Union([Type.Literal("node"), Type.Literal("bun")]),
				exit: Type.Integer(),
				counts: Counts,
				failures: Type.Array(Type.Object({ file: Type.String(), name: Type.String(), message: Type.String() })),
				failuresDropped: Type.Integer(),
				pretestRun: Type.Literal(false),
			}),
		),
		async execute(_id, params, signal, _update, ctx) {
			const cwd = params.cwd ?? ctx.cwd;
			const root = findPackageRoot(cwd);
			if (!root) return failed(`no package.json found at or above ${cwd} (within the repository)`);
			// Without a `.git` boundary the walks above would climb to the filesystem root and could pick up a stray file.
			const repo = walkUp(root, (dir) => (existsSync(join(dir, ".git")) ? dir : undefined));
			if (!repo) return failed(`${root} is not inside a git repository (no .git at or above it)`);
			const vitest = findVitest(root);
			if (!vitest) return failed(`vitest not installed: no node_modules/vitest/vitest.mjs at or above ${root}`);
			const bad = flagLike(params.targets, "target");
			if (bad) return failed(bad);
			// Vitest still runs from `root`, so a nested config's `include` and relative paths resolve there.
			let config = findNestedConfig(root, params.targets);
			let unused: string | undefined;
			// A config that resolves outside the repository is never loaded: the run keeps Vitest's defaults.
			if (config && !realpathSync(config).startsWith(repo + sep)) {
				unused = `${relative(root, config)} (it resolves outside the repository)`;
				config = undefined;
			}
			const engine = params.engine ?? "node";
			const sandbox = mkdtempSync(join(tmpdir(), "pi-js-test-"));
			try {
				mkdirSync(join(sandbox, "home"));
				mkdirSync(join(sandbox, "tmp"));
				const report = join(sandbox, "r.json");
				// `timeout_s` bounds the whole call; a list gets a quarter of it at most.
				const budget = timeoutMs(params, 600);
				const deadline = Date.now() + budget;
				const vitestRun = (args: string[], limitMs = budget) =>
					run({
						cmd: engine === "bun" ? (options.bunBin ?? "bun") : (options.nodeBin ?? "node"),
						args: engine === "bun" ? ["--bun", "--no-install", ...args] : args,
						cwd: root,
						env: sandboxEnv(sandbox),
						timeoutMs: Math.max(1, Math.min(limitMs, deadline - Date.now())),
						signal,
					});
				if (config) {
					// Filters are substrings and the config has its own `include`: name it only when it loses no file.
					const files = (params.targets as string[]).map(withoutLine);
					const list = async (label: string, flags: string[]) => {
						const out = join(sandbox, `${label}.json`);
						await vitestRun([vitest, "list", "--filesOnly", `--json=${out}`, ...flags, ...files], budget / 4);
						return listedFiles(out);
					};
					const before = await list("defaults", []);
					const after = await list("nested", [`--config=${config}`]);
					if (!before || !after || !before.every((file) => after.includes(file))) {
						unused = `${relative(root, config)} (it could not list every file the defaults do)`;
						config = undefined;
					}
				}
				const args = [
					vitest,
					"run",
					"--coverage.enabled=false",
					"--reporter=json",
					`--outputFile=${report}`,
					`--bail=${params.bail ?? 5}`,
					// `CI=true` would otherwise make a committed `test.only` a failure; keep it a focused run.
					"--allowOnly",
				];
				if (config) {
					// A nested config's `json` reporter options would beat `--outputFile`; a reporter named by
					// path takes none of them.
					const reporter = join(sandbox, "json-reporter.mjs");
					const load = (entry: string) =>
						`(await import(${JSON.stringify(pathToFileURL(join(dirname(vitest), "dist", entry)).href)})).JsonReporter`;
					// Vitest 5 exports it from `node.js`, earlier versions from `reporters.js`.
					writeFileSync(reporter, `export default ${load("node.js")} ?? ${load("reporters.js")};\n`);
					args[args.indexOf("--reporter=json")] = `--reporter=${reporter}`;
					// `list` compares files only. Keep the config from splitting them, filtering their tests or
					// updating snapshots; a caller's `name` comes later and wins.
					args.push(`--config=${config}`, "--shard=1/1", "--no-update");
					if (params.name === undefined) args.push("--testNamePattern=.*");
				}
				if (params.name) args.push(`--testNamePattern=${params.name}`);
				if (params.targets?.length) args.push(...params.targets);
				const r = await vitestRun(args);
				const abnormal = abnormalExit(r, "vitest");
				if (abnormal) return failed(abnormal);
				// `abnormalExit` already returned for a null exit code.
				const exit = r.exitCode as number;
				const parsed = existsSync(report) ? parseVitestReport(readFileSync(report, "utf8"), root) : undefined;
				const output = `${r.stdout}\n${r.stderr}`.trim();
				let state: JsState;
				if (!parsed) state = "error";
				else if (parsed.failures.length > 0) state = "failed";
				else if (parsed.counts.passed + parsed.counts.failed === 0)
					// Nothing ran. Vitest exits 1 with an empty report and no stderr when no test file matched; a nonzero exit
					// with listed files (unhandled error) or stderr output (e.g. a throwing `globalSetup`) is a broken run.
					state = exit !== 0 && (parsed.files > 0 || r.stderr.trim() !== "") ? "error" : "no-tests";
				else state = exit === 0 ? "passed" : "error";
				const counts = parsed?.counts ?? { total: 0, passed: 0, failed: 0, skipped: 0 };
				const { kept, dropped } = capList(parsed?.failures ?? [], MAX_FAILURES);
				const lines = [
					`js_test: ${state} (${engine}) ${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped of ${counts.total} in ${seconds(r.durationMs)}${dropped > 0 ? `, ${dropped} more failures not shown` : ""}; ${PRETEST_NOTE}`,
				];
				if (config) lines.push(`config: ${relative(root, config)}`);
				if (unused) lines.push(`config not used: ${unused}`);
				if (state === "error")
					lines.push(
						output === ""
							? "no diagnostic output (the json reporter does not show unhandled errors)"
							: (await bound(output, { keep: "tail", label: "js-test" })).text,
					);
				for (const f of kept) lines.push(`  ${f.file} > ${f.name}`, ...f.message.split("\n").map((l) => `    ${l}`));
				const text = await bound(lines.join("\n"), { label: "js-test", alreadyDropped: r.stdoutDropped });
				return toolResult({
					text: text.text,
					structured: { state, engine, exit, counts, failures: kept, failuresDropped: dropped, pretestRun: false },
					isError: state === "failed" || state === "error",
				});
			} finally {
				// A test can leave a read-only tree behind; that must not replace the finished result.
				try {
					rmSync(sandbox, { recursive: true, force: true });
				} catch {
					// Left under the OS temp dir for the OS to reap.
				}
			}
		},
	});
}
