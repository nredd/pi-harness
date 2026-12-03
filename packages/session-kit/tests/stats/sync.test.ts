import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { gitConfigEnv, installSchedule, synchronizeSchedule } from "../../src/stats/schedule.ts";
import { decodeShard, type Manifest } from "../../src/stats/snapshot.ts";
import {
	checkWriteTree,
	EXPORT_REFUSAL_HINTS,
	type ExportRefusalCode,
	forwardScanDiagnostics,
	gitDiagnostic,
	hasPathControls,
	parseRefusalTrailer,
	parseSyncArgs,
	RefusedExport,
	refusalRetryPolicy,
	refusalTrailer,
	syncUsage,
	verifyPublicationFiles,
} from "../../src/stats/sync.ts";
import { assistantLine, at, sessionFile } from "../fixtures/stats/fixtures.ts";
import { seedHarnessHome } from "../fixtures/stats/harness/home.ts";

let dir: string;
/** The built standalone bundle: the default exporter/importer entry is a bounded subprocess of it. */
const DIST = fileURLToPath(new URL("../../dist/pi-stats-export.mjs", import.meta.url));
const syncDefault = (options: Parameters<typeof syncUsage>[0]): ReturnType<typeof syncUsage> =>
	syncUsage({ entry: DIST, ...options });
const MACHINE_ID = "11111111-1111-4111-8111-111111111111";
const OWN = `machines/${MACHINE_ID}`;
const OTHER = "machines/22222222-2222-4222-8222-222222222222";
const MONTH = "2026-10";

beforeEach(({ onTestFinished }) => {
	dir = makeTestTempDir("stats-sync-", onTestFinished);
});

interface SyncFixture {
	root: string;
	source: string;
	remote: string;
	checkout: string;
	agent: string;
	exporter: string;
	calls: string;
	snapshot: string;
	env: NodeJS.ProcessEnv;
	git: (cwd: string, ...args: string[]) => string;
	generation: (version: 1 | 2 | 3, contents: string, corrupt?: boolean) => string;
	refuse: (stderr: string, status?: number) => void;
	remoteFiles: () => string[];
}

function makeFixture(useExternalExporter = true): SyncFixture {
	const root = dir;
	const source = join(root, "source");
	const remote = join(root, "remote.git");
	const checkout = join(root, "checkout");
	const agent = join(root, "agent");
	const exporter = join(root, "exporter.mjs");
	const calls = join(root, "calls");
	const snapshot = join(agent, "pi-session-kit/sync-outbox", OWN);
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH,
		HOME: root,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		PI_USAGE_SOURCE_DIR: source,
		PI_USAGE_REMOTE: remote,
		PI_USAGE_CHECKOUT: checkout,
		PI_USAGE_AGENT_DIR: agent,
		...(useExternalExporter ? { PI_USAGE_EXPORTER: exporter } : {}),
	};
	const git = (cwd: string, ...args: string[]): string =>
		execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	git(root, "init", "--quiet", "--bare", remote);
	git(root, "init", "--quiet", "--initial-branch=pi-usage", source);
	git(source, "config", "user.name", "Fixture");
	git(source, "config", "user.email", "fixture@example.invalid");
	mkdirSync(join(source, OTHER), { recursive: true });
	writeFileSync(
		join(source, OTHER, "manifest.json"),
		JSON.stringify({
			version: 3,
			machineId: "22222222-2222-4222-8222-222222222222",
			label: "Other machine",
			exportedAt: at("2026-10-01"),
			lastGoodAt: { pi: at("2026-10-01") },
			shards: [],
		}),
	);
	git(source, "add", "--", "machines");
	git(source, "commit", "--quiet", "-m", "Seed another machine");
	git(source, "push", remote, "pi-usage");
	if (useExternalExporter) {
		mkdirSync(snapshot, { recursive: true });
		writeFileSync(
			exporter,
			`if (process.argv[2] === 'export') console.log(JSON.stringify(${JSON.stringify({ machineId: MACHINE_ID, snapshotDir: snapshot })}));
else if (process.argv[2] === 'import') console.log('{}');
else process.exitCode = 1;
`,
		);
	}
	const generation = (version: 1 | 2 | 3, contents: string, corrupt = false): string => {
		const body = JSON.stringify({ contents });
		const bytes = version === 3 ? gzipSync(body) : Buffer.from(body);
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		const file = `${MONTH}-${sha256}.json${version === 3 ? ".gz" : ""}`;
		if (corrupt) bytes[0] = (bytes[0] ?? 0) ^ 1;
		writeFileSync(join(snapshot, file), bytes);
		writeFileSync(
			join(snapshot, "manifest.json"),
			JSON.stringify({ version, machineId: MACHINE_ID, shards: [{ month: MONTH, file, sha256, bytes: bytes.length }] }),
		);
		return file;
	};
	const refuse = (stderr: string, status = 1): void => {
		writeFileSync(
			exporter,
			`import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stderr.write(${JSON.stringify(stderr)});
process.exitCode = ${status};
`,
		);
	};
	const remoteFiles = (): string[] => git(remote, "ls-tree", "-r", "--name-only", "pi-usage").split("\n");
	return {
		root,
		source,
		remote,
		checkout,
		agent,
		exporter,
		calls,
		snapshot,
		env,
		git,
		generation,
		refuse,
		remoteFiles,
	};
}

describe("refusal policy, trailers, scan diagnostics and arg parsing", () => {
	it("classifies refusal retry policy and validates refusal trailers strictly", () => {
		const policy = {
			"history-unreadable": "never-until-changed",
			"history-over-budget": "never-until-changed",
			"manifest-retired-format": "never-until-changed",
			"manifest-missing": "never-until-changed",
			"harness-set-narrowed": "never-until-changed",
			"harness-set-unknown": "never-until-changed",
			"watermark-ahead": "after-time",
			"export-state-invalid": "never-until-changed",
		} as const;
		expect(Object.keys(EXPORT_REFUSAL_HINTS).sort()).toEqual(Object.keys(policy).sort());
		const recovery = [
			"recovery-outbox-missing",
			"recovery-snapshot-unverified",
			"recovery-set-unrecorded",
			"recovery-harness-lost",
		] as const;
		for (const [code, expected] of Object.entries(policy) as [ExportRefusalCode, string][]) {
			expect(refusalRetryPolicy(code)).toBe(expected);
			const err = new RefusedExport(code);
			expect(err.code).toBe(code);
			expect(err.retry).toBe(expected);
			expect(err.message).toBe(
				`Export refused (${code}): ${EXPORT_REFUSAL_HINTS[code]}; state retained [export-refused]`,
			);
			expect(refusalTrailer(code)).toBe(`pi-stats-refusal: {"code":"${code}","retry":"${expected}"}`);
			// Legacy code-only trailers use this kit's policy; a two-field trailer carries the wire value.
			expect(parseRefusalTrailer(`noise\npi-stats-refusal: { "code" : "${code}" } \r\n\n`, 1)).toEqual({
				code,
				retry: expected,
			});
			expect(parseRefusalTrailer(`${refusalTrailer(code)}\n`, 1)).toEqual({ code, retry: expected });
		}
		for (const code of recovery) {
			expect(refusalRetryPolicy(code)).toBe("never-until-changed");
			expect(refusalTrailer(code)).toBe(`pi-stats-refusal: {"code":"${code}","retry":"never-until-changed"}`);
		}

		expect(parseRefusalTrailer('pi-stats-refusal:  \t{"code":"watermark-ahead"}', 1)).toEqual({
			code: "watermark-ahead",
			retry: "after-time",
		});

		// The exporter owns the decision: a known code with a different valid retry class is honored.
		expect(
			parseRefusalTrailer('pi-stats-refusal: {"code":"watermark-ahead","retry":"never-until-changed"}\n', 1),
		).toEqual({
			code: "watermark-ahead",
			retry: "never-until-changed",
		});
		expect(parseRefusalTrailer('pi-stats-refusal: {"retry":"after-time","code":"history-unreadable"}\n', 1)).toEqual({
			code: "history-unreadable",
			retry: "after-time",
		});
		const carried = new RefusedExport("history-unreadable", "after-time");
		expect(carried.retry).toBe("after-time");
		expect(carried.message).toBe(
			`Export refused (history-unreadable, retry after-time): ${EXPORT_REFUSAL_HINTS["history-unreadable"]}; state retained [export-refused]`,
		);

		for (const [stderr, status] of [
			['pi-stats-refusal: {"code":"watermark-ahead","retry":"now"}\n', 1],
			['pi-stats-refusal: {"code":"watermark-ahead","retry":1}\n', 1],
			['pi-stats-refusal: {"code":"watermark-ahead","retry":"after-time","x":"1"}\n', 1],
			['pi-stats-refusal: {"code":"history-unreadable","retry":"after-time","retry":"never-until-changed"}\n', 1],
			['pi-stats-refusal: {"code":"history-unreadable","code":"watermark-ahead"}\n', 1],
			['pi-stats-refusal: {"code":"history-unreadable","c\\u006fde":"watermark-ahead"}\n', 1],
			['pi-stats-refusal: {"code":"not-a-real-code"}\n', 1],
			['pi-stats-refusax: {"code":"history-unreadable"}\n', 1],
			['pi-stats-refusal: {"code":["history-unreadable"]}\n', 1],
			['pi-stats-refusal: {"code":"history-unreadable","extra":1}\n', 1],
			['pi-stats-refusal: {"code":4}\n', 1],
			['pi-stats-refusal: [{"code":"history-unreadable"}]\n', 1],
			["pi-stats-refusal: {broken}\n", 1],
			['pi-stats-refusal: {"code":"history-unreadable"}\nlater\n', 1],
			['pi-stats-refusal: {"code":"history-unreadable"}\n', 2],
			["", 1],
		] as const) {
			expect(parseRefusalTrailer(stderr, status)).toBeUndefined();
		}
	});

	it("forwards at most 20 valid scan diagnostics and sanitizes controls", () => {
		const lines: string[] = [];
		const valid = (i: number) =>
			`pi-stats-scan: ${JSON.stringify({ path: `/tmp/a\u202eb\u2028c\u2029d-${i}`, line: i, reason: "invalid-record" })}`;
		const input = [
			"unrelated stderr",
			"pi-stats-scan: {broken",
			'pi-stats-scan: ["not-obj"]',
			'pi-stats-scan: {"path":"","line":1,"reason":"invalid-record"}',
			'pi-stats-scan: {"path":"/a","line":-1,"reason":"invalid-record"}',
			'pi-stats-scan: {"path":"/a","line":1,"reason":"bogus"}',
			...Array.from({ length: 25 }, (_, i) => valid(i)),
		].join("\n");
		const count = forwardScanDiagnostics(input, (line) => lines.push(line));
		expect(count).toBe(20);
		expect(lines[0]).toContain("/tmp/a\ufffdb\ufffdc\ufffdd-0");
		// One line per record: no raw line or paragraph separator survives the JSON round trip.
		expect(lines.some((line) => /[\u2028\u2029]/.test(line))).toBe(false);

		// Default stderr writer works when write callback is omitted.
		const origWrite = process.stderr.write.bind(process.stderr);
		const written: string[] = [];
		process.stderr.write = ((chunk: string | Uint8Array) => {
			written.push(String(chunk));
			return true;
		}) as typeof process.stderr.write;
		try {
			expect(forwardScanDiagnostics(valid(0))).toBe(1);
		} finally {
			process.stderr.write = origWrite;
		}
		expect(written).toHaveLength(1);
	});

	it("validates explicit sync arguments and rejects unsafe roots or --replace-harnesses", async () => {
		expect(await parseSyncArgs([])).toEqual([]);
		const claude = join(dir, "claude");
		const codex = join(dir, "codex");
		const opencode = join(dir, "opencode.db");
		const explicit = [
			"--harness",
			"pi,claude,codex,opencode",
			"--claude-dir",
			claude,
			"--codex-dir",
			codex,
			"--opencode-db",
			opencode,
		];
		expect(await parseSyncArgs(explicit)).toEqual(explicit);

		const sym = join(dir, "sym-claude");
		symlinkSync(dir, sym);
		expect(hasPathControls("/ok/path")).toBe(false);
		expect(hasPathControls("/bad/\u202epath")).toBe(true);
		expect(hasPathControls("/bad/\npath")).toBe(true);

		await expect(parseSyncArgs(["--replace-harnesses"])).rejects.toThrow("Invalid usage export arguments");
		await expect(parseSyncArgs(["--harness"])).rejects.toThrow("Invalid usage export arguments");
		await expect(parseSyncArgs(["--harness", "pi", "--harness", "pi"])).rejects.toThrow(
			"Invalid usage export arguments",
		);
		await expect(parseSyncArgs(["--harness", "pi,pi"])).rejects.toThrow("Invalid usage harness selection");
		await expect(parseSyncArgs(["--harness", "unknown"])).rejects.toThrow("Invalid usage harness selection");
		await expect(parseSyncArgs(["--claude-dir", claude])).rejects.toThrow("Invalid usage root arguments");
		await expect(parseSyncArgs(["--harness", "claude", "--claude-dir", "relative/path"])).rejects.toThrow(
			"Invalid usage root arguments",
		);
		await expect(parseSyncArgs(["--harness", "claude", "--claude-dir", "/bad/\npath"])).rejects.toThrow(
			"Invalid usage root arguments",
		);
		await expect(parseSyncArgs(["--harness", "claude", "--claude-dir", sym])).rejects.toThrow("Unsafe usage root");

		const blockedDir = join(dir, "blocked-root");
		mkdirSync(blockedDir, { mode: 0o000 });
		try {
			await expect(parseSyncArgs(["--harness", "claude", "--claude-dir", join(blockedDir, "inside")])).rejects.toThrow(
				"Cannot inspect usage root",
			);
		} finally {
			chmodSync(blockedDir, 0o755);
		}
	});

	it("validates publication files and corroborates git diagnostics", async () => {
		const snap = join(dir, "snap");
		writeFileSync(snap, "not-a-dir");
		await expect(verifyPublicationFiles(snap, MACHINE_ID)).rejects.toThrow("not a regular directory");

		const snap2 = join(dir, "snap2");
		mkdirSync(snap2);
		await expect(verifyPublicationFiles(snap2, MACHINE_ID)).rejects.toThrow("Snapshot manifest missing");
		writeFileSync(join(snap2, "extra.txt"), "x");
		await expect(verifyPublicationFiles(snap2, MACHINE_ID)).rejects.toThrow("unexpected file or link");
		rmSync(join(snap2, "extra.txt"));
		writeFileSync(join(snap2, "manifest.json"), JSON.stringify({ version: 99, machineId: MACHINE_ID, shards: [] }));
		await expect(verifyPublicationFiles(snap2, MACHINE_ID)).rejects.toThrow("Invalid snapshot manifest");
		writeFileSync(
			join(snap2, "manifest.json"),
			JSON.stringify({
				version: 3,
				machineId: MACHINE_ID,
				shards: [{ month: MONTH, file: "bad", sha256: "x", bytes: 1 }],
			}),
		);
		await expect(verifyPublicationFiles(snap2, MACHINE_ID)).rejects.toThrow("Invalid snapshot shard reference");

		// Size mismatch
		const body = gzipSync("{}");
		const sha = createHash("sha256").update(body).digest("hex");
		const file = `${MONTH}-${sha}.json.gz`;
		writeFileSync(join(snap2, file), body);
		writeFileSync(
			join(snap2, "manifest.json"),
			JSON.stringify({
				version: 3,
				machineId: MACHINE_ID,
				shards: [{ month: MONTH, file, sha256: sha, bytes: body.length + 1 }],
			}),
		);
		await expect(verifyPublicationFiles(snap2, MACHINE_ID)).rejects.toThrow("Snapshot shard size mismatch");

		// Corroborated git diagnostics
		const fakeGitDir = join(dir, "fake-git");
		mkdirSync(fakeGitDir);
		const idx = join(fakeGitDir, "index");
		writeFileSync(`${idx}.lock`, "");
		expect(await gitDiagnostic(`fatal: Unable to create '${idx}.lock': File exists.`, ["add"], 128, idx)).toContain(
			"[git-index-locked]",
		);
		rmSync(`${idx}.lock`);
		symlinkSync(fakeGitDir, `${idx}.lock`);
		expect(await gitDiagnostic(`fatal: Unable to create '${idx}.lock': File exists.`, ["add"], 128, idx)).toContain(
			"[git-error]",
		);
		rmSync(`${idx}.lock`);
		expect(await gitDiagnostic(`fatal: Unable to create '${idx}.lock': File exists.`, ["add"], 128, idx)).toContain(
			"[git-error]",
		);
		chmodSync(fakeGitDir, 0o555);
		try {
			expect(
				await gitDiagnostic(`fatal: Unable to create '${idx}.lock': Permission denied`, ["add"], 128, idx),
			).toContain("[git-permission-denied]");
			expect(
				await gitDiagnostic(`fatal: Unable to create '${idx}.lock': Operation not permitted`, ["add"], 128, idx),
			).toContain("[git-error]");
		} finally {
			chmodSync(fakeGitDir, 0o755);
		}
		// checkWriteTree ignores ENOENT mid-walk race on readdir.
		await expect(
			checkWriteTree(fakeGitDir, (async () => {
				throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
			}) as unknown as typeof import("node:fs/promises").readdir),
		).resolves.toBeUndefined();
		expect(
			await gitDiagnostic(
				"fatal: not a git repository (or any of the parent directories): .git",
				["rev-parse"],
				128,
				"",
			),
		).toContain("[git-not-repository]");
		expect(await gitDiagnostic("something else", ["push"], 1, "")).toContain("[git-error]");
	});
});

describe("syncUsage end-to-end", () => {
	it("publishes only referenced shards, prunes legacy generations, preserves other machines, and stays idempotent", async () => {
		const { env, git, remote, generation, remoteFiles, snapshot } = makeFixture(true);
		const first = generation(1, "retained generation");
		await syncUsage({ env });
		expect(remoteFiles()).toContain(`${OWN}/${first}`);

		const ignored = generation(1, "never referenced");
		const latest = generation(3, "latest generation");
		await syncUsage({ env });
		expect(remoteFiles().sort()).toEqual([`${OTHER}/manifest.json`, `${OWN}/manifest.json`, `${OWN}/${latest}`].sort());
		expect(existsSync(join(snapshot, first))).toBe(true);
		expect(existsSync(join(snapshot, ignored))).toBe(true);

		const tip = git(remote, "rev-parse", "pi-usage");
		await syncUsage({ env });
		expect(git(remote, "rev-parse", "pi-usage")).toBe(tip);
	});

	it("runs the default bounded-subprocess export and import without PI_USAGE_EXPORTER and surfaces refusals and scan errors", async () => {
		const { env, agent, remoteFiles } = makeFixture(false);
		sessionFile(join(agent, "sessions", "proj", "s.jsonl"), {
			startMs: at("2026-10-01"),
			lines: [assistantLine({ ms: at("2026-10-01"), provider: "p", model: "m", input: 10 })],
		});
		const result = await syncDefault({ env, args: ["--harness", "pi,claude"] });
		expect(result.machineId).toMatch(/^[0-9a-f-]{36}$/i);
		expect(remoteFiles().some((f) => f === `machines/${result.machineId}/manifest.json`)).toBe(true);

		// Narrowing harness set triggers in-process RefusedExport without --replace-harnesses.
		await expect(syncDefault({ env, args: ["--harness", "pi"] })).rejects.toMatchObject({
			name: "RefusedExport",
			code: "harness-set-narrowed",
			retry: "never-until-changed",
		});

		// Non-refusal, non-IncompleteScan in-process export error (e.g. .export.lock held).
		const lockOutbox = join(agent, "pi-session-kit/sync-outbox/machines", result.machineId, ".export.lock");
		mkdirSync(lockOutbox);
		try {
			await expect(syncDefault({ env, args: ["--harness", "pi,claude"] })).rejects.toThrow(
				"failed (1); state retained",
			);
		} finally {
			rmSync(lockOutbox, { recursive: true });
		}

		// Corrupt pi transcript triggers IncompleteScan forwarding via stderr (both injected and default stderr).
		writeFileSync(join(agent, "sessions", "proj", "bad.jsonl"), "{not-json\n");
		const stderrLines: string[] = [];
		await expect(
			syncDefault({ env, args: ["--harness", "pi,claude"], stderr: (t) => stderrLines.push(t) }),
		).rejects.toThrow("failed (1); state retained");
		expect(stderrLines.join("")).toContain("pi-stats-scan:");

		const origWrite = process.stderr.write.bind(process.stderr);
		const defLines: string[] = [];
		process.stderr.write = ((chunk: string | Uint8Array) => {
			defLines.push(String(chunk));
			return true;
		}) as typeof process.stderr.write;
		try {
			await expect(syncDefault({ env, args: ["--harness", "pi,claude"] })).rejects.toThrow(
				"failed (1); state retained",
			);
		} finally {
			process.stderr.write = origWrite;
		}
		expect(defLines.join("")).toContain("pi-stats-scan:");
	});

	it("scrubs inherited harness root env vars during default export unless passed explicitly", async () => {
		const { env, agent, checkout } = makeFixture(false);
		const seeded = seedHarnessHome(join(dir, "seeded-harness"));
		const emptyHome = join(dir, "empty-home");
		mkdirSync(emptyHome, { recursive: true });
		sessionFile(join(agent, "sessions", "proj", "s.jsonl"), {
			startMs: at("2026-10-01"),
			lines: [assistantLine({ ms: at("2026-10-01"), provider: "p", model: "m", input: 10 })],
		});
		const leakedEnv: NodeJS.ProcessEnv = {
			...env,
			CLAUDE_CONFIG_DIR: seeded.claude,
			CODEX_HOME: seeded.codex,
		};
		const prevClaude = process.env.CLAUDE_CONFIG_DIR;
		const prevCodex = process.env.CODEX_HOME;
		process.env.CLAUDE_CONFIG_DIR = seeded.claude;
		process.env.CODEX_HOME = seeded.codex;
		try {
			const harnessesInCheckout = (machineId: string): string[] => {
				const machineDir = join(checkout, "machines", machineId);
				const manifest = JSON.parse(readFileSync(join(machineDir, "manifest.json"), "utf8")) as Manifest;
				const seen = new Set<string>();
				for (const ref of manifest.shards) {
					const decoded = decodeShard(readFileSync(join(machineDir, ref.file)), manifest, ref.month);
					for (const event of decoded.events) seen.add(event.harness ?? "pi");
				}
				return [...seen].sort();
			};
			const res = await syncDefault({
				env: leakedEnv,
				homeDir: emptyHome,
				args: ["--harness", "pi,claude,codex"],
			});
			expect(harnessesInCheckout(res.machineId)).toEqual(["pi"]);

			// Explicit --claude-dir forwards the root and publishes claude history while codex stays scrubbed.
			const resExplicit = await syncDefault({
				env: leakedEnv,
				homeDir: emptyHome,
				args: ["--harness", "pi,claude,codex", "--claude-dir", seeded.claude],
			});
			expect(harnessesInCheckout(resExplicit.machineId)).toEqual(["claude", "pi"]);
		} finally {
			if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
			else process.env.CLAUDE_CONFIG_DIR = prevClaude;
			if (prevCodex === undefined) delete process.env.CODEX_HOME;
			else process.env.CODEX_HOME = prevCodex;
		}
	});

	it("rejects same-length corrupt shard before mutating checkout or branch", async () => {
		const { env, git, checkout, remote, generation } = makeFixture(true);
		generation(1, "valid");
		await syncUsage({ env });
		const tip = git(remote, "rev-parse", "pi-usage");
		generation(3, "corrupt", true);
		await expect(syncUsage({ env })).rejects.toThrow("Snapshot shard digest mismatch");
		expect(git(remote, "rev-parse", "pi-usage")).toBe(tip);
		expect(git(checkout, "status", "--porcelain")).toBe("");
	});

	it("preserves old checkout after orphan replacement and resyncs from retained outbox", async () => {
		const { env, git, source, checkout, remote, generation, remoteFiles } = makeFixture(true);
		const file = generation(3, "retain me");
		await syncUsage({ env });
		const tip = git(checkout, "rev-parse", "HEAD");
		git(source, "switch", "--orphan", "replacement");
		writeFileSync(join(source, "README.md"), "data\n");
		git(source, "add", "--", "README.md");
		git(source, "commit", "--quiet", "-m", "Replace fixture history");
		git(source, "push", remote, "replacement");
		git(remote, "update-ref", "refs/heads/pi-usage", "refs/heads/replacement");
		await expect(syncUsage({ env })).rejects.toThrow("preserve checkout and reclone");
		expect(git(checkout, "rev-parse", "HEAD")).toBe(tip);
		rmSync(checkout, { recursive: true });
		await syncUsage({ env });
		expect(remoteFiles()).toContain(`${OWN}/${file}`);
		expect(git(remote, "rev-list", "--count", "pi-usage")).toBe("2");
	});

	it("reports each external exporter refusal without leaking diagnostic and leaves invalid trailers unclassified", async () => {
		const { env, refuse, calls, git, remote } = makeFixture(true);
		const tip = git(remote, "rev-parse", "pi-usage");
		for (const [code, hint] of Object.entries(EXPORT_REFUSAL_HINTS)) {
			refuse(`private diagnostic\npi-stats-refusal: { "code" : "${code}" } \r\n\n`);
			await expect(syncUsage({ env, args: ["--harness", "pi"] })).rejects.toThrow(
				`Export refused (${code}): ${hint}; state retained [export-refused]`,
			);
		}
		const argv = readFileSync(calls, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as string[]);
		expect(argv).toHaveLength(Object.keys(EXPORT_REFUSAL_HINTS).length);
		expect(argv.every((a) => !a.includes("--replace-harnesses"))).toBe(true);
		expect(git(remote, "rev-parse", "pi-usage")).toBe(tip);

		// Malformed JSON and ambiguous trailers must never leak exporter text or classify a refusal.
		for (const trailer of [
			'pi-stats-refusal: {"co\\qde":"history-unreadable"}',
			'pi-stats-refusal: {"code":"history-\\qunreadable"}',
			'pi-stats-refusal: {"code":\u00a0"history-unreadable"}',
			'pi-stats-refusal: {"code":"watermark-ahead","retry":"after-time"}\npi-stats-refusal: {"code":"watermark-ahead","retry":"never-until-changed"}',
		]) {
			refuse(`private exporter text\n${trailer}\n`, 1);
			const failure = await syncUsage({ env }).then(
				() => "unexpected success",
				(error: Error) => error.message,
			);
			expect(failure).toMatch(/failed \(1\); state retained$/);
			expect(failure).not.toContain("private exporter text");
			expect(failure).not.toContain("pi-stats-refusal");
		}

		// Invalid trailer stays unclassified.
		refuse('pi-stats-refusal: {"code":"unknown"}\n', 1);
		await expect(syncUsage({ env })).rejects.toThrow("failed (1); state retained");
		await expect(syncUsage({ env, args: ["--harness", "pi"] })).rejects.toThrow("failed (1); state retained");
	});

	it("enforces path isolation, identity, deadline and branch safety guards", async () => {
		const { env, source, remote, checkout, agent, git, generation } = makeFixture(true);
		await expect(syncUsage({ env: { ...env, PI_USAGE_DEADLINE_MS: "0" } })).rejects.toThrow("PI_USAGE_DEADLINE_MS");
		await expect(syncUsage({ env: { ...env, PI_USAGE_CHECKOUT: source } })).rejects.toThrow(
			"Usage checkout must be separate from chezmoi source",
		);
		await expect(syncUsage({ env: { ...env, PI_USAGE_AGENT_DIR: source } })).rejects.toThrow(
			"Agent state must be separate from chezmoi source",
		);
		await expect(syncUsage({ env: { ...env, PI_USAGE_CHECKOUT: join(agent, "pi-session-kit") } })).rejects.toThrow(
			"Usage checkout must be separate from agent state",
		);
		await expect(syncUsage({ env: { ...env, PI_USAGE_REMOTE: "-bad" } })).rejects.toThrow("Invalid usage remote");

		// Symlink inside agent state refused.
		const stateDir = join(agent, "pi-session-kit");
		mkdirSync(stateDir, { recursive: true });
		const linkPath = join(stateDir, "bad-link");
		symlinkSync(source, linkPath);
		await expect(syncUsage({ env })).rejects.toThrow("Agent state contains a symlink");
		rmSync(linkPath);

		// Missing local identity in source refused.
		git(source, "config", "--local", "--unset", "user.name");
		await expect(syncUsage({ env })).rejects.toThrow("Source repository requires local user.name and user.email");
		git(source, "config", "--local", "user.name", "Fixture");

		// Partial clone leftover refused.
		mkdirSync(`${checkout}.clone-${process.pid}`);
		generation(3, "ok");
		await expect(syncUsage({ env })).rejects.toThrow("Partial clone exists");
		rmSync(`${checkout}.clone-${process.pid}`, { recursive: true });

		// Valid sync, then test checkout safety guards.
		await syncUsage({ env });
		writeFileSync(join(checkout, "stray.txt"), "dirty");
		await expect(syncUsage({ env })).rejects.toThrow("Unrelated checkout edits");
		rmSync(join(checkout, "stray.txt"));

		// Wrong branch refused.
		git(checkout, "checkout", "-b", "other");
		await expect(syncUsage({ env })).rejects.toThrow("Usage checkout must stay on pi-usage");
		git(checkout, "checkout", "pi-usage");

		// Remote mismatch refused.
		git(checkout, "remote", "set-url", "origin", "/tmp/other.git");
		await expect(syncUsage({ env })).rejects.toThrow("Usage remote differs from configured remote");
		git(checkout, "remote", "set-url", "origin", remote);

		// Unfinished Git operation (MERGE_HEAD) refused.
		const commonDir = git(checkout, "rev-parse", "--git-common-dir");
		writeFileSync(join(checkout, commonDir, "MERGE_HEAD"), "deadbeef\n");
		await expect(syncUsage({ env })).rejects.toThrow("Unfinished Git operation");
		rmSync(join(checkout, commonDir, "MERGE_HEAD"));

		// Non-data file tracked on branch refused.
		writeFileSync(join(checkout, "secret.txt"), "nope");
		git(checkout, "add", "secret.txt");
		git(checkout, "commit", "--quiet", "-m", "Add non-data file");
		await expect(syncUsage({ env })).rejects.toThrow("Usage branch contains non-data files");
		git(checkout, "reset", "--hard", "HEAD~1");

		// Symlink at checkout/machines (when ignored so git status stays clean) refused.
		writeFileSync(join(checkout, ".gitignore"), "machines\n");
		git(checkout, "add", ".gitignore");
		git(checkout, "commit", "--quiet", "-m", "Ignore machines");
		git(checkout, "rm", "-r", "--quiet", "--cached", "machines");
		rmSync(join(checkout, "machines"), { recursive: true });
		git(checkout, "commit", "--quiet", "-m", "Drop tracked machines");
		symlinkSync(dir, join(checkout, "machines"));
		await expect(syncUsage({ env })).rejects.toThrow("machines is not a regular directory");
		rmSync(join(checkout, "machines"));
		git(checkout, "reset", "--hard", "HEAD~2");

		// Non-regular file (FIFO) and unreadable directory in agent state refused.
		const fifoPath = join(stateDir, "pipe");
		execFileSync("mkfifo", [fifoPath]);
		await expect(syncUsage({ env })).rejects.toThrow("non-regular file");
		rmSync(fifoPath);

		const unreadableSub = join(stateDir, "no-read");
		mkdirSync(unreadableSub, { mode: 0o000 });
		try {
			await expect(syncUsage({ env })).rejects.toThrow();
		} finally {
			chmodSync(unreadableSub, 0o755);
			rmSync(unreadableSub, { recursive: true });
		}

		// Spawn error (missing chezmoi binary when source env vars are unset and PATH is empty).
		const noSourceEnv: NodeJS.ProcessEnv = { ...env, PATH: "" };
		delete noSourceEnv.PI_USAGE_SOURCE_DIR;
		delete noSourceEnv.CHEZMOI_SOURCE_DIR;
		await expect(syncUsage({ env: noSourceEnv })).rejects.toThrow();

		// Checkout sharing source git common dir (worktree) refused.
		const wtCheckout = join(dir, "wt-checkout");
		git(source, "worktree", "add", "--quiet", wtCheckout, "HEAD");
		await expect(syncUsage({ env: { ...env, PI_USAGE_CHECKOUT: wtCheckout } })).rejects.toThrow(
			"Usage checkout shares the chezmoi git directory",
		);
		git(source, "worktree", "remove", "--force", wtCheckout);

		// Subdirectory of a git repo (not independent toplevel) refused.
		const subCheckout = join(checkout, "sub");
		mkdirSync(subCheckout);
		await expect(syncUsage({ env: { ...env, PI_USAGE_CHECKOUT: subCheckout } })).rejects.toThrow(
			"Usage checkout is not an independent repository root",
		);
		rmSync(subCheckout, { recursive: true });

		// Default checkout and agentDir fallback when env overrides are unset, plus canonical EACCES.
		const defaultEnv: NodeJS.ProcessEnv = { ...env, PI_USAGE_DEADLINE_MS: "0" };
		delete defaultEnv.PI_USAGE_CHECKOUT;
		delete defaultEnv.PI_USAGE_AGENT_DIR;
		delete defaultEnv.PI_CODING_AGENT_DIR;
		await expect(syncUsage({ env: defaultEnv, homeDir: dir })).rejects.toThrow("PI_USAGE_DEADLINE_MS");

		const blockedParent = join(dir, "blocked-canonical");
		mkdirSync(blockedParent, { mode: 0o000 });
		try {
			await expect(syncUsage({ env: { ...env, PI_USAGE_CHECKOUT: join(blockedParent, "c") } })).rejects.toThrow();
		} finally {
			chmodSync(blockedParent, 0o755);
		}

		// Resolve remote from source's origin when PI_USAGE_REMOTE is unset.
		git(source, "remote", "add", "origin", remote);
		const noRemoteEnv: NodeJS.ProcessEnv = { ...env };
		delete noRemoteEnv.PI_USAGE_REMOTE;
		await syncUsage({ env: noRemoteEnv });

		// Failing git command (clone nonexistent remote) surfaces corroborated diagnostic.
		await expect(
			syncUsage({
				env: { ...env, PI_USAGE_CHECKOUT: join(dir, "absent-clone"), PI_USAGE_REMOTE: join(dir, "no-such-remote.git") },
			}),
		).rejects.toThrow("[git-error]");

		// Checkout-local author.name override is preserved while missing user.email is repaired.
		git(checkout, "config", "--local", "author.name", "Custom Author");
		git(checkout, "config", "--local", "--unset", "user.email");
		await syncUsage({ env });
		expect(git(checkout, "config", "--local", "--get", "user.email")).toBe("fixture@example.invalid");
	});

	it("handles push rejection, concurrent remote advance retry, bad exporter replies, output limit, and in-process import failure", async () => {
		const { env, remote, checkout, exporter, git, generation } = makeFixture(true);
		generation(3, "initial");
		await syncUsage({ env });

		// Stable push rejection (pre-receive exits 1 without advancing remote) stops immediately.
		const hook = join(remote, "hooks", "pre-receive");
		writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		generation(3, "second");
		await expect(syncUsage({ env })).rejects.toThrow("Usage push rejected");
		rmSync(hook);
		// Retry succeeds now that hook is gone.
		await syncUsage({ env });

		// Concurrent remote advance triggers rebase + push retry and succeeds.
		const otherClone = join(dir, "other-clone");
		git(dir, "clone", "--quiet", "--branch", "pi-usage", remote, otherClone);
		git(otherClone, "config", "user.name", "Other");
		git(otherClone, "config", "user.email", "other@example.invalid");
		const marker = join(dir, "hook-once");
		// Setup: otherClone commits an update to another machine's manifest, and that commit is stored in the
		// remote under a side ref. The hook below then moves `pi-usage` onto it while rejecting the first push, so
		// the sync sees a non-fast-forward push rejection with a remote that really advanced and must fetch,
		// rebase and push again.
		mkdirSync(join(otherClone, OTHER), { recursive: true });
		writeFileSync(
			join(otherClone, OTHER, "manifest.json"),
			JSON.stringify({
				version: 3,
				machineId: "22222222-2222-4222-8222-222222222222",
				label: "Updated Other",
				exportedAt: at("2026-10-02"),
				lastGoodAt: { pi: at("2026-10-02") },
				shards: [],
			}),
		);
		git(otherClone, "add", "--", OTHER);
		git(otherClone, "commit", "--quiet", "-m", "Concurrent other machine update");
		const concurrentSha = git(otherClone, "rev-parse", "HEAD");
		git(otherClone, "push", "--quiet", remote, `${concurrentSha}:refs/heads/concurrent`);
		writeFileSync(
			hook,
			`#!/bin/sh
if [ ! -f ${JSON.stringify(marker)} ]; then
  touch ${JSON.stringify(marker)}
  env -u GIT_QUARANTINE_PATH git update-ref refs/heads/pi-usage ${concurrentSha}
  exit 1
fi
exit 0
`,
			{ mode: 0o755 },
		);
		generation(3, "third-after-race");
		await syncUsage({ env });
		rmSync(hook);
		expect(git(remote, "log", "--format=%s", "-n", "2", "pi-usage")).toContain("Concurrent other machine update");

		// Invalid JSON, invalid UUID, and out-of-outbox snapshotDir from external exporter.
		writeFileSync(exporter, "console.log('not-json');\n");
		await expect(syncUsage({ env })).rejects.toThrow("Export returned invalid JSON");
		writeFileSync(exporter, "console.log('[]');\n");
		await expect(syncUsage({ env })).rejects.toThrow("Export returned invalid JSON");
		writeFileSync(
			exporter,
			`console.log(JSON.stringify(${JSON.stringify({ machineId: "bad", snapshotDir: "/tmp" })}));\n`,
		);
		await expect(syncUsage({ env })).rejects.toThrow("invalid machine UUID");
		writeFileSync(exporter, "console.log('{}');\n");
		await expect(syncUsage({ env })).rejects.toThrow("invalid machine UUID");
		writeFileSync(exporter, `console.log(JSON.stringify({ machineId: ${JSON.stringify(MACHINE_ID)} }));\n`);
		await expect(syncUsage({ env })).rejects.toThrow("outside its outbox");
		writeFileSync(
			exporter,
			`console.log(JSON.stringify({ machineId: ${JSON.stringify(MACHINE_ID)}, snapshotDir: "/tmp/outside" }));\n`,
		);
		await expect(syncUsage({ env })).rejects.toThrow("outside its outbox");

		// Exceeding 1 MiB stdout or stderr output limit kills subprocess and fails closed.
		writeFileSync(exporter, "process.stdout.write('x'.repeat(1_200_000));\n");
		await expect(syncUsage({ env })).rejects.toThrow("exceeded time/output limit");
		writeFileSync(exporter, "process.stderr.write('x'.repeat(1_200_000));\n");
		await expect(syncUsage({ env })).rejects.toThrow("exceeded time/output limit");

		// External import writing to stderr and failing surfaces failure without git diagnostic.
		const snapDir = join(env.PI_USAGE_AGENT_DIR as string, "pi-session-kit/sync-outbox", OWN);
		writeFileSync(
			exporter,
			`if (process.argv[2] === 'export') console.log(JSON.stringify(${JSON.stringify({ machineId: MACHINE_ID, snapshotDir: snapDir })}));
else { process.stderr.write('import err\\n'); process.exitCode = 1; }\n`,
		);
		await expect(syncUsage({ env })).rejects.toThrow("failed (1); state retained");

		// Restore valid exporter, deterministically exhaust network budget after git fetch, then test process-group timeout.
		writeFileSync(
			exporter,
			`if (process.argv[2] === 'export') console.log(JSON.stringify(${JSON.stringify({ machineId: MACHINE_ID, snapshotDir: snapDir })}));
else console.log('{}');\n`,
		);
		writeFileSync(hook, "#!/bin/sh\nsleep 2\nexit 0\n", { mode: 0o755 });
		generation(3, "timeout-case");
		let perfCalls = 0;
		const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => ++perfCalls * 100_000);
		try {
			await expect(syncUsage({ env })).rejects.toThrow("60s network budget exhausted");
		} finally {
			perfSpy.mockRestore();
		}
		await expect(syncUsage({ env: { ...env, PI_USAGE_DEADLINE_MS: "400" } })).rejects.toThrow(
			"exceeded time/output limit",
		);
		rmSync(hook);
		// Sync once cleanly so checkout matches remote before remote modifies OWN.
		await syncUsage({ env });

		// Own snapshot changed during rebase is refused.
		git(otherClone, "fetch", "--quiet", remote, "pi-usage");
		git(otherClone, "reset", "--quiet", "--hard", "FETCH_HEAD");
		mkdirSync(join(otherClone, OWN), { recursive: true });
		writeFileSync(
			join(otherClone, OWN, "manifest.json"),
			JSON.stringify({ version: 3, machineId: MACHINE_ID, shards: [] }),
		);
		git(otherClone, "add", "--", OWN);
		git(otherClone, "commit", "--quiet", "-m", "Modify own snapshot remotely");
		git(otherClone, "push", "--quiet", remote, "HEAD:refs/heads/pi-usage");
		await expect(syncUsage({ env })).rejects.toThrow("Own snapshot changed during rebase");
		// Reset checkout to remote HEAD so subsequent tests start clean.
		git(checkout, "fetch", "--quiet", "origin", "pi-usage");
		git(checkout, "reset", "--quiet", "--hard", "FETCH_HEAD");

		// Staged files mismatch when .gitignore hides a shard file.
		writeFileSync(join(checkout, ".gitignore"), "*.gz\n");
		git(checkout, "add", ".gitignore");
		git(checkout, "commit", "--quiet", "-m", "Ignore gz");
		generation(3, "ignored-shard");
		await expect(syncUsage({ env })).rejects.toThrow("Staged files do not match the snapshot manifest");
		git(checkout, "reset", "--quiet", "--hard", "HEAD~1");
		git(checkout, "clean", "-fdq");

		// Push retry exhaustion (4 consecutive remote advances exceeds max 3 retries).
		const shas: string[] = [];
		for (let i = 1; i <= 4; i++) {
			writeFileSync(
				join(otherClone, OTHER, "manifest.json"),
				JSON.stringify({
					version: 3,
					machineId: "22222222-2222-4222-8222-222222222222",
					label: `Advance ${i}`,
					exportedAt: at("2026-10-02") + i * 1000,
					lastGoodAt: { pi: at("2026-10-02") + i * 1000 },
					shards: [],
				}),
			);
			git(otherClone, "add", "--", OTHER);
			git(otherClone, "commit", "--quiet", "-m", `Advance ${i}`);
			shas.push(git(otherClone, "rev-parse", "HEAD"));
		}
		git(otherClone, "push", "--quiet", remote, `${shas[3]}:refs/heads/advances`);
		const countFile = join(dir, "hook-count");
		writeFileSync(countFile, "0");
		writeFileSync(
			hook,
			`#!/bin/sh
n=$(cat ${JSON.stringify(countFile)})
n=$((n + 1))
printf "%s" "$n" > ${JSON.stringify(countFile)}
case "$n" in
  1) sha=${shas[0]} ;;
  2) sha=${shas[1]} ;;
  3) sha=${shas[2]} ;;
  *) sha=${shas[3]} ;;
esac
env -u GIT_QUARANTINE_PATH git update-ref refs/heads/pi-usage "$sha"
exit 1
`,
			{ mode: 0o755 },
		);
		generation(3, "exhaust-retries");
		await expect(syncUsage({ env })).rejects.toThrow("Usage push rejected");
		rmSync(hook);

		// In-process import failure when another machine's manifest in checkout is corrupt.
		git(checkout, "fetch", "--quiet", "origin", "pi-usage");
		git(checkout, "reset", "--quiet", "--hard", "FETCH_HEAD");
		writeFileSync(join(checkout, OTHER, "manifest.json"), "{}");
		git(checkout, "add", "--", OTHER);
		git(checkout, "commit", "--quiet", "-m", "Corrupt other manifest");
		git(checkout, "push", "--quiet", remote, "pi-usage");
		const inProcEnv = { ...env };
		delete inProcEnv.PI_USAGE_EXPORTER;
		sessionFile(join(env.PI_USAGE_AGENT_DIR as string, "sessions", "proj", "s.jsonl"), {
			startMs: at("2026-10-01"),
			lines: [assistantLine({ ms: at("2026-10-01"), provider: "p", model: "m", input: 1 })],
		});
		await expect(syncDefault({ env: inProcEnv })).rejects.toThrow("failed (1); state retained");
	}, 60_000);
});

describe("fail-closed git inspection and kill fallback", () => {
	/** Put a `git` shim first on PATH that fakes one exit status for one invocation made inside the checkout. */
	function shimGit(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
		const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
		const bin = join(dir, "shim-bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(
			join(bin, "git"),
			`#!/bin/sh
rule="$GIT_SHIM_RULE"
if [ -n "$rule" ]; then
  rest="\${rule#*|}"
  want="\${rest%%|*}"
  code="\${rest#*|}"
  case "$PWD" in
    */"\${rule%%|*}")
      if [ "$*" = "$want" ]; then
        [ "$code" = 0 ] || exit "$code"
        exit 0
      fi
      ;;
  esac
fi
exec ${JSON.stringify(real)} "$@"
`,
			{ mode: 0o755 },
		);
		return { ...env, PATH: `${bin}:${env.PATH}` };
	}
	const rule = (args: string, code: number): string => `checkout|${args}|${code}`;

	it("refuses checkout identity writes and reads that fail or come back empty instead of continuing", async () => {
		const { env, git, checkout, generation } = makeFixture(true);
		generation(3, "initial");
		await syncUsage({ env });
		const shimmed = shimGit(env);
		const message = "Cannot inspect usage checkout local identity; state retained";
		// An unreadable field is never "repaired" by writing over it.
		git(checkout, "config", "--local", "--unset", "user.name");
		await expect(
			syncUsage({ env: { ...shimmed, GIT_SHIM_RULE: rule("config --local --get user.name", 2) } }),
		).rejects.toThrow(message);
		expect(() => git(checkout, "config", "--local", "--get", "user.name")).toThrow();
		git(checkout, "config", "--local", "user.name", "Fixture");
		// A failed repair read must not write; only exit 1 (unset) or an empty value is repaired.
		await expect(
			syncUsage({ env: { ...shimmed, GIT_SHIM_RULE: rule("config --local --get user.name", 2) } }),
		).rejects.toThrow(message);
		// A failed role read does not fall back to user.*.
		await expect(
			syncUsage({ env: { ...shimmed, GIT_SHIM_RULE: rule("config --local --get author.email", 2) } }),
		).rejects.toThrow(message);
		// Empty role and user values are refused rather than accepted as an identity.
		await expect(
			syncUsage({ env: { ...shimmed, GIT_SHIM_RULE: rule("config --local --get user.name", 0) } }),
		).rejects.toThrow(message);
		// An unset role field (exit 1) still falls back to the validated user.* value.
		await syncUsage({ env: { ...shimmed, GIT_SHIM_RULE: rule("config --local --get committer.name", 1) } });
	});

	it("repairs an unset or empty checkout identity and refuses unrecoverable index and history inspection", async () => {
		const { env, git, checkout, generation } = makeFixture(true);
		generation(3, "initial");
		await syncUsage({ env });
		git(checkout, "config", "--local", "user.name", "");
		git(checkout, "config", "--local", "--unset", "user.email");
		await syncUsage({ env });
		expect(git(checkout, "config", "--local", "--get", "user.name")).toBe("Fixture");
		expect(git(checkout, "config", "--local", "--get", "user.email")).toBe("fixture@example.invalid");

		const shimmed = shimGit(env);
		generation(3, "changed");
		await expect(syncUsage({ env: { ...shimmed, GIT_SHIM_RULE: rule("diff --cached --quiet", 2) } })).rejects.toThrow(
			"Cannot inspect usage index",
		);
		const history = "merge-base HEAD refs/remotes/origin/pi-usage";
		await expect(syncUsage({ env: { ...shimmed, GIT_SHIM_RULE: rule(history, 1) } })).rejects.toThrow(
			"Usage history changed; preserve checkout and reclone",
		);
		await expect(syncUsage({ env: { ...shimmed, GIT_SHIM_RULE: rule(history, 128) } })).rejects.toThrow(
			"Cannot compare usage histories; state retained",
		);
	});

	it("falls back to killing the child when the process group cannot be signalled, and tolerates a gone group", async () => {
		const { env, exporter } = makeFixture(true);
		writeFileSync(exporter, "process.stdout.write('x'.repeat(1_200_000));\n");
		const realKill = process.kill.bind(process);
		for (const code of ["EPERM", "ESRCH"]) {
			let first = true;
			const spy = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
				if (pid < 0 && first) {
					first = false;
					throw Object.assign(new Error(code), { code });
				}
				return realKill(pid, signal);
			}) as typeof process.kill);
			try {
				await expect(syncUsage({ env })).rejects.toThrow("exceeded time/output limit");
			} finally {
				spy.mockRestore();
			}
		}
	});

	it("keeps the real cause for bundled exporter failures and only rewraps an external exporter's usage error", async () => {
		const { env, exporter, refuse } = makeFixture(true);
		const args = ["--harness", "pi"];
		const usageText = (text: string): string =>
			`process.stderr.write(${JSON.stringify(text)}); process.exitCode = 1;\n`;
		writeFileSync(exporter, usageText("usage: export --agent-dir DIR --output OUT\n"));
		await expect(syncUsage({ env, args })).rejects.toThrow("Explicit harness export failed");
		// No explicit flags were forwarded, so a usage error is not about them.
		await expect(syncUsage({ env })).rejects.toThrow("failed (1); state retained");
		// A non-usage failure of an external exporter is not blamed on the flags either.
		refuse("something else\n");
		await expect(syncUsage({ env, args })).rejects.toThrow("failed (1); state retained");
		// The bundled exporter (PI_USAGE_EXPORTER unset) never gets the flag hint, even for a usage error.
		const bundled = { ...env };
		delete bundled.PI_USAGE_EXPORTER;
		writeFileSync(exporter, usageText("usage: export --agent-dir DIR --output OUT\n"));
		await expect(syncUsage({ env: bundled, args, entry: exporter })).rejects.toThrow("failed (1); state retained");
	});

	it("runs `node dist/pi-stats-export.mjs sync` with PI_USAGE_EXPORTER unset and publishes", () => {
		const { env, agent, remoteFiles } = makeFixture(false);
		sessionFile(join(agent, "sessions", "proj", "s.jsonl"), {
			startMs: at("2026-10-01"),
			lines: [assistantLine({ ms: at("2026-10-01"), provider: "p", model: "m", input: 10 })],
		});
		const stdout = execFileSync("node", [DIST, "sync"], {
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		const { machineId } = JSON.parse(stdout) as { machineId: string };
		expect(remoteFiles()).toContain(`machines/${machineId}/manifest.json`);
	});

	it("clones through a scheduled run and still passes a later manual sync's remote check", async () => {
		const { root, env, source, remote, git, remoteFiles } = makeFixture(false);
		// The source origin is HTTPS; scheduled runs rewrite it to SSH, which a `ssh` shim serves from the fixture remote.
		git(source, "remote", "add", "origin", "https://github.com/nredd/fixture.git");
		const bin = join(root, ".local/bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(
			join(bin, "ssh"),
			`#!/bin/sh
for last; do :; done
case "$last" in
  git-upload-pack*) exec git upload-pack ${JSON.stringify(remote)} ;;
  git-receive-pack*) exec git receive-pack ${JSON.stringify(remote)} ;;
esac
exit 1
`,
			{ mode: 0o755 },
		);
		sessionFile(join(root, ".pi/agent/sessions/proj/s.jsonl"), {
			startMs: at("2026-10-01"),
			lines: [assistantLine({ ms: at("2026-10-01"), provider: "p", model: "m", input: 10 })],
		});
		const nodeBinary = join(root, "fixture-node");
		const nodeAlias = join(root, "node");
		writeFileSync(nodeBinary, "node", { mode: 0o755 });
		symlinkSync(nodeBinary, nodeAlias);
		expect(
			installSchedule({
				home: root,
				source,
				platform: "linux",
				uid: 1,
				nodeExecutable: nodeBinary,
				nodeCandidates: [nodeAlias],
				run: () => true,
			}),
		).toBe(true);
		expect(synchronizeSchedule({ home: root, syncEntrypoint: DIST })).toBe(0);
		const checkout = join(root, "code/pi-usage-data");
		expect(git(checkout, "config", "--get", "remote.origin.url")).toBe("https://github.com/nredd/fixture.git");
		expect(remoteFiles().some((file) => file.startsWith("machines/") && file.endsWith("manifest.json"))).toBe(true);

		// A manual run has no SSH rewrite; here it maps the HTTPS URL to the local remote so it stays offline.
		const manual: NodeJS.ProcessEnv = {
			...env,
			PI_USAGE_REMOTE: undefined,
			PI_USAGE_CHECKOUT: checkout,
			PI_USAGE_AGENT_DIR: join(root, ".pi/agent"),
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: `url.${remote}.insteadOf`,
			GIT_CONFIG_VALUE_0: "https://github.com/nredd/fixture.git",
		};
		expect(gitConfigEnv.GIT_CONFIG_KEY_1).toContain("insteadOf");
		expect((await syncDefault({ env: manual })).checkout).toBe(checkout);
	});
});
