import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, onTestFinished, test } from "vitest";
import * as evidence from "../skills/code-review/scripts/evidence.mjs";
import {
	completeRead,
	dispatch,
	extractText,
	type ManifestData,
	main,
	nativeTasks,
	nextPageEnd,
	type PrepareReceipt,
	prepare,
	reconcile,
	validateReport,
	verify,
} from "../skills/code-review/scripts/evidence.mjs";

const helper = fileURLToPath(new URL("../skills/code-review/scripts/evidence.mjs", import.meta.url));
const rootSession = "01a00000-0000-7000-8000-000000000001";
const digest = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

interface ExpandedPage {
	name: string;
	bytes: number;
	sha256: string;
}

interface ExpandedEntry {
	kind: string;
	origin: string;
	audience: string[];
	bytes: number;
	sha256: string;
	pages: ExpandedPage[];
}

interface ExpandedManifest extends ManifestData {
	entries: ExpandedEntry[];
	required: Record<"Standards" | "Spec" | "critic", string[]>;
	optionalPages: Record<"Standards" | "Spec" | "critic", string[]>;
}

/** Synthetic storage shape, not an Agent invocation or a model receipt. */
function transcriptFixture(root: string): { native: string; tasks: string; anchor: string } {
	const native = join(root, "pi-subagents");
	mkdirSync(native, { mode: 0o700 });
	const tasks = join(native, "fixture-cwd", rootSession, "tasks");
	mkdirSync(tasks, { recursive: true, mode: 0o755 });
	const anchor = join(tasks, "scout.output");
	writeFileSync(anchor, '{"type":"user"}\n', { mode: 0o644 });
	return { native, tasks, anchor };
}

function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
	const saved = new Map<string, string | undefined>();
	for (const key of Object.keys(overrides)) {
		saved.set(key, process.env[key]);
		const value = overrides[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return fn();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

interface RunResult {
	status: number;
	stdout: string;
	stderr: string;
}

function fixture(objectFormat?: "sha256") {
	const root = makeTestTempDir("review-evidence-", onTestFinished);
	const repo = join(root, "repo");
	const baseEnv: Record<string, string | undefined> = {
		PATH: process.env.PATH,
		HOME: root,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
		// Clear both session ids so a gate run inside a Pi session cannot leak its own identity in.
		PI_SESSION_ID: undefined,
		PI_REVIEW_ROOT_SESSION_ID: undefined,
	};
	const git = (...args: string[]): string =>
		execFileSync("git", ["-C", repo, ...args], { stdio: "pipe", env: baseEnv })
			.toString()
			.trim();
	const invoke = (vars: Record<string, string | undefined>, ...args: string[]): RunResult =>
		withEnv({ ...baseEnv, ...vars }, () => {
			let stdout = "";
			let stderr = "";
			const origLog = console.log;
			const origErr = console.error;
			const prevExit = process.exitCode;
			process.exitCode = 0;
			console.log = (...parts: unknown[]) => {
				stdout += `${parts.map(String).join(" ")}\n`;
			};
			console.error = (...parts: unknown[]) => {
				stderr += `${parts.map(String).join(" ")}\n`;
			};
			try {
				dispatch(true, args);
				const status = typeof process.exitCode === "number" ? process.exitCode : 0;
				return { status, stdout, stderr };
			} finally {
				console.log = origLog;
				console.error = origErr;
				process.exitCode = prevExit ?? 0;
			}
		});
	const run = (...args: string[]): RunResult => invoke({ PI_SESSION_ID: rootSession }, ...args);
	const initArgs = objectFormat ? ["init", `--object-format=${objectFormat}`, "-q", repo] : ["init", "-q", repo];
	execFileSync("git", initArgs, { env: baseEnv });
	git("config", "user.name", "Fixture");
	git("config", "user.email", "fixture@example.invalid");
	git("config", "commit.gpgsign", "false");
	const { native, tasks, anchor } = transcriptFixture(root);
	onTestFinished(() => {
		try {
			chmodSync(native, 0o700);
			chmodSync(tasks, 0o755);
			for (const entry of readdirSync(tasks)) {
				if (entry.startsWith("review-evidence-")) chmodSync(join(tasks, entry), 0o700);
			}
		} catch {
			// Best-effort permission reset before makeTestTempDir removes root.
		}
	});
	return { root, repo, git, invoke, run, baseEnv, native, tasks, anchor };
}

function readManifest(receipt: PrepareReceipt): ExpandedManifest {
	const raw = JSON.parse(readFileSync(receipt.manifest, "utf8")) as ManifestData;
	const entries: ExpandedEntry[] = [];
	const required: Record<"Standards" | "Spec" | "critic", string[]> = { Standards: [], Spec: [], critic: [] };
	const optionalPages: Record<"Standards" | "Spec" | "critic", string[]> = { Standards: [], Spec: [], critic: [] };
	let link: { name: string } | null = raw.index;
	while (link) {
		const lines: string[] = readFileSync(join(receipt.directory, link.name), "utf8").trimEnd().split("\n");
		const headerLine: string | undefined = lines.shift();
		assert.ok(headerLine !== undefined);
		link = (JSON.parse(headerLine) as { next: { name: string } | null }).next;
		for (const line of lines) {
			const record = JSON.parse(line) as Record<string, unknown>;
			if (record.type === "artifact") {
				const { type: _t, artifact: _a, ...rest } = record;
				entries.push({ ...(rest as Omit<ExpandedEntry, "pages">), pages: [] });
			} else if (record.type === "page") {
				const { type: _t, artifact, ...rest } = record;
				const entry = entries[artifact as number];
				assert.ok(entry);
				entry.pages.push(rest as unknown as ExpandedPage);
			} else if (record.type === "required") {
				required[record.axis as "Standards" | "Spec" | "critic"].push(record.name as string);
			} else if (record.type === "optional") {
				optionalPages[record.axis as "Standards" | "Spec" | "critic"].push(record.name as string);
			}
		}
	}
	return { ...raw, entries, required, optionalPages };
}

function readArtifact(receipt: PrepareReceipt, kind: string) {
	const manifest = readManifest(receipt);
	const entry = manifest.entries.find((item) => item.kind === kind);
	assert.ok(entry, `missing artifact ${kind}`);
	const contents = entry.pages
		.map(({ name }) => JSON.parse(readFileSync(join(receipt.directory, name), "utf8")) as string)
		.join("");
	return { manifest, entry, contents };
}

function commitFile(repo: string, git: (...args: string[]) => string, file: string, body: string, msg: string): string {
	writeFileSync(join(repo, file), body);
	git("add", ".");
	git("commit", "-qm", msg);
	return git("rev-parse", "HEAD");
}

test("CLI subprocess prepares, verifies, reconciles, and cleans up a bundle", () => {
	const { root, repo, git, anchor, tasks, baseEnv } = fixture();
	const base = commitFile(repo, git, "code", "base\n", "base");
	commitFile(repo, git, "code", "changed\n", "change");
	const cli = (...args: string[]) =>
		spawnSync(process.execPath, [helper, ...args], {
			encoding: "utf8",
			env: { ...baseEnv, PI_SESSION_ID: rootSession },
		});
	const prep = cli("prepare", "--pr", repo, base, anchor);
	assert.equal(prep.status, 0, prep.stderr);
	const receipt = JSON.parse(prep.stdout) as PrepareReceipt;
	assert.equal(cli("verify", receipt.directory, receipt.sha256).status, 0);
	const manifest = readManifest(receipt);
	const records = [
		...manifest.required.Standards.flatMap((page, i) => [
			{
				type: "message_end",
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", name: "read", id: `c${i}`, arguments: { path: join(receipt.directory, page) } },
					],
				},
			},
			{
				type: "message_end",
				message: {
					role: "toolResult",
					toolName: "read",
					toolCallId: `c${i}`,
					isError: false,
					content: [{ type: "text", text: readFileSync(join(receipt.directory, page), "utf8") }],
				},
			},
		]),
		{
			type: "message_end",
			message: {
				role: "assistant",
				stopReason: "stop",
				content: [
					{
						type: "text",
						text: [
							"Axis: Standards",
							`Mode: ${receipt.mode}`,
							`Original base: ${receipt.base}`,
							`Review base: ${receipt.reviewBase}`,
							`Reviewed HEAD: ${receipt.head}`,
							"Checked:",
							"- rule 1 -- code:1 -- ok",
							"Findings:",
							"None.",
						].join("\n"),
					},
				],
			},
		},
	];
	const tx = join(root, "cli.jsonl");
	writeFileSync(tx, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
	const rec = cli("reconcile", "--template", "bundle-v3", receipt.directory, receipt.sha256, "Standards", tx);
	assert.equal(rec.status, 0, rec.stderr);
	assert.equal(JSON.parse(rec.stdout).ok, true);
	assert.equal(cli("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
	assert.deepEqual(readdirSync(tasks), ["scout.output"]);
	// Usage error on CLI
	const bad = cli("unknown");
	assert.equal(bad.status, 1);
	assert.match(bad.stderr, /usage: evidence\.mjs/);
});

test("corrective range binds both bases and rejects invalid ancestry and reserved labels", () => {
	const { repo, git, run, anchor, tasks } = fixture();
	const base = commitFile(repo, git, "code", "base\n", "base");
	const prior = commitFile(repo, git, "code", "prior\n", "prior");
	const head = commitFile(repo, git, "code", "head\n", "head");
	const result = run("prepare", "--corrective", prior, repo, base, anchor);
	assert.equal(result.status, 0, result.stderr);
	const receipt = JSON.parse(result.stdout) as PrepareReceipt;
	assert.deepEqual([receipt.mode, receipt.base, receipt.reviewBase, receipt.head], ["corrective", base, prior, head]);
	const manifest = readManifest(receipt);
	assert.deepEqual(
		[manifest.mode, manifest.base, manifest.reviewBase, manifest.head],
		["corrective", base, prior, head],
	);
	const wholeResult = run("prepare", "--pr", repo, base, anchor);
	assert.equal(wholeResult.status, 0, wholeResult.stderr);
	const whole = JSON.parse(wholeResult.stdout) as PrepareReceipt;
	assert.deepEqual([whole.mode, whole.base, whole.reviewBase, whole.head], ["whole", base, base, head]);
	assert.match(readArtifact(whole, "diff").contents, /-base\n\+head/);
	assert.equal(run("cleanup", anchor, whole.directory, whole.cleanupReceipt).status, 0);
	assert.match(readArtifact(receipt, "diff").contents, /-prior\n\+head/);
	assert.doesNotMatch(readArtifact(receipt, "commits").contents, /\nprior\n/);
	assert.equal(run("verify", receipt.directory, receipt.sha256).status, 0);
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
	const invalidOriginal = run("prepare", "--corrective", base, repo, prior, anchor);
	assert.match(invalidOriginal.stderr, /original PR base is not an ancestor/);
	git("checkout", "-qb", "diverged", base);
	const diverged = commitFile(repo, git, "other", "diverged\n", "diverged");
	git("checkout", "-q", "--detach", head);
	const invalidPrior = run("prepare", "--corrective", diverged, repo, base, anchor);
	assert.match(invalidPrior.stderr, /review base is not an ancestor/);
	for (const label of ["diff", "Standards:commits", "optional:head-file"]) {
		assert.match(
			run("prepare", "--pr", repo, base, anchor, `${label}=${join(repo, "code")}`).stderr,
			/reserved source label/,
		);
	}
	assert.match(
		run("prepare", "--pr", repo, base, anchor, "bad-source").stderr,
		/source must be LABEL=\/absolute\/path/,
	);
	assert.match(
		run("prepare", "--pr", repo, base, anchor, `bad:label=${join(repo, "code")}`).stderr,
		/invalid source audience/,
	);
	assert.match(
		run("prepare", "--pr", repo, base, anchor, `Standards,Standards:dup=${join(repo, "code")}`).stderr,
		/invalid source audience/,
	);
	assert.match(
		run("prepare", "--pr", repo, base, anchor, `Standards:=${join(repo, "code")}`).stderr,
		/invalid source audience/,
	);
	assert.deepEqual(readdirSync(tasks), ["scout.output"]);
});

for (const mutation of [
	"relabel",
	"content-diff",
	"content-commits",
	"v4-content-context",
	"missing-diff",
	"missing-commits",
	"duplicate-diff",
	"duplicate-commits",
	"content-head-file",
	"duplicate-head-file",
	"origin-head-file",
	"extra-head-file",
]) {
	test(`evidence rejects ${mutation}`, () => {
		const { repo, git, run, anchor } = fixture();
		const base = commitFile(repo, git, "code", "base\n", "base");
		const prior = commitFile(repo, git, "code", "prior\n", "prior");
		const head = commitFile(repo, git, "code", "head\n", "head");
		const context = mutation === "v4-content-context";
		const prepared = run("prepare", "--snapshot", "code", "--corrective", prior, repo, base, anchor);
		assert.equal(prepared.status, 0, prepared.stderr);
		const receipt = JSON.parse(prepared.stdout) as PrepareReceipt;
		const expanded = readManifest(receipt);
		const manifest = JSON.parse(readFileSync(receipt.manifest, "utf8")) as ManifestData;
		let entries = expanded.entries;
		chmodSync(receipt.directory, 0o700);
		if (mutation === "origin-head-file") {
			const entry = entries.find((e) => e.kind === "head-file");
			assert.ok(entry);
			entry.origin = "stale-path";
		} else if (mutation === "extra-head-file") {
			const original = entries.find((e) => e.kind === "head-file");
			assert.ok(original);
			const copy = { ...structuredClone(original), origin: "extra-path", pages: [] as ExpandedPage[] };
			copy.pages = original.pages.map((page, i) => {
				const name = `page-999999-${String(i).padStart(6, "0")}.json`;
				writeFileSync(join(receipt.directory, name), readFileSync(join(receipt.directory, page.name)));
				return { ...page, name };
			});
			entries.push(copy);
		} else if (mutation === "relabel") {
			manifest.mode = "whole";
			manifest.reviewBase = base;
			manifest.mergeBase = base;
			const diffEntry = entries.find((e) => e.kind === "diff");
			const commitsEntry = entries.find((e) => e.kind === "commits");
			assert.ok(diffEntry && commitsEntry);
			diffEntry.origin = `${base}..${head}`;
			commitsEntry.origin = `${base}..${head}`;
		} else if (mutation.startsWith("content-") || mutation === "v4-content-context") {
			const entry = entries.find((item) => item.kind === (context ? "context" : mutation.slice(8)));
			assert.ok(entry);
			assert.equal(entry.pages.length, 1);
			const page = entry.pages[0];
			assert.ok(page);
			const path = join(receipt.directory, page.name);
			const content = JSON.parse(readFileSync(path, "utf8")) as string;
			const changed = `${content[0] === "X" ? "Y" : "X"}${content.slice(1)}`;
			const pageBytes = Buffer.from(`${JSON.stringify(changed)}\n`);
			chmodSync(path, 0o600);
			writeFileSync(path, pageBytes);
			page.bytes = pageBytes.length;
			page.sha256 = digest(pageBytes);
			entry.bytes = Buffer.byteLength(changed);
			entry.sha256 = digest(Buffer.from(changed));
		} else if (mutation.startsWith("missing-")) {
			entries = entries.filter((entry) => entry.kind !== mutation.slice(8));
		} else {
			const original = entries.find((entry) => entry.kind === mutation.slice(10));
			assert.ok(original);
			const copy = structuredClone(original);
			copy.pages = copy.pages.map((page, i) => {
				const name = `page-999999-${String(i).padStart(6, "0")}.json`;
				writeFileSync(join(receipt.directory, name), readFileSync(join(receipt.directory, page.name)));
				return { ...page, name };
			});
			entries.push(copy);
		}
		// A rehashing attacker keeps the declared page counts consistent with the mutated entries.
		manifest.required = Object.fromEntries(
			["Standards", "Spec", "critic"].map((axis) => [
				axis,
				entries.filter((entry) => entry.audience.includes(axis)).reduce((sum, entry) => sum + entry.pages.length, 0),
			]),
		);
		const records: unknown[] = entries.flatMap(({ pages, ...entry }, artifact) => [
			{ type: "artifact", artifact, ...entry },
			...pages.map((page) => ({ type: "page", artifact, ...page })),
		]);
		for (const axis of ["Standards", "Spec", "critic"]) {
			for (const entry of entries) {
				for (const page of entry.pages) {
					records.push({ type: entry.audience.includes(axis) ? "required" : "optional", axis, name: page.name });
				}
			}
		}
		const kept = new Set(entries.flatMap((entry) => entry.pages.map((page) => page.name)));
		for (const name of readdirSync(receipt.directory)) {
			if (name.startsWith("page-") && !kept.has(name)) rmSync(join(receipt.directory, name));
		}
		const index = Buffer.from(
			`${JSON.stringify({ next: null })}\n${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
		);
		const indexPath = join(receipt.directory, manifest.index.name);
		chmodSync(indexPath, 0o600);
		writeFileSync(indexPath, index);
		manifest.index = { name: manifest.index.name, bytes: index.length, sha256: digest(index) };
		const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
		chmodSync(receipt.manifest, 0o600);
		writeFileSync(receipt.manifest, bytes);
		const verified = run("verify", receipt.directory, digest(bytes));
		assert.notEqual(verified.status, 0, mutation);
		assert.match(
			verified.stderr,
			mutation.endsWith("head-file")
				? /invalid head-file (evidence|mode)/
				: /invalid (diff|commits|context) range evidence/,
			mutation,
		);
		assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
	});
}

test("v4 pins normal diff context despite Git configuration", () => {
	const { repo, git, run, anchor } = fixture();
	const lines = Array.from({ length: 150 }, (_, i) => `line ${i}\n`);
	const base = commitFile(repo, git, "text", lines.join(""), "base");
	lines[15] = "changed\n";
	lines[120] = "also changed\n";
	commitFile(repo, git, "text", lines.join(""), "change");
	git("config", "diff.context", "100");
	git("config", "diff.interHunkContext", "200");
	const prepared = run("prepare", "--version", "4", repo, base, anchor);
	assert.equal(prepared.status, 0, prepared.stderr);
	const receipt = JSON.parse(prepared.stdout) as PrepareReceipt;
	const diff = readArtifact(receipt, "diff").contents;
	assert.match(diff, /@@ -13,7 \+13,7 @@/);
	assert.equal((diff.match(/^@@ /gm) ?? []).length, 2);
	git("config", "diff.context", "0");
	git("config", "diff.interHunkContext", "0");
	assert.equal(run("verify", "--version", "4", receipt.directory, receipt.sha256).status, 0);
});

test("v4 refuses changed blobs containing binary data outside the diff", () => {
	const { repo, git, run, anchor } = fixture();
	const content = `${"a".repeat(9000)}\n${"b".repeat(100)}\0\n${"middle\n".repeat(100)}old\n`;
	const base = commitFile(repo, git, "data", content, "base");
	commitFile(repo, git, "data", content.replace("old", "new"), "change");
	const result = run("prepare", "--version", "4", repo, base, anchor);
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /binary change requires explicit evidence/);
});

test("v4 verification inventory refuses ordinary binary blobs", () => {
	const { repo, git, baseEnv } = fixture();
	const base = commitFile(repo, git, "data", "ordinary text\n", "base");
	writeFileSync(join(repo, "data"), Buffer.from([0, 1, 2, 3]));
	git("add", "data");
	git("commit", "-qm", "binary");
	const head = git("rev-parse", "HEAD");
	const { inventoryArtifact } = evidence as unknown as {
		inventoryArtifact: (repo: string, base: string, head: string) => unknown;
	};
	withEnv(baseEnv, () => {
		assert.throws(() => inventoryArtifact(repo, base, head), /binary change requires explicit evidence/);
	});
});

test("v4 scales with small changes and binds context, snapshots, and versions", () => {
	const { repo, git, run, anchor } = fixture();
	const lines = Array.from({ length: 100000 }, (_, i) => `${i}: ${"a".repeat(48)}\n`);
	const base = commitFile(repo, git, "large", lines.join(""), "base");
	lines[50000] = "changed\n";
	writeFileSync(join(repo, "new"), "new content\n");
	commitFile(repo, git, "large", lines.join(""), "change");
	const prepared = run(
		"prepare",
		"--version",
		"4",
		"--context-lines",
		"20",
		"--snapshot",
		"optional:large",
		"--pr",
		repo,
		base,
		anchor,
	);
	assert.equal(prepared.status, 0, prepared.stderr);
	const receipt = JSON.parse(prepared.stdout) as PrepareReceipt;
	const manifest = readManifest(receipt);
	for (const axis of ["Standards", "Spec", "critic"] as const) assert.ok(manifest.required[axis].length <= 5);
	assert.deepEqual(
		manifest.entries.filter((entry) => entry.kind === "head-file").map((entry) => entry.origin),
		["large"],
	);
	assert.ok(readArtifact(receipt, "diff").contents.includes("+new content"));
	const expected = execFileSync(
		"git",
		[
			"-C",
			repo,
			"--literal-pathspecs",
			"diff",
			"--no-ext-diff",
			"--no-textconv",
			"--no-relative",
			"--ignore-submodules=none",
			"--no-color",
			"--full-index",
			"--binary",
			"--find-renames",
			"-U20",
			base,
			receipt.head,
			"--",
		],
		{ encoding: "utf8" },
	);
	assert.equal(readArtifact(receipt, "context").contents, expected);
	assert.match(
		run("verify", "--version", "3", receipt.directory, receipt.sha256).stderr,
		/unsupported evidence version/,
	);
	assert.equal(run("verify", receipt.directory, receipt.sha256).status, 0);
	assert.equal(run("verify", "--version", "4", receipt.directory, receipt.sha256).status, 0);
	const raw = JSON.parse(readFileSync(receipt.manifest, "utf8")) as Record<string, unknown>;
	const invalidCounts = { ...raw, required: { Standards: 0, Spec: 0, critic: 0 } };
	const invalidBytes = Buffer.from(`${JSON.stringify(invalidCounts, null, 2)}\n`);
	chmodSync(receipt.directory, 0o700);
	chmodSync(receipt.manifest, 0o600);
	writeFileSync(receipt.manifest, invalidBytes);
	assert.match(
		run("verify", "--version", "4", receipt.directory, digest(invalidBytes)).stderr,
		/invalid required page counts/,
	);
	raw.contextLines = 21;
	const bytes = Buffer.from(`${JSON.stringify(raw, null, 2)}\n`);
	chmodSync(receipt.directory, 0o700);
	chmodSync(receipt.manifest, 0o600);
	writeFileSync(receipt.manifest, bytes);
	assert.match(
		run("verify", "--version", "4", receipt.directory, digest(bytes)).stderr,
		/invalid context range evidence/,
	);
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
});

test.each([
	{ origin: "link", mode: "100755" },
	{ origin: "regular", mode: "100755" },
	{ origin: "executable", mode: "100644" },
	{ origin: "dir/", mode: "100755" },
	{ origin: "executable", mode: "100755", blob: "0".repeat(40) },
])("v4 binds snapshot mode and type for $origin", (replacement) => {
	const { repo, git, run, anchor } = fixture();
	commitFile(repo, git, "code", "base\n", "base");
	writeFileSync(join(repo, "code"), "target");
	writeFileSync(join(repo, "executable"), "target");
	writeFileSync(join(repo, "regular"), "target");
	mkdirSync(join(repo, "dir"));
	writeFileSync(join(repo, "dir", "child"), "target");
	chmodSync(join(repo, "dir", "child"), 0o755);
	chmodSync(join(repo, "executable"), 0o755);
	symlinkSync("target", join(repo, "link"));
	git("add", "code", "executable", "regular", "link", "dir");
	git("commit", "-qm", "change");
	// Review only code: other paths are unchanged from the review base.
	const cleanBase = git("rev-parse", "HEAD");
	commitFile(repo, git, "code", "changed\n", "change again");
	const prepared = run("prepare", "--version", "4", "--snapshot", "executable", repo, cleanBase, anchor);
	assert.equal(prepared.status, 0, prepared.stderr);
	const receipt = JSON.parse(prepared.stdout) as PrepareReceipt;
	const entry = readManifest(receipt).entries.find((item) => item.kind === "head-file");
	assert.ok(entry);
	const indexPath = join(receipt.directory, "index-000000.jsonl");
	const originalIndex = readFileSync(indexPath, "utf8");
	const originalManifest = JSON.parse(readFileSync(receipt.manifest, "utf8")) as ManifestData;
	assert.equal(run("verify", "--version", "4", receipt.directory, receipt.sha256).status, 0);
	chmodSync(receipt.directory, 0o700);
	chmodSync(indexPath, 0o600);
	chmodSync(receipt.manifest, 0o600);
	{
		const lines = originalIndex.trimEnd().split("\n");
		const idx = lines.findIndex((line) => line.includes('"kind":"head-file"'));
		assert.ok(idx > 0);
		lines[idx] = JSON.stringify({ ...JSON.parse(lines[idx] ?? ""), ...replacement });
		const index = Buffer.from(`${lines.join("\n")}\n`);
		writeFileSync(indexPath, index);
		const manifest = {
			...originalManifest,
			index: { name: originalManifest.index.name, bytes: index.length, sha256: digest(index) },
		};
		const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
		writeFileSync(receipt.manifest, bytes);
		assert.match(
			run("verify", "--version", "4", receipt.directory, digest(bytes)).stderr,
			/invalid head-file (mode|evidence)/,
		);
	}
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
});

test("rehashed built-in audience changes and retired manifest versions are rejected", () => {
	const { repo, git, run, anchor } = fixture();
	const base = commitFile(repo, git, "code", "before\n", "base");
	commitFile(repo, git, "code", "after\n", "change");
	const v4 = JSON.parse(run("prepare", repo, base, anchor).stdout) as PrepareReceipt;
	const manifest = JSON.parse(readFileSync(v4.manifest, "utf8")) as ManifestData;
	const retired = Buffer.from(`${JSON.stringify({ ...manifest, version: 3 }, null, 2)}\n`);
	chmodSync(v4.directory, 0o700);
	chmodSync(v4.manifest, 0o600);
	writeFileSync(v4.manifest, retired);
	assert.match(run("verify", v4.directory, digest(retired)).stderr, /invalid manifest/);
	const indexPath = join(v4.directory, manifest.index.name);
	const lines = readFileSync(indexPath, "utf8").trimEnd().split("\n");
	const diff = JSON.parse(lines[1] ?? "") as Record<string, unknown>;
	assert.equal(diff.kind, "diff");
	diff.audience = ["Standards", "Spec", "critic"];
	lines[1] = JSON.stringify(diff);
	const index = Buffer.from(`${lines.join("\n")}\n`);
	chmodSync(v4.directory, 0o700);
	chmodSync(indexPath, 0o600);
	writeFileSync(indexPath, index);
	manifest.index = { name: manifest.index.name, bytes: index.length, sha256: digest(index) };
	const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
	chmodSync(v4.manifest, 0o600);
	writeFileSync(v4.manifest, bytes);
	assert.match(run("verify", "--version", "4", v4.directory, digest(bytes)).stderr, /shared artifact missing audience/);
	assert.equal(run("cleanup", anchor, v4.directory, v4.cleanupReceipt).status, 0);
});

test("v4 validates object kinds, snapshot requests, and file shape changes", () => {
	const { repo, git, run, anchor, tasks } = fixture();
	writeFileSync(join(repo, "old"), "rename\n");
	writeFileSync(join(repo, "replace"), "old file\n");
	writeFileSync(join(repo, "delete"), "delete\n");
	git("add", ".");
	git("commit", "-qm", "base");
	const base = git("rev-parse", "HEAD");
	git("mv", "old", "renamed");
	rmSync(join(repo, "replace"));
	mkdirSync(join(repo, "replace"));
	writeFileSync(join(repo, "replace", "child"), "child\n");
	rmSync(join(repo, "delete"));
	chmodSync(join(repo, "renamed"), 0o755);
	git("add", "-A");
	git("commit", "-qm", "change");
	const result = run("prepare", "--version", "4", "--snapshot", "Spec:renamed", "--pr", repo, base, anchor);
	assert.equal(result.status, 0, result.stderr);
	const receipt = JSON.parse(result.stdout) as PrepareReceipt;
	const inventory = readArtifact(receipt, "inventory").contents;
	for (const path of ["old", "renamed", "replace", "replace/child", "delete"])
		assert.ok(inventory.includes(`"${path}"`));
	assert.equal(run("verify", "--version", "4", receipt.directory, receipt.sha256).status, 0);
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
	for (const request of ["Bad:renamed", "../escape", "delete"])
		assert.notEqual(run("prepare", "--version", "4", "--snapshot", request, "--pr", repo, base, anchor).status, 0);
	const prior = git("rev-parse", "HEAD");
	symlinkSync("renamed", join(repo, "link"));
	git("add", "link");
	git("commit", "-qm", "symlink");
	assert.match(run("prepare", "--version", "4", repo, prior, anchor).stderr, /unsupported changed object/);
	git("checkout", "-q", "--detach", prior);
	git("update-index", "--add", "--cacheinfo", `160000,${base},module`);
	git("commit", "-qm", "gitlink");
	assert.match(run("prepare", "--version", "4", repo, prior, anchor).stderr, /submodule/);
	assert.deepEqual(readdirSync(tasks), ["scout.output"]);
});

test("v4 merges overlapping context hunks and rejects tampered snapshots and binary changes", () => {
	const { repo, git, run, anchor } = fixture();
	const lines = Array.from({ length: 120 }, (_, index) => `line ${index}\n`);
	const base = commitFile(repo, git, "code", lines.join(""), "base");
	lines[40] = "first\n";
	lines[60] = "second\n";
	commitFile(repo, git, "code", lines.join(""), "change");
	const result = run("prepare", "--version", "4", "--snapshot", "code", repo, base, anchor);
	assert.equal(result.status, 0, result.stderr);
	const receipt = JSON.parse(result.stdout) as PrepareReceipt;
	assert.equal((readArtifact(receipt, "context").contents.match(/^@@ /gm) ?? []).length, 1);
	const page = readArtifact(receipt, "head-file").entry.pages[0];
	assert.ok(page);
	chmodSync(receipt.directory, 0o700);
	chmodSync(join(receipt.directory, page.name), 0o600);
	writeFileSync(join(receipt.directory, page.name), '"tampered"\n');
	assert.match(run("verify", "--version", "4", receipt.directory, receipt.sha256).stderr, /page mismatch/);
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
	const prior = git("rev-parse", "HEAD");
	writeFileSync(join(repo, "binary"), Buffer.from([0, 1, 2]));
	git("add", "binary");
	git("commit", "-qm", "binary");
	assert.match(run("prepare", "--version", "4", repo, prior, anchor).stderr, /binary/);
});

test("v4 preserves ancestry, HEAD, and manifest hash guards", () => {
	const { repo, git, run, anchor } = fixture();
	const base = commitFile(repo, git, "code", "base\n", "base");
	const head = commitFile(repo, git, "code", "head\n", "head");
	git("checkout", "-qb", "diverged", base);
	const diverged = commitFile(repo, git, "other", "other\n", "other");
	git("checkout", "-q", "--detach", head);
	assert.match(run("prepare", "--version", "4", "--pr", repo, diverged, anchor).stderr, /not an ancestor/);
	const receipt = JSON.parse(run("prepare", "--version", "4", "--pr", repo, base, anchor).stdout) as PrepareReceipt;
	assert.match(run("verify", "--version", "4", receipt.directory, "0".repeat(64)).stderr, /manifest hash mismatch/);
	commitFile(repo, git, "other", "moved\n", "moved");
	assert.match(run("verify", "--version", "4", receipt.directory, receipt.sha256).stderr, /HEAD moved/);
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
});

test("v4 rejects prototype source labels and safely verifies rehashed prototype names", () => {
	const { root, repo, git, run, anchor, tasks } = fixture();
	const base = commitFile(repo, git, "code", "before\n", "base");
	commitFile(repo, git, "code", "after\n", "change");
	const source = join(root, "rules");
	writeFileSync(source, "rules\n");
	for (const name of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"]) {
		assert.match(
			run("prepare", "--version", "4", repo, base, anchor, `${name}=${source}`).stderr,
			/reserved source label/,
		);
	}
	assert.deepEqual(readdirSync(tasks), ["scout.output"]);
	const receipt = JSON.parse(
		run("prepare", "--version", "4", repo, base, anchor, `Standards:rules=${source}`).stdout,
	) as PrepareReceipt;
	const manifest = JSON.parse(readFileSync(receipt.manifest, "utf8")) as ManifestData;
	const indexPath = join(receipt.directory, manifest.index.name);
	const lines = readFileSync(indexPath, "utf8").trimEnd().split("\n");
	const idx = lines.findIndex((line) => line.includes('"kind":"rules"'));
	assert.ok(idx > 0);
	lines[idx] = lines[idx]?.replace('"kind":"rules"', '"kind":"constructor"') ?? "";
	const index = Buffer.from(`${lines.join("\n")}\n`);
	chmodSync(receipt.directory, 0o700);
	chmodSync(indexPath, 0o600);
	writeFileSync(indexPath, index);
	manifest.index = { ...manifest.index, bytes: index.length, sha256: digest(index) };
	const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
	chmodSync(receipt.manifest, 0o600);
	writeFileSync(receipt.manifest, bytes);
	assert.equal(run("verify", "--version", "4", receipt.directory, digest(bytes)).status, 0);
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
});

test("programmatic v4 defaults and encoded page counts match written pages", () => {
	const { root, repo, git, run, anchor } = fixture();
	const base = commitFile(repo, git, "code", "base\n", "base");
	commitFile(repo, git, "code", "changed\n", "change");
	const empty = join(root, "empty");
	const encoded = join(root, "encoded");
	writeFileSync(empty, "");
	writeFileSync(encoded, '\\"\\\\😀'.repeat(5000));
	const receipt = withEnv({ PI_SESSION_ID: rootSession }, () =>
		prepare(repo, base, anchor, [`empty=${empty}`, `encoded=${encoded}`], false, null),
	);
	const manifest = readManifest(receipt);
	const counts = (JSON.parse(readFileSync(receipt.manifest, "utf8")) as { required: Record<string, number> }).required;
	for (const axis of ["Standards", "Spec", "critic"] as const)
		assert.equal(counts[axis], manifest.required[axis].length);
	assert.equal(manifest.entries.find((entry) => entry.kind === "empty")?.pages.length, 1);
	assert.equal(run("verify", "--version", "4", receipt.directory, receipt.sha256).status, 0);
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
});

test("v4 rejects duplicate snapshots and directory paths before bundle creation", () => {
	const { repo, git, run, anchor, tasks } = fixture();
	mkdirSync(join(repo, "dir"));
	writeFileSync(join(repo, "dir", "child"), "child\n");
	const base = commitFile(repo, git, "code", "base\n", "base");
	commitFile(repo, git, "code", "changed\n", "change");
	const duplicate = run(
		"prepare",
		"--version",
		"4",
		"--snapshot",
		"Spec:code",
		"--snapshot",
		"critic:code",
		repo,
		base,
		anchor,
	);
	assert.match(duplicate.stderr, /duplicate snapshot/);
	for (const path of ["dir", "dir/"])
		assert.match(
			run("prepare", "--version", "4", "--snapshot", path, repo, base, anchor).stderr,
			/unsupported snapshot/,
		);
	assert.deepEqual(readdirSync(tasks), ["scout.output"]);
});

test("v4 cap diagnostics group changed paths and show group and path page counts", () => {
	const { repo, git, run, anchor, tasks } = fixture();
	for (const dir of ["packages/alpha", "packages/beta", "scripts"]) mkdirSync(join(repo, dir), { recursive: true });
	for (const path of ["packages/alpha/a", "packages/alpha/b", "packages/beta/c", "scripts/d"])
		writeFileSync(join(repo, path), "base\n");
	git("add", ".");
	git("commit", "-qm", "base");
	const base = git("rev-parse", "HEAD");
	for (const path of ["packages/alpha/a", "packages/alpha/b", "packages/beta/c", "scripts/d"])
		writeFileSync(join(repo, path), "changed\n");
	git("add", ".");
	git("commit", "-qm", "change");
	const result = run("prepare", "--version", "4", "--max-pages", "1", repo, base, anchor);
	assert.match(result.stderr, /packages\/alpha: 2 pages/);
	assert.match(result.stderr, /packages\/beta: 1 pages/);
	assert.match(result.stderr, /scripts: 1 pages/);
	assert.match(result.stderr, /packages\/alpha\/a.*1 pages/);
	assert.match(result.stderr, /Suggested splits by path group: packages\/alpha, packages\/beta, scripts/);
	assert.deepEqual(readdirSync(tasks), ["scout.output"]);
});

test("v4 refuses over-cap artifacts before creating a bundle", () => {
	const { root, repo, git, run, anchor, tasks } = fixture();
	const base = commitFile(repo, git, "code", "before\n", "base");
	commitFile(repo, git, "code", "after\n", "change");
	const source = join(root, "large.txt");
	writeFileSync(source, "x".repeat(30000));
	for (const args of [
		["--version", "2"],
		["--version", "4", "--snapshot"],
		["--version", "4", "--max-pages", "97"],
		["--version", "4", "--context-lines", "-1"],
		["--max-pages", "2"],
	])
		assert.notEqual(run("prepare", ...args, repo, base, anchor).status, 0);
	const result = run("prepare", "--version", "4", "--max-pages", "3", "--pr", repo, base, anchor, `rules=${source}`);
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /rules.*3 pages/s);
	assert.match(result.stderr, /split.*code/i);
	assert.deepEqual(readdirSync(tasks), ["scout.output"]);
});

test("invalid options are rejected and mode-only changes remain inventoried", () => {
	const { root, repo, git, run, anchor } = fixture();
	const base = commitFile(repo, git, "code", "before\n", "base");
	chmodSync(join(repo, "code"), 0o755);
	git("add", "code");
	git("commit", "-qm", "mode");
	assert.match(run("prepare", "--version", "4", "--snapshot").stderr, /missing value/);
	const empty = join(root, "empty");
	writeFileSync(empty, "");
	const prepared = run("prepare", "--version", "4", repo, base, anchor, `empty=${empty}`);
	assert.equal(prepared.status, 0, prepared.stderr);
	const receipt = JSON.parse(prepared.stdout) as PrepareReceipt;
	assert.match(readArtifact(receipt, "inventory").contents, /"hunks": 0/);
	assert.equal(run("verify", "--version", "4", receipt.directory, receipt.sha256).status, 0);
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
});

test("default CLI and programmatic preparation use v4", () => {
	const { repo, git, invoke, anchor } = fixture();
	const base = commitFile(repo, git, "code", "before\n", "base");
	commitFile(repo, git, "code", "after\n", "change");
	const result = invoke({ PI_SESSION_ID: rootSession }, "prepare", repo, base, anchor);
	assert.equal(result.status, 0, result.stderr);
	const receipt = JSON.parse(result.stdout) as PrepareReceipt;
	assert.equal(readManifest(receipt).version, 4);
	assert.equal(invoke({ PI_SESSION_ID: rootSession }, "verify", receipt.directory, receipt.sha256).status, 0);
	assert.equal(
		invoke({ PI_SESSION_ID: rootSession }, "cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status,
		0,
	);
	const direct = withEnv({ PI_SESSION_ID: rootSession }, () => prepare(repo, base, anchor, [], false, null));
	assert.equal(readManifest(direct).version, 4);
	assert.equal(invoke({ PI_SESSION_ID: rootSession }, "verify", direct.directory, direct.sha256).status, 0);
	assert.equal(
		invoke({ PI_SESSION_ID: rootSession }, "cleanup", anchor, direct.directory, direct.cleanupReceipt).status,
		0,
	);
});

test("v4 records change-scaled evidence without implicit snapshots", () => {
	const { repo, git, run, anchor } = fixture();
	const base = commitFile(repo, git, "code", "before\n", "base");
	commitFile(repo, git, "code", "after\n", "change");
	const result = run("prepare", "--version", "4", "--pr", repo, base, anchor);
	assert.equal(result.status, 0, result.stderr);
	const receipt = JSON.parse(result.stdout) as PrepareReceipt;
	const { entries } = readManifest(receipt);
	assert.deepEqual(
		entries.map((entry) => entry.kind),
		["diff", "commits", "context", "inventory"],
	);
	assert.equal(run("verify", "--version", "4", receipt.directory, receipt.sha256).status, 0);
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
});

test("legacy v2 evidence without review-round metadata is rejected", () => {
	const { repo, git, run, anchor } = fixture();
	const base = commitFile(repo, git, "code", "base\n", "base");
	commitFile(repo, git, "code", "changed\n", "change");
	const result = run("prepare", "--pr", repo, base, anchor);
	assert.equal(result.status, 0, result.stderr);
	const receipt = JSON.parse(result.stdout) as PrepareReceipt;
	const manifest = JSON.parse(readFileSync(receipt.manifest, "utf8")) as Record<string, unknown>;
	manifest.version = 2;
	delete manifest.mode;
	delete manifest.reviewBase;
	const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
	chmodSync(receipt.directory, 0o700);
	chmodSync(receipt.manifest, 0o600);
	writeFileSync(receipt.manifest, bytes);
	const verified = run("verify", receipt.directory, digest(bytes));
	assert.notEqual(verified.status, 0);
	assert.match(verified.stderr, /invalid manifest/);
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
});

test("v3 metadata is validated against producer invariants even with a correct digest", () => {
	const { repo, git, run, anchor } = fixture();
	const base = commitFile(repo, git, "code", "base\n", "base");
	const prior = commitFile(repo, git, "code", "prior\n", "prior");
	const head = commitFile(repo, git, "code", "head\n", "head");
	git("checkout", "-qb", "diverged", base);
	const diverged = commitFile(repo, git, "other", "diverged\n", "diverged");
	git("checkout", "-q", "--detach", head);

	for (const args of [
		["--pr", repo, base, anchor],
		["--corrective", prior, repo, base, anchor],
		[repo, diverged, anchor],
	]) {
		const prepared = run("prepare", ...args);
		assert.equal(prepared.status, 0, prepared.stderr);
		const receipt = JSON.parse(prepared.stdout) as PrepareReceipt;
		const original = JSON.parse(readFileSync(receipt.manifest, "utf8")) as Record<string, unknown>;
		assert.equal(run("verify", receipt.directory, receipt.sha256).status, 0);
		if (original.base === diverged) assert.equal(original.mergeBase, base);
		const mutations: ((m: Record<string, unknown>) => void)[] = [
			...["mode", "base", "reviewBase", "mergeBase", "head"].map((key) => (m: Record<string, unknown>) => {
				delete m[key];
			}),
			...["base", "reviewBase", "mergeBase", "head"].flatMap((key) => [
				(m: Record<string, unknown>) => {
					m[key] = null;
				},
				(m: Record<string, unknown>) => {
					m[key] = "a".repeat(39);
				},
				(m: Record<string, unknown>) => {
					m[key] = "A".repeat(40);
				},
				(m: Record<string, unknown>) => {
					m[key] = "0".repeat(40);
				},
			]),
			(m) => {
				m.mode = "other";
			},
			(m) => {
				m.mode = null;
			},
			(m) => {
				m.mergeBase = head;
			},
			(m) => {
				m.head = base;
			},
			(m) => {
				m.reviewBase = head;
			},
			(m) => {
				m.base = head;
			},
			(m) => {
				m.optional = ["unexpected"];
			},
		];
		if (original.mode === "whole") {
			mutations.push((m) => {
				m.mode = "corrective";
				m.base = head;
			});
		} else {
			mutations.push((m) => {
				m.mode = "whole";
			});
		}
		chmodSync(receipt.directory, 0o700);
		chmodSync(receipt.manifest, 0o600);
		for (const mutate of mutations) {
			const manifest = structuredClone(original);
			mutate(manifest);
			const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
			writeFileSync(receipt.manifest, bytes);
			const verified = run("verify", receipt.directory, digest(bytes));
			assert.notEqual(verified.status, 0, `accepted ${JSON.stringify(manifest)}`);
		}
		writeFileSync(receipt.manifest, `${JSON.stringify(original, null, 2)}\n`);
		assert.equal(run("verify", receipt.directory, receipt.sha256).status, 0);
		assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
	}
});

test("bounded linked evidence reconstructs and rejects missing or tampered pages", () => {
	const { repo, git, run, anchor } = fixture();
	const base = commitFile(repo, git, "code", "base\n", "base");
	const content = `${"x".repeat(1000000)}\nlast\n`;
	commitFile(repo, git, "code", content, "change");
	const prepared = run("prepare", "--max-pages", "96", "--pr", repo, base, anchor);
	assert.equal(prepared.status, 0, prepared.stderr);
	const receipt = JSON.parse(prepared.stdout) as PrepareReceipt;
	const { entry, contents } = readArtifact(receipt, "diff");
	assert.ok(contents.includes("+".concat("x".repeat(1000))) && contents.endsWith("+last\n"));
	// Dynamic byte-budget packing avoids tiny 1,999-char chunks (~85 pages vs ~500 fixed chunks).
	assert.ok(entry.pages.length < 96);
	const manifest = readManifest(receipt);
	for (const axis of ["Standards", "Spec", "critic"] as const) {
		const expected = manifest.entries
			.filter((item) => item.audience.includes(axis))
			.flatMap((item) => item.pages.map((page) => page.name));
		assert.deepEqual(manifest.required[axis], expected);
	}
	assert.ok(entry.pages.length > 3);
	assert.ok(readFileSync(receipt.manifest).length < 30000);
	assert.ok(readdirSync(receipt.directory).filter((name) => name.startsWith("index-")).length > 1);
	for (const name of readdirSync(receipt.directory)) {
		if (name.startsWith("index-") || name.startsWith("page-")) {
			assert.ok(readFileSync(join(receipt.directory, name)).length < 30000);
		}
	}
	assert.equal(run("verify", receipt.directory, receipt.sha256).status, 0);
	chmodSync(receipt.directory, 0o700);
	const midPage = entry.pages[Math.floor(entry.pages.length / 2)];
	const lastPage = entry.pages.at(-1);
	assert.ok(midPage && lastPage);
	for (const page of [midPage, lastPage]) {
		const path = join(receipt.directory, page.name);
		const original = readFileSync(path);
		rmSync(path);
		assert.notEqual(run("verify", receipt.directory, receipt.sha256).status, 0);
		writeFileSync(path, original);
	}
	const shards: { path: string; bytes: Buffer; lines: string[] }[] = [];
	for (
		let link: { name: string } | null = (JSON.parse(readFileSync(receipt.manifest, "utf8")) as ManifestData).index;
		link;
	) {
		const path = join(receipt.directory, link.name);
		const bytes = readFileSync(path);
		const lines = bytes.toString().trimEnd().split("\n");
		shards.push({ path, bytes, lines });
		link = (JSON.parse(lines[0] ?? "") as { next: { name: string } | null }).next;
	}
	assert.ok(shards.length >= 3);
	const middle = shards[1];
	assert.ok(middle);
	const header = JSON.parse(middle.lines[0] ?? "") as { next: { name: string; bytes: number; sha256: string } };
	assert.ok(header.next);
	const { name, bytes, sha256: d } = header.next;
	middle.lines[0] = JSON.stringify({ next: { sha256: d, bytes, name } });
	assert.deepEqual(JSON.parse(middle.lines[0]), header);
	const modified = Buffer.from(`${middle.lines.join("\n")}\n`);
	assert.equal(modified.length, middle.bytes.length);
	assert.notDeepEqual(modified, middle.bytes);
	chmodSync(middle.path, 0o600);
	writeFileSync(middle.path, modified);
	assert.equal(
		run("verify", receipt.directory, receipt.sha256).stderr,
		"evidence: index mismatch: index-000001.jsonl\n",
	);
	writeFileSync(middle.path, middle.bytes);
	const last = shards.at(-1);
	assert.ok(last);
	chmodSync(last.path, 0o600);
	writeFileSync(last.path, last.bytes.subarray(0, last.bytes.length - 1));
	assert.match(run("verify", receipt.directory, receipt.sha256).stderr, /index mismatch/);
	writeFileSync(last.path, last.bytes);
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
});

test("axis lists partition shared and explicitly addressed sources, and reject rehashed omissions", () => {
	const { root, repo, git, run, anchor } = fixture();
	const source = join(root, "source");
	writeFileSync(source, "context\n");
	const base = commitFile(repo, git, "code", "base\n", "base");
	commitFile(repo, git, "code", "changed\n", "change");
	const result = run(
		"prepare",
		repo,
		base,
		anchor,
		`Standards:rules=${source}`,
		`Spec,critic:spec=${source}`,
		`optional:extra=${source}`,
		`legacy=${source}`,
	);
	assert.equal(result.status, 0, result.stderr);
	const receipt = JSON.parse(result.stdout) as PrepareReceipt;
	const manifest = readManifest(receipt);
	for (const axis of ["Standards", "Spec", "critic"] as const) {
		const pages = (selected: boolean) =>
			manifest.entries
				.filter((entry) => entry.audience.includes(axis) === selected)
				.flatMap((entry) => entry.pages.map((page) => page.name));
		assert.deepEqual(manifest.required[axis], pages(true));
		assert.deepEqual(manifest.optionalPages[axis], pages(false));
	}
	for (const [kind, included] of [
		["rules", ["Standards"]],
		["spec", ["Spec", "critic"]],
		["extra", []],
		["legacy", ["Standards", "Spec", "critic"]],
	] as const) {
		const entry = manifest.entries.find((item) => item.kind === kind);
		assert.ok(entry);
		for (const axis of ["Standards", "Spec", "critic"] as const) {
			for (const page of entry.pages) {
				assert.equal(
					manifest.required[axis].includes(page.name),
					(included as readonly string[]).includes(axis),
					`${kind}: ${axis}`,
				);
			}
		}
	}
	assert.notDeepEqual(manifest.required.Standards, manifest.required.Spec);
	assert.equal(run("verify", receipt.directory, receipt.sha256).status, 0);
	const shards: { path: string; name: string; lines: string[] }[] = [];
	for (
		let link: { name: string } | null = (JSON.parse(readFileSync(receipt.manifest, "utf8")) as ManifestData).index;
		link;
	) {
		const path = join(receipt.directory, link.name);
		const lines = readFileSync(path, "utf8").trimEnd().split("\n");
		shards.push({ path, name: link.name, lines });
		link = (JSON.parse(lines[0] ?? "") as { next: { name: string } | null }).next;
	}
	const target = shards.find((shard) => shard.lines.some((line) => line.includes('"type":"required","axis":"Spec"')));
	assert.ok(target);
	target.lines.splice(
		target.lines.findIndex((line) => line.includes('"type":"required","axis":"Spec"')),
		1,
	);
	chmodSync(receipt.directory, 0o700);
	let next: { name: string; bytes: number; sha256: string } | null = null;
	for (const shard of shards.reverse()) {
		shard.lines[0] = JSON.stringify({ next });
		const bytes = Buffer.from(`${shard.lines.join("\n")}\n`);
		chmodSync(shard.path, 0o600);
		writeFileSync(shard.path, bytes);
		next = { name: shard.name, bytes: bytes.length, sha256: digest(bytes) };
	}
	const rawManifest = JSON.parse(readFileSync(receipt.manifest, "utf8")) as Record<string, unknown>;
	rawManifest.index = next;
	const bytes = Buffer.from(`${JSON.stringify(rawManifest, null, 2)}\n`);
	chmodSync(receipt.manifest, 0o600);
	writeFileSync(receipt.manifest, bytes);
	assert.match(run("verify", receipt.directory, digest(bytes)).stderr, /incomplete required pages: Spec/);
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
});

test("producer keeps worst-case escaped pages readable and nextPageEnd handles all UTF-16 classes", () => {
	const { repo, git, run, anchor } = fixture();
	const base = commitFile(repo, git, "code", "base\n", "base");
	// Empty file artifact + worst-case control chars + 2-byte/3-byte/surrogate UTF-8
	const content = `${"\u0001".repeat(4000)}é中😀"\\\b\f\n\r\t`;
	writeFileSync(join(repo, "empty"), "");
	commitFile(repo, git, "code", content, "change");
	const result = run("prepare", "--snapshot", "code", repo, base, anchor);
	assert.equal(result.status, 0, result.stderr);
	const receipt = JSON.parse(result.stdout) as PrepareReceipt;
	assert.equal(readArtifact(receipt, "head-file").contents, content);
	assert.equal(run("verify", receipt.directory, receipt.sha256).status, 0);
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
	// Direct nextPageEnd coverage for unpaired high surrogate (followed by non-low) and trailing unpaired surrogate
	assert.equal(nextPageEnd("\ud800x\ud800", 0), 3);
	assert.equal(nextPageEnd("\udc00", 0), 1);
});

test("verifier rejects rehashed oversized encodings without changing decoded evidence", () => {
	const { repo, git, run, anchor } = fixture();
	const base = commitFile(repo, git, "code", "base\n", "base");
	commitFile(repo, git, "code", "changed\n", "change");
	for (const mutation of [
		"manifest-bytes",
		"manifest-line",
		"manifest-lines",
		"page-bytes",
		"page-line",
		"index-header",
	]) {
		const prepared = run("prepare", repo, base, anchor);
		assert.equal(prepared.status, 0, prepared.stderr);
		const receipt = JSON.parse(prepared.stdout) as PrepareReceipt;
		const manifest = JSON.parse(readFileSync(receipt.manifest, "utf8")) as ManifestData;
		const indexPath = join(receipt.directory, manifest.index.name);
		const lines = readFileSync(indexPath, "utf8").trimEnd().split("\n");
		chmodSync(receipt.directory, 0o700);
		if (mutation.startsWith("page-")) {
			const recordIndex = lines.findIndex((line) => (JSON.parse(line) as { type?: string }).type === "page");
			const page = JSON.parse(lines[recordIndex] ?? "") as ExpandedPage;
			const path = join(receipt.directory, page.name);
			const original = readFileSync(path, "utf8");
			const padding = mutation === "page-bytes" ? `${" ".repeat(10000)}\n`.repeat(4) : " ".repeat(12001);
			const bytes = Buffer.from(`${padding}${original}`);
			assert.equal(JSON.parse(bytes.toString()), JSON.parse(original));
			chmodSync(path, 0o600);
			writeFileSync(path, bytes);
			page.bytes = bytes.length;
			page.sha256 = digest(bytes);
			lines[recordIndex] = JSON.stringify(page);
		}
		if (mutation === "index-header") lines[0] = `${" ".repeat(12001)}${lines[0]}`;
		const index = Buffer.from(`${lines.join("\n")}\n`);
		chmodSync(indexPath, 0o600);
		writeFileSync(indexPath, index);
		manifest.index.bytes = index.length;
		manifest.index.sha256 = digest(index);
		const padding =
			mutation === "manifest-bytes"
				? `${" ".repeat(10000)}\n`.repeat(4)
				: mutation === "manifest-line"
					? " ".repeat(12001)
					: mutation === "manifest-lines"
						? "\n".repeat(2001)
						: "";
		const bytes = Buffer.from(`${padding}${JSON.stringify(manifest, null, 2)}\n`);
		assert.deepEqual(JSON.parse(bytes.toString()), manifest);
		chmodSync(receipt.manifest, 0o600);
		writeFileSync(receipt.manifest, bytes);
		const verified = run("verify", receipt.directory, digest(bytes));
		assert.notEqual(verified.status, 0, mutation);
		if (mutation === "manifest-bytes") assert.equal(verified.stderr, "evidence: oversized manifest\n", mutation);
		else if (mutation === "page-bytes") assert.equal(verified.stderr, "evidence: oversized page\n", mutation);
		else assert.match(verified.stderr, /oversized/, mutation);
		assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
	}
});

test("index limits measure encoded bytes rather than source characters and clean up on failure", () => {
	const { repo, git, run, tasks, anchor } = fixture();
	const base = commitFile(repo, git, "code", "base\n", "base");
	commitFile(repo, git, "code", "changed\n", "change");
	for (const label of ["é".repeat(6000), "\t".repeat(6000), "L".repeat(15000)]) {
		const result = run("prepare", repo, base, anchor, `${label}=${join(repo, "code")}`);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /oversized index line/);
		assert.deepEqual(readdirSync(tasks), ["scout.output"]);
	}
	const shardSources = [0, 1, 2].map((i) => `${"é".repeat(4000)}${i}=${join(repo, "code")}`);
	const sharded = run("prepare", repo, base, anchor, ...shardSources);
	assert.equal(sharded.status, 0, sharded.stderr);
	const receipt = JSON.parse(sharded.stdout) as PrepareReceipt;
	const indexFiles = readdirSync(receipt.directory).filter((name) => name.startsWith("index-"));
	assert.ok(indexFiles.length >= 2);
	for (const name of indexFiles) {
		assert.ok(readFileSync(join(receipt.directory, name)).length <= 30000, name);
	}
	assert.equal(run("verify", receipt.directory, receipt.sha256).status, 0);
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
});

test("requires a private native task or transcript anchor from the root", () => {
	const { repo, native, tasks, anchor, invoke, run } = fixture();
	const prep = ["prepare", repo, "HEAD"];
	assert.match(invoke({}, ...prep, anchor).stderr, /root Pi session ID required/);
	const child = { PI_SESSION_ID: "child-session" };
	assert.match(invoke(child, ...prep, anchor).stderr, /root Pi session tasks directory/);
	assert.match(invoke(child, ...prep, tasks).stderr, /root Pi session tasks directory/);
	assert.match(run(...prep, "relative.output").stderr, /absolute root Pi session tasks directory/);
	assert.match(run(...prep, join(tasks, "missing.output")).stderr, /ENOENT/);
	const link = join(tasks, "link.output");
	symlinkSync(anchor, link);
	assert.match(run(...prep, link).stderr, /unsafe native task path/);
	rmSync(link);
	chmodSync(native, 0o755);
	assert.match(run(...prep, anchor).stderr, /unsafe native task path/);
	chmodSync(native, 0o700);
	chmodSync(tasks, 0o777);
	assert.match(run(...prep, anchor).stderr, /unsafe native task path/);
	assert.match(run(...prep, tasks).stderr, /unsafe native task path/);
	chmodSync(tasks, 0o755);
	const inTree = transcriptFixture(repo);
	assert.match(run(...prep, inTree.anchor).stderr, /outside the working tree/);
	const inherited = invoke({ ...child, PI_REVIEW_ROOT_SESSION_ID: rootSession }, ...prep, tasks);
	assert.match(inherited.stderr, /git rev-parse failed/);
	assert.deepEqual(readdirSync(tasks), ["scout.output"]);
	// Cleanup accepts a vanished transcript but still validates the containing task directory.
	withEnv({ PI_SESSION_ID: rootSession, PI_REVIEW_ROOT_SESSION_ID: undefined }, () => {
		assert.ok(nativeTasks(join(tasks, "gone.output"), false).endsWith("tasks"));
	});
});

test("complete pages preserve a tail defect and clean up after tampering and HEAD movement", () => {
	const { repo, git, run, tasks, anchor } = fixture();
	const base = commitFile(repo, git, "code.txt", "before\n", "base");
	commitFile(repo, git, "code.txt", `\ufeff${"safe\n".repeat(16000)}TAIL DEFECT\n`, "change");
	const result = run("prepare", "--snapshot", "code.txt", repo, base, anchor);
	assert.equal(result.status, 0, result.stderr);
	const receipt = JSON.parse(result.stdout) as PrepareReceipt;
	const { directory: bundle, sha256 } = receipt;
	const { entry: diff, contents } = readArtifact(receipt, "diff");
	assert.ok(diff.pages.length > 1);
	assert.match(contents, /\+TAIL DEFECT/);
	assert.ok(readArtifact(receipt, "head-file").contents.startsWith("\ufeff"));
	assert.equal(run("verify", bundle, sha256).status, 0);
	assert.notEqual(run("cleanup", anchor, tasks, receipt.cleanupReceipt).status, 0);
	assert.match(run("cleanup", anchor, bundle, "short").stderr, /cleanup receipt required/);
	const lastDiffPage = diff.pages.at(-1);
	assert.ok(lastDiffPage);
	const page = join(bundle, lastDiffPage.name);
	chmodSync(bundle, 0o700);
	chmodSync(page, 0o600);
	const original = readFileSync(page);
	writeFileSync(page, '"tampered"\n');
	assert.match(run("verify", bundle, sha256).stderr, /page mismatch/);
	writeFileSync(page, original);
	commitFile(repo, git, "other", "moved\n", "move HEAD");
	assert.match(run("verify", bundle, sha256).stderr, /HEAD moved/);
	chmodSync(bundle, 0o500);
	const cleaned = run("cleanup", anchor, bundle, receipt.cleanupReceipt);
	assert.equal(cleaned.status, 0, cleaned.stderr);
	assert.deepEqual(readdirSync(tasks), ["scout.output"]);
});

test("replacement refs cannot substitute commit trees or evade PR ancestry", () => {
	const { repo, git, run, anchor } = fixture();
	const base = commitFile(repo, git, "code", "base\n", "base");
	const head = commitFile(repo, git, "code", "real change\n", "real");
	git("checkout", "-q", "--detach", base);
	const replacement = commitFile(repo, git, "code", "replacement content\n", "replacement");
	git("checkout", "-q", "--detach", head);
	git("replace", head, replacement);
	assert.match(git("show", "HEAD:code"), /replacement content/);
	const result = run("prepare", "--snapshot", "code", "--pr", repo, base, anchor);
	assert.equal(result.status, 0, result.stderr);
	const receipt = JSON.parse(result.stdout) as PrepareReceipt;
	assert.match(readArtifact(receipt, "diff").contents, /real change/);
	assert.doesNotMatch(readArtifact(receipt, "head-file").contents, /replacement content/);
	assert.equal(run("verify", receipt.directory, receipt.sha256).status, 0);
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
});

test("cleanup receipts distinguish bundles even after invalidation", () => {
	const { repo, git, run, tasks, anchor } = fixture();
	const base = commitFile(repo, git, "code", "base\n", "base");
	commitFile(repo, git, "code", "change\n", "change");
	const one = JSON.parse(run("prepare", repo, base, anchor).stdout) as PrepareReceipt;
	const two = JSON.parse(run("prepare", repo, base, anchor).stdout) as PrepareReceipt;
	assert.notEqual(one.cleanupReceipt, two.cleanupReceipt);
	assert.match(run("cleanup", anchor, two.directory, one.cleanupReceipt).stderr, /receipt mismatch/);
	assert.equal(run("verify", two.directory, two.sha256).status, 0);
	chmodSync(one.directory, 0o700);
	chmodSync(one.manifest, 0o600);
	writeFileSync(one.manifest, "invalid");
	assert.notEqual(run("verify", one.directory, one.sha256).status, 0);
	assert.equal(run("cleanup", anchor, one.directory, one.cleanupReceipt).status, 0);
	assert.equal(run("cleanup", anchor, two.directory, two.cleanupReceipt).status, 0);
	assert.deepEqual(readdirSync(tasks), ["scout.output"]);
});

test("captures file-to-directory, directory-to-file, deletions, renames, and executables", () => {
	const { repo, git, run, anchor } = fixture();
	writeFileSync(join(repo, "to-dir"), "old file\n");
	mkdirSync(join(repo, "to-file"));
	writeFileSync(join(repo, "to-file", "child"), "old child\n");
	writeFileSync(join(repo, "deleted"), "deleted\n");
	writeFileSync(join(repo, "old-name"), "renamed\n");
	writeFileSync(join(repo, "executable"), "old\n");
	git("add", ".");
	git("commit", "-qm", "base");
	const base = git("rev-parse", "HEAD");
	rmSync(join(repo, "to-dir"));
	mkdirSync(join(repo, "to-dir"));
	writeFileSync(join(repo, "to-dir", "child"), "new child\n");
	rmSync(join(repo, "to-file"), { recursive: true });
	writeFileSync(join(repo, "to-file"), "new file\n");
	git("mv", "old-name", "new-name");
	rmSync(join(repo, "deleted"));
	writeFileSync(join(repo, "executable"), "new\n");
	chmodSync(join(repo, "executable"), 0o755);
	git("add", "-A");
	git("commit", "-qm", "replace");
	const result = run(
		"prepare",
		...["executable", "new-name", "to-dir/child", "to-file"].flatMap((path) => ["--snapshot", path]),
		"--pr",
		repo,
		base,
		anchor,
	);
	assert.equal(result.status, 0, result.stderr);
	const receipt = JSON.parse(result.stdout) as PrepareReceipt;
	const { manifest, contents } = readArtifact(receipt, "diff");
	for (const expected of ["old file", "old child", "new file", "new child"]) assert.ok(contents.includes(expected));
	assert.deepEqual(
		manifest.entries
			.filter((entry) => entry.kind === "head-file")
			.map((entry) => entry.origin)
			.sort(),
		["executable", "new-name", "to-dir/child", "to-file"],
	);
	assert.equal(run("verify", receipt.directory, receipt.sha256).status, 0);
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
});

test("repository root and subdirectory capture identical complete evidence", () => {
	const { repo, git, run, anchor } = fixture();
	mkdirSync(join(repo, "sub"));
	writeFileSync(join(repo, "outside"), "old outside\n");
	writeFileSync(join(repo, "sub", "inside"), "old inside\n");
	git("add", ".");
	git("commit", "-qm", "base");
	const base = git("rev-parse", "HEAD");
	git("tag", "-a", "base-tag", "-m", "annotated base");
	writeFileSync(join(repo, "outside"), "new outside\n");
	writeFileSync(join(repo, "sub", "inside"), "new inside\n");
	git("add", ".");
	git("commit", "-qm", "change");
	const snapshots = ["--snapshot", "outside", "--snapshot", "sub/inside"];
	const rootResult = run("prepare", ...snapshots, "--pr", repo, "base-tag", anchor);
	const subResult = run("prepare", ...snapshots, "--pr", join(repo, "sub"), "base-tag", anchor);
	assert.equal(rootResult.status, 0, rootResult.stderr);
	assert.equal(subResult.status, 0, subResult.stderr);
	const first = JSON.parse(rootResult.stdout) as PrepareReceipt;
	const second = JSON.parse(subResult.stdout) as PrepareReceipt;
	assert.equal(first.base, base);
	const manifest = readManifest(first);
	assert.deepEqual(readManifest(second), manifest);
	const files = manifest.entries.filter((entry) => entry.kind === "head-file");
	assert.deepEqual(files.map((entry) => entry.origin).sort(), ["outside", "sub/inside"]);
	for (const receipt of [first, second]) {
		assert.equal(run("verify", receipt.directory, receipt.sha256).status, 0);
		assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
	}
});

test("diverged fixed point uses merge-base and rejects empty, binary, symlink, and gitlink diffs", () => {
	const { root, repo, git, run, tasks, anchor } = fixture();
	const ancestor = commitFile(repo, git, "code", "root\n", "root");
	// Empty diff rejected
	assert.match(run("prepare", repo, ancestor, anchor).stderr, /empty diff/);
	git("checkout", "-qb", "base");
	const fixed = commitFile(repo, git, "base-only", "base\n", "base branch");
	git("checkout", "-q", "--detach", ancestor);
	commitFile(repo, git, "code", "changed\n", "head branch");
	const rewritten = run("prepare", "--pr", repo, fixed, anchor);
	assert.notEqual(rewritten.status, 0);
	assert.match(rewritten.stderr, /original PR base is not an ancestor/);
	const result = run("prepare", repo, fixed, anchor);
	assert.equal(result.status, 0, result.stderr);
	const receipt = JSON.parse(result.stdout) as PrepareReceipt;
	const { manifest, contents } = readArtifact(receipt, "diff");
	assert.equal(manifest.base, fixed);
	assert.equal(manifest.mergeBase, ancestor);
	assert.match(contents, /\+changed/);
	assert.doesNotMatch(contents, /base-only/);
	assert.equal(run("verify", receipt.directory, receipt.sha256).status, 0);
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);

	// Binary source file rejected
	const binFile = join(root, "bin.dat");
	writeFileSync(binFile, Buffer.from([0x00, 0x01, 0x02]));
	assert.match(run("prepare", repo, ancestor, anchor, `extra=${binFile}`).stderr, /binary evidence/);

	// Binary git diff rejected
	const preBin = git("rev-parse", "HEAD");
	writeFileSync(join(repo, "blob.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
	git("add", "blob.bin");
	git("commit", "-qm", "add binary");
	assert.match(run("prepare", repo, preBin, anchor).stderr, /binary (evidence|change)/);
	git("checkout", "-q", "--detach", preBin);

	// Symlink changed object rejected
	symlinkSync("code", join(repo, "link"));
	git("add", "link");
	git("commit", "-qm", "add symlink");
	assert.match(run("prepare", repo, preBin, anchor).stderr, /unsupported changed object/);
	git("checkout", "-q", "--detach", preBin);

	// Removed gitlink rejected even with diff.ignoreSubmodules=all
	git("update-index", "--add", "--cacheinfo", `160000,${ancestor},module`);
	git("commit", "-qm", "add gitlink");
	const gitlinkBase = git("rev-parse", "HEAD");
	git("rm", "-q", "--cached", "module");
	git("commit", "-qm", "remove gitlink");
	git("config", "diff.ignoreSubmodules", "all");
	assert.match(run("prepare", repo, gitlinkBase, anchor).stderr, /submodule/);
	assert.deepEqual(readdirSync(tasks), ["scout.output"]);
});

test("reconstructed evidence preserves legitimate U+FFFD and split surrogate pairs but rejects unpaired surrogates", () => {
	const { repo, git, run, anchor } = fixture();
	const base = commitFile(repo, git, "code", "base\n", "base");
	const validContent = `${"a".repeat(11990)}😀${"b".repeat(20)}\ufffd\n`;
	assert.equal(Buffer.from(validContent, "utf8").toString("utf8"), validContent);
	commitFile(repo, git, "code", validContent, "unicode boundary and replacement char");
	const prepared = run("prepare", "--snapshot", "code", "--pr", repo, base, anchor);
	assert.equal(prepared.status, 0, prepared.stderr);
	const receipt = JSON.parse(prepared.stdout) as PrepareReceipt;
	const { entry, contents } = readArtifact(receipt, "head-file");
	assert.ok(entry.pages.length >= 2);
	assert.equal(contents, validContent);
	assert.equal(run("verify", receipt.directory, receipt.sha256).status, 0);

	const rewritePages = (parts: string[]): string => {
		const manifest = JSON.parse(readFileSync(receipt.manifest, "utf8")) as ManifestData;
		const indexPath = join(receipt.directory, manifest.index.name);
		const indexLines = readFileSync(indexPath, "utf8").trimEnd().split("\n");
		chmodSync(receipt.directory, 0o700);
		for (let i = 0; i < parts.length; i++) {
			const targetPage = entry.pages[i];
			assert.ok(targetPage);
			const recordIdx = indexLines.findIndex((line) => {
				const rec = JSON.parse(line) as { type?: string; name?: string };
				return rec.type === "page" && rec.name === targetPage.name;
			});
			assert.ok(recordIdx > 0);
			const pageRec = JSON.parse(indexLines[recordIdx] ?? "") as ExpandedPage;
			const pagePath = join(receipt.directory, targetPage.name);
			const pageBytes = Buffer.from(`${JSON.stringify(parts[i])}\n`);
			chmodSync(pagePath, 0o600);
			writeFileSync(pagePath, pageBytes);
			pageRec.bytes = pageBytes.length;
			pageRec.sha256 = digest(pageBytes);
			indexLines[recordIdx] = JSON.stringify(pageRec);
		}
		const newIndex = Buffer.from(`${indexLines.join("\n")}\n`);
		chmodSync(indexPath, 0o600);
		writeFileSync(indexPath, newIndex);
		manifest.index.bytes = newIndex.length;
		manifest.index.sha256 = digest(newIndex);
		const newManifest = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
		chmodSync(receipt.manifest, 0o600);
		writeFileSync(receipt.manifest, newManifest);
		return digest(newManifest);
	};

	const splitHigh = `${"a".repeat(11990)}\ud83d`;
	const splitLow = `\ude00${"b".repeat(20)}\ufffd\n`;
	assert.equal(run("verify", receipt.directory, rewritePages([splitHigh, splitLow])).status, 0);

	const malformedLow = splitLow.replace("\ufffd", "\ud800");
	assert.equal(Buffer.from(splitHigh + malformedLow).equals(Buffer.from(validContent)), true);
	const verified = run("verify", receipt.directory, rewritePages([splitHigh, malformedLow]));
	assert.notEqual(verified.status, 0);
	assert.match(verified.stderr, /malformed artifact text/);
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
});

test("sha256 repository prepare, verify and cleanup round trip preserves 64-char object IDs", () => {
	const { repo, git, run, tasks, anchor } = fixture("sha256");
	const base = commitFile(repo, git, "code", "base\n", "base");
	assert.match(base, /^[0-9a-f]{64}$/);
	const head = commitFile(repo, git, "code", "changed\n", "change");
	assert.match(head, /^[0-9a-f]{64}$/);
	const prepared = run("prepare", "--pr", repo, base, anchor);
	assert.equal(prepared.status, 0, prepared.stderr);
	const receipt = JSON.parse(prepared.stdout) as PrepareReceipt;
	assert.deepEqual([receipt.mode, receipt.base, receipt.reviewBase, receipt.head], ["whole", base, base, head]);
	const manifest = readManifest(receipt);
	for (const id of [manifest.base, manifest.reviewBase, manifest.mergeBase, manifest.head]) {
		assert.match(id, /^[0-9a-f]{64}$/);
	}
	assert.equal(run("verify", receipt.directory, receipt.sha256).status, 0);
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
	assert.deepEqual(readdirSync(tasks), ["scout.output"]);
});

test("reader line-count limit accepts 2000 lines with or without trailing newline and rejects 2001", () => {
	// Native truncateHead reports 2,000 lines and no truncation both with and without a trailing newline.
	const { repo, git, run, anchor } = fixture();
	const base = commitFile(repo, git, "code", "base\n", "base");
	commitFile(repo, git, "code", "changed\n", "change");
	const prepared = run("prepare", "--pr", repo, base, anchor);
	assert.equal(prepared.status, 0, prepared.stderr);
	const receipt = JSON.parse(prepared.stdout) as PrepareReceipt;
	const original = readFileSync(receipt.manifest, "utf8");
	const baseLines = original.trimEnd().split("\n").length;
	chmodSync(receipt.directory, 0o700);
	chmodSync(receipt.manifest, 0o600);
	for (const [totalLines, trailingNewline, shouldPass] of [
		[2000, true, true],
		[2000, false, true],
		[2001, true, false],
		[2001, false, false],
	] as const) {
		const padLines = totalLines - baseLines;
		const body = `${"\n".repeat(padLines)}${original.trimEnd()}${trailingNewline ? "\n" : ""}`;
		const bytes = Buffer.from(body);
		assert.ok(bytes.length <= 30000);
		writeFileSync(receipt.manifest, bytes);
		const verified = run("verify", receipt.directory, digest(bytes));
		if (shouldPass) assert.equal(verified.status, 0, `${totalLines} trailing=${trailingNewline}: ${verified.stderr}`);
		else {
			assert.notEqual(verified.status, 0, `${totalLines} trailing=${trailingNewline}`);
			assert.match(verified.stderr, /oversized manifest line count/);
		}
	}
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
});

test("verify rejects structural tampering of index, pages, audience, symlinks, and unexpected files", () => {
	const { repo, git, run, anchor } = fixture();
	const base = commitFile(repo, git, "code", "base\n", "base");
	commitFile(repo, git, "code", "changed\n", "change");
	const make = () => JSON.parse(run("prepare", "--pr", repo, base, anchor).stdout) as PrepareReceipt;

	// Bad expected SHA and manifest hash mismatch
	const r0 = make();
	assert.match(run("verify", r0.directory, "not-a-sha").stderr, /expected manifest SHA-256 required/);
	assert.match(run("verify", r0.directory, "0".repeat(64)).stderr, /manifest hash mismatch/);
	// Unexpected file in bundle
	chmodSync(r0.directory, 0o700);
	writeFileSync(join(r0.directory, "stray.txt"), "extra");
	assert.match(run("verify", r0.directory, r0.sha256).stderr, /unexpected bundle file/);
	rmSync(join(r0.directory, "stray.txt"));
	assert.equal(run("cleanup", anchor, r0.directory, r0.cleanupReceipt).status, 0);

	// Helper to tamper manifest + index and rehash
	const tamper = (
		fn: (ctx: { dir: string; manifest: ManifestData; indexLines: string[] }) => void,
		expectedError: RegExp,
	) => {
		const r = make();
		chmodSync(r.directory, 0o700);
		const manifest = JSON.parse(readFileSync(r.manifest, "utf8")) as ManifestData;
		const indexPath = join(r.directory, manifest.index.name);
		const indexLines = readFileSync(indexPath, "utf8").trimEnd().split("\n");
		fn({ dir: r.directory, manifest, indexLines });
		if (manifest.index.name === "index-000000.jsonl") {
			const newIndex = Buffer.from(`${indexLines.join("\n")}\n`);
			chmodSync(indexPath, 0o600);
			writeFileSync(indexPath, newIndex);
			manifest.index.bytes = newIndex.length;
			manifest.index.sha256 = digest(newIndex);
		}
		const newManifest = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
		chmodSync(r.manifest, 0o600);
		writeFileSync(r.manifest, newManifest);
		const res = run("verify", r.directory, digest(newManifest));
		assert.notEqual(res.status, 0);
		assert.match(res.stderr, expectedError);
		assert.equal(run("cleanup", anchor, r.directory, r.cleanupReceipt).status, 0);
	};

	// Invalid index name
	tamper(({ manifest }) => {
		manifest.index.name = "bad-index.jsonl";
	}, /invalid index name/);

	// Symlinked index file
	{
		const r = make();
		chmodSync(r.directory, 0o700);
		const indexPath = join(r.directory, "index-000000.jsonl");
		const copy = join(r.directory, "index-target");
		writeFileSync(copy, readFileSync(indexPath));
		rmSync(indexPath);
		symlinkSync(copy, indexPath);
		assert.match(run("verify", r.directory, r.sha256).stderr, /index is not a regular file/);
		assert.equal(run("cleanup", anchor, r.directory, r.cleanupReceipt).status, 0);
	}

	// Invalid index record
	tamper(({ indexLines }) => {
		indexLines.push(JSON.stringify({ type: "bogus" }));
	}, /invalid index record/);

	// Missing entries
	tamper(({ indexLines }) => {
		indexLines.splice(1);
	}, /missing entries/);

	// Invalid artifact audience
	tamper(({ indexLines }) => {
		const rec = JSON.parse(indexLines[1] ?? "") as Record<string, unknown>;
		rec.audience = ["unknown"];
		indexLines[1] = JSON.stringify(rec);
	}, /invalid artifact audience/);

	// Shared artifact missing audience
	tamper(({ indexLines }) => {
		const rec = JSON.parse(indexLines[1] ?? "") as Record<string, unknown>;
		rec.audience = ["Standards"];
		indexLines[1] = JSON.stringify(rec);
	}, /shared artifact missing audience/);

	// Artifact with missing pages
	tamper(({ indexLines }) => {
		const rec = JSON.parse(indexLines[1] ?? "") as Record<string, unknown>;
		const extra = {
			...rec,
			artifact: indexLines.filter((l) => l.includes('"type":"artifact"')).length,
			kind: "extra",
			origin: "/tmp/x",
			audience: [],
		};
		indexLines.splice(
			indexLines.findIndex((l) => l.includes('"type":"required"')),
			0,
			JSON.stringify(extra),
		);
	}, /missing pages/);

	// Invalid page name
	tamper(({ indexLines }) => {
		const idx = indexLines.findIndex((l) => l.includes('"type":"page"'));
		const rec = JSON.parse(indexLines[idx] ?? "") as Record<string, unknown>;
		const oldName = rec.name as string;
		rec.name = "bad-page.json";
		indexLines[idx] = JSON.stringify(rec);
		for (let i = 1; i < indexLines.length; i++) {
			indexLines[i] = (indexLines[i] ?? "").replaceAll(oldName, "bad-page.json");
		}
	}, /invalid page name/);

	// Symlinked page file
	{
		const r = make();
		chmodSync(r.directory, 0o700);
		const pagePath = join(r.directory, "page-000000-000000.json");
		const copy = join(r.directory, "page-target");
		writeFileSync(copy, readFileSync(pagePath));
		rmSync(pagePath);
		symlinkSync(copy, pagePath);
		assert.match(run("verify", r.directory, r.sha256).stderr, /page is not a regular file/);
		assert.equal(run("cleanup", anchor, r.directory, r.cleanupReceipt).status, 0);
	}

	// Non-string page JSON content
	tamper(({ dir, indexLines }) => {
		const idx = indexLines.findIndex((l) => l.includes('"type":"page"'));
		const rec = JSON.parse(indexLines[idx] ?? "") as ExpandedPage;
		const pagePath = join(dir, rec.name);
		const bytes = Buffer.from("123\n");
		chmodSync(pagePath, 0o600);
		writeFileSync(pagePath, bytes);
		rec.bytes = bytes.length;
		rec.sha256 = digest(bytes);
		indexLines[idx] = JSON.stringify(rec);
	}, /invalid page content/);

	// Artifact byte/hash mismatch
	tamper(({ indexLines }) => {
		const rec = JSON.parse(indexLines[1] ?? "") as Record<string, unknown>;
		rec.bytes = 999999;
		indexLines[1] = JSON.stringify(rec);
	}, /artifact mismatch/);
});

test("git spawn error, empty-stderr failure, HEAD race, invalid revision, and dispatch/main edge cases are handled", () => {
	const { root, repo, git, anchor, tasks, invoke, run } = fixture();
	const base = commitFile(repo, git, "code", "base\n", "base");
	const head = commitFile(repo, git, "code", "changed\n", "change");

	// Missing git binary triggers result.error
	const noGit = invoke({ PI_SESSION_ID: rootSession, PATH: "/nonexistent-bin-dir" }, "prepare", repo, "HEAD", anchor);
	assert.equal(noGit.status, 1);
	assert.match(noGit.stderr, /ENOENT|Executable not found/);

	// Fake git wrapper for empty-stderr failure (status 1, no stderr)
	const fakeBin = join(root, "fake-bin");
	mkdirSync(fakeBin);
	const fakeGit = join(fakeBin, "git");
	writeFileSync(fakeGit, "#!/bin/sh\nexit 7\n", { mode: 0o755 });
	const silentFail = invoke(
		{ PI_SESSION_ID: rootSession, PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
		"prepare",
		repo,
		base,
		anchor,
	);
	assert.equal(silentFail.status, 1);
	assert.match(silentFail.stderr, /git rev-parse failed: 7/);

	// Fake git wrapper that moves HEAD on the final rev-parse check during prepare
	const raceBin = join(root, "race-bin");
	mkdirSync(raceBin);
	const counterFile = join(root, "rev-parse-count");
	writeFileSync(counterFile, "0");
	const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
	writeFileSync(
		join(raceBin, "git"),
		`#!/bin/sh
case "$*" in
  *"rev-parse --verify HEAD^{commit}"*)
    n=$(cat "${counterFile}")
    n=$((n + 1))
    echo "$n" > "${counterFile}"
    if [ "$n" -ge 2 ]; then
      echo "${base}"
      exit 0
    fi
    ;;
esac
exec "${realGit}" "$@"
`,
		{ mode: 0o755 },
	);
	const raceRes = invoke(
		{ PI_SESSION_ID: rootSession, PATH: `${raceBin}:${process.env.PATH ?? ""}` },
		"prepare",
		"--pr",
		repo,
		base,
		anchor,
	);
	assert.equal(raceRes.status, 1);
	assert.match(raceRes.stderr, /HEAD moved during capture/);
	assert.deepEqual(readdirSync(tasks), ["scout.output"]);

	// Fake git wrapper that returns a mismatched commit SHA during verify's revision check
	const prepared = run("prepare", "--pr", repo, base, anchor);
	assert.equal(prepared.status, 0, prepared.stderr);
	const receipt = JSON.parse(prepared.stdout) as PrepareReceipt;
	const revBin = join(root, "rev-bin");
	mkdirSync(revBin);
	writeFileSync(
		join(revBin, "git"),
		`#!/bin/sh
case "$*" in
  *"rev-parse --verify ${base}^{commit}"*)
    echo "${head}"
    exit 0
    ;;
esac
exec "${realGit}" "$@"
`,
		{ mode: 0o755 },
	);
	const badRev = invoke(
		{ PI_SESSION_ID: rootSession, PATH: `${revBin}:${process.env.PATH ?? ""}` },
		"verify",
		receipt.directory,
		receipt.sha256,
	);
	assert.equal(badRev.status, 1);
	assert.match(badRev.stderr, /invalid manifest revision/);

	// Empty expected SHA and empty cleanup receipt
	assert.match(run("verify", receipt.directory, "").stderr, /expected manifest SHA-256 required/);
	assert.match(run("cleanup", anchor, receipt.directory, "").stderr, /cleanup receipt required/);
	assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);

	// dispatch(false, ...) is a no-op; unknown command hits usage error in-process
	dispatch(false, ["unknown"]);
	assert.match(run("unknown").stderr, /usage: evidence\.mjs/);
	// Reconcile CLI usage errors
	assert.throws(
		() => main(["reconcile", "--template", "bundle-v3", "only-one"]),
		/usage: evidence\.mjs reconcile \[--version 4\]/,
	);
	assert.throws(() => main(["reconcile", "--template"]), /usage: evidence\.mjs reconcile/);
	// Direct validateReport with default templateMode
	validateReport(
		"Standards",
		{
			version: 4,
			repo,
			base,
			reviewBase: base,
			mode: "whole",
			mergeBase: base,
			head,
			index: { name: "index-000000.jsonl", bytes: 1, sha256: "0".repeat(64) },
			optional: [],
		},
		[
			"Axis: Standards",
			"Mode: whole",
			`Original base: ${base}`,
			`Review base: ${base}`,
			`Reviewed HEAD: ${head}`,
			"Checked:",
			"- rule 1 -- code:1 -- ok",
			"Findings:",
			"None.",
		].join("\n"),
	);
	// extractText & completeRead direct edge cases
	assert.equal(extractText("plain text"), "plain text");
	assert.equal(extractText(null), "");
	assert.equal(extractText(42), "");
	assert.equal(completeRead({}, { content: "not-an-array" }, "x\n"), false);
	assert.equal(completeRead({}, { content: [{ type: "text", text: 123 }] }, "x\n"), false);
});

describe("reconcile", () => {
	function setupReconcile(v4 = false) {
		const ctx = fixture();
		const rules = join(ctx.root, "rules.md");
		writeFileSync(rules, "rule 1\n");
		const base = commitFile(ctx.repo, ctx.git, "code", "base\n", "base");
		commitFile(ctx.repo, ctx.git, "code", "changed\n", "change");
		const prepared = ctx.run(
			"prepare",
			...(v4 ? ["--version", "4"] : []),
			"--pr",
			ctx.repo,
			base,
			ctx.anchor,
			`Standards:rules=${rules}`,
		);
		assert.equal(prepared.status, 0, prepared.stderr);
		const receipt = JSON.parse(prepared.stdout) as PrepareReceipt;
		const manifest = readManifest(receipt);

		const saveTranscript = (name: string, records: unknown[]): string => {
			const path = join(ctx.root, name);
			writeFileSync(path, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
			return path;
		};

		interface ReadEntry {
			path: string;
			offset?: number;
			limit?: number;
			isError?: boolean;
			truncated?: boolean;
			text?: string;
		}

		const writeTranscript = (name: string, reads: ReadEntry[], reportText: string): string => {
			const records: unknown[] = [];
			reads.forEach((entry, i) => {
				const id = `call-${i}`;
				records.push({
					type: "message_end",
					message: {
						role: "assistant",
						content: [
							{
								type: "toolCall",
								name: "read",
								id,
								arguments: {
									path: entry.path,
									...(entry.offset !== undefined ? { offset: entry.offset } : {}),
									...(entry.limit !== undefined ? { limit: entry.limit } : {}),
								},
							},
						],
					},
				});
				records.push({
					type: "message_end",
					message: {
						role: "toolResult",
						toolName: "read",
						toolCallId: id,
						isError: Boolean(entry.isError),
						details: entry.truncated ? { truncation: { truncated: true } } : {},
						content: [{ type: "text", text: entry.text ?? readFileSync(entry.path, "utf8") }],
					},
				});
			});
			records.push({
				type: "message_end",
				message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: reportText }] },
			});
			return saveTranscript(name, records);
		};

		const fullReads = (axis: "Standards" | "Spec" | "critic"): ReadEntry[] =>
			manifest.required[axis].map((page) => ({ path: join(receipt.directory, page) }));

		const axisReport = (
			axis: string,
			overrides: {
				axis?: string;
				mode?: string;
				base?: string;
				reviewBase?: string;
				head?: string;
				checked?: string[];
				findingsHeader?: string;
				findings?: string[];
			} = {},
		): string =>
			[
				`Axis: ${overrides.axis ?? axis}`,
				`Mode: ${overrides.mode ?? receipt.mode}`,
				`Original base: ${overrides.base ?? receipt.base}`,
				`Review base: ${overrides.reviewBase ?? receipt.reviewBase}`,
				`Reviewed HEAD: ${overrides.head ?? receipt.head}`,
				"Checked:",
				...(overrides.checked ?? ["- rule 1 -- code:1 -- ok"]),
				overrides.findingsHeader ?? "Findings:",
				...(overrides.findings ?? ["None."]),
			].join("\n");

		const criticLedger = `Read: manifest.json, ${manifest.index.name}, ${manifest.required.critic.join(", ")}`;
		const criticReport = (
			body = "No findings.",
			overrides: Partial<Record<"mode" | "base" | "reviewBase" | "head", string>> = {},
		) =>
			[
				`Mode: ${overrides.mode ?? receipt.mode}; Original base: ${overrides.base ?? receipt.base}; Review base: ${overrides.reviewBase ?? receipt.reviewBase}; HEAD: ${overrides.head ?? receipt.head}`,
				criticLedger,
				body,
			].join("\n");

		const reject = (path: string, expected: RegExp, axis = "Standards") => {
			const result = ctx.run("reconcile", receipt.directory, receipt.sha256, axis, path);
			assert.notEqual(result.status, 0, path);
			assert.match(result.stderr, expected, path);
		};

		return { ...ctx, receipt, manifest, saveTranscript, writeTranscript, fullReads, axisReport, criticReport, reject };
	}

	test("accepts valid Standards, Spec (including no-spec), and critic transcripts without redundant page reads", () => {
		const { receipt, manifest, writeTranscript, fullReads, axisReport, criticReport, run, anchor } = setupReconcile();
		const readsWithFullLimit = fullReads("Standards").map((r, i) => (i === 0 ? { ...r, limit: 2000 } : r));
		const stdOk = writeTranscript("std-ok.jsonl", readsWithFullLimit, axisReport("Standards"));
		const stdRes = run("reconcile", receipt.directory, receipt.sha256, "Standards", stdOk);
		assert.equal(stdRes.status, 0, stdRes.stderr);
		assert.deepEqual(JSON.parse(stdRes.stdout), {
			ok: true,
			axis: "Standards",
			mode: "whole",
			base: receipt.base,
			reviewBase: receipt.reviewBase,
			head: receipt.head,
			pagesRead: manifest.required.Standards.length,
			totalRequired: manifest.required.Standards.length,
			duplicateReads: 0,
			nonRequiredReads: 0,
		});

		// Exact line-count limit boundary
		const boundaryReads = fullReads("Standards");
		const first = boundaryReads[0];
		assert.ok(first);
		first.limit = readFileSync(first.path, "utf8").split("\n").length;
		const boundaryPath = writeTranscript("exact-limit.jsonl", boundaryReads, axisReport("Standards"));
		assert.equal(run("reconcile", receipt.directory, receipt.sha256, "Standards", boundaryPath).status, 0);

		// Valid Standards report with structured findings
		const findingsTx = writeTranscript(
			"std-findings.jsonl",
			fullReads("Standards"),
			axisReport("Standards", {
				checked: ["- rule 1 -- code:1 -- see finding"],
				findings: ["[hard] code:1 -- violates rule 1 -- rules.md line 1"],
			}),
		);
		assert.equal(run("reconcile", receipt.directory, receipt.sha256, "Standards", findingsTx).status, 0);

		// Measurement: repeated complete reads and reads outside the required set are reported, never gating
		const standardsReads = fullReads("Standards");
		const noisyReads = [...standardsReads, standardsReads[0] ?? { path: "" }, { path: fileURLToPath(import.meta.url) }];
		const noisyTx = writeTranscript("std-noisy.jsonl", noisyReads, axisReport("Standards"));
		const noisy = run("reconcile", receipt.directory, receipt.sha256, "Standards", noisyTx);
		assert.equal(noisy.status, 0, noisy.stderr);
		assert.deepEqual(
			{
				pagesRead: JSON.parse(noisy.stdout).pagesRead,
				duplicateReads: JSON.parse(noisy.stdout).duplicateReads,
				nonRequiredReads: JSON.parse(noisy.stdout).nonRequiredReads,
			},
			{ pagesRead: standardsReads.length + 1, duplicateReads: 1, nonRequiredReads: 1 },
		);

		// Spec (verified no-spec) and critic (No findings. and structured finding with indented Mode: inside scenario)
		const specOk = writeTranscript(
			"spec-ok.jsonl",
			fullReads("Spec"),
			axisReport("Spec", { checked: ["- No spec available."] }),
		);
		assert.equal(run("reconcile", receipt.directory, receipt.sha256, "Spec", specOk).status, 0);
		const criticOk = writeTranscript("critic-ok.jsonl", fullReads("critic"), criticReport());
		assert.equal(run("reconcile", receipt.directory, receipt.sha256, "critic", criticOk).status, 0);
		const criticIndentedMode = criticReport("[low] code:1 -- sample\n  scenario: Mode: whole quoted");
		assert.equal(
			run(
				"reconcile",
				receipt.directory,
				receipt.sha256,
				"critic",
				writeTranscript("critic-indent.jsonl", fullReads("critic"), criticIndentedMode),
			).status,
			0,
		);
		// verify returns pageContents used directly by reconcile
		const verified = verify(receipt.directory, receipt.sha256);
		assert.equal(verified.pageContents.size, manifest.entries.flatMap((e) => e.pages).length);
		assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
	});

	test("v4 reconciliation credits only complete required pages", () => {
		const { receipt, manifest, writeTranscript, fullReads, axisReport, run, invoke, anchor } = setupReconcile(true);
		const optional = manifest.optionalPages.Standards[0];
		assert.ok(optional);
		const tx = writeTranscript(
			"v4.jsonl",
			[...fullReads("Standards"), { path: join(receipt.directory, optional) }],
			axisReport("Standards"),
		);
		const result = run(
			"reconcile",
			"--version",
			"4",
			"--template",
			"bundle-v3",
			receipt.directory,
			receipt.sha256,
			"Standards",
			tx,
		);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(JSON.parse(result.stdout).nonRequiredReads, 1);
		assert.equal(verify(receipt.directory, receipt.sha256).manifest.version, 4);
		assert.equal(reconcile(receipt.directory, receipt.sha256, "Standards", tx).ok, true);
		const defaultResult = invoke(
			{ PI_SESSION_ID: rootSession },
			"reconcile",
			receipt.directory,
			receipt.sha256,
			"Standards",
			tx,
		);
		assert.equal(defaultResult.status, 0, defaultResult.stderr);
		assert.equal(run("reconcile", "--version", "3", receipt.directory, receipt.sha256, "Standards", tx).status, 1);
		assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
	});

	test("handles native task-output and session JSONL shapes and rejects mixed or malformed formats", () => {
		const { root, receipt, manifest, saveTranscript, fullReads, axisReport, reject, run, anchor } = setupReconcile();
		for (const shape of ["output", "session"] as const) {
			const capture = readFileSync(
				new URL(`./fixtures/code-review-evidence/native-${shape}.jsonl`, import.meta.url),
				"utf8",
			)
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as Record<string, unknown>);
			const [metadata, ...rest] = capture;
			const user = shape === "output" ? rest.shift() : null;
			const [call, resultTemplate, report] = rest as [
				{
					type: string;
					agentId?: string;
					message: { role?: string; content: { id: string; arguments: Record<string, unknown> }[] };
				},
				{ type: string; agentId?: string; message: { role?: string; toolCallId: string; content: { text: string }[] } },
				{ type: string; agentId?: string; message: { content: { type: string; text?: string }[] } },
			];
			const textPart = report.message.content.find((part) => part.type === "text");
			assert.ok(textPart);
			textPart.text = axisReport("Standards");
			const messages = fullReads("Standards").flatMap((entry, i) => {
				const turn = structuredClone(call);
				const result = structuredClone(resultTemplate);
				for (const [j, part] of turn.message.content.entries()) {
					part.id = `native-${i}-${j}`;
					part.arguments.path = entry.path;
				}
				result.message.toolCallId = `native-${i}-0`;
				const firstContent = result.message.content[0];
				assert.ok(firstContent);
				firstContent.text = readFileSync(entry.path, "utf8");
				return [turn, result];
			});
			const path = join(root, `native-${shape}.jsonl`);
			const save = (records: unknown[]) => saveTranscript(`native-${shape}.jsonl`, records);
			save([metadata, ...(user ? [user] : []), ...messages, report]);
			const res = run("reconcile", receipt.directory, receipt.sha256, "Standards", path);
			assert.equal(res.status, 0, `${shape}: ${res.stderr}`);
			assert.equal(JSON.parse(res.stdout).pagesRead, manifest.required.Standards.length);
			assert.equal(JSON.parse(res.stdout).duplicateReads, 0);
			if (shape === "output") {
				const reminder = { type: "toolResult", agentId: "fixture", message: { role: "custom", content: "reminder" } };
				save([metadata, user, ...messages, report, reminder]);
				assert.equal(run("reconcile", receipt.directory, receipt.sha256, "Standards", path).status, 0);
				const mismatchedRole = structuredClone(messages);
				const m1 = mismatchedRole[1];
				assert.ok(m1);
				m1.type = "assistant";
				save([...mismatchedRole, report]);
				reject(path, /missing required Standards reads/);
			}
			save([...messages.map((record) => record.message), report]);
			reject(path, /missing required Standards reads/);
			const unrelatedRead = structuredClone(messages);
			assert.ok(unrelatedRead[1]);
			unrelatedRead[1].type = "message_update";
			save([...unrelatedRead, report]);
			reject(path, /missing required Standards reads/);
			const unrelatedReport = structuredClone(report);
			unrelatedReport.type = "message_update";
			save([...messages, unrelatedReport]);
			reject(path, /missing final Standards report/);
			const otherFormat = structuredClone(messages);
			assert.ok(otherFormat[1]);
			if (shape === "output") otherFormat[1].type = "message";
			else {
				otherFormat[1].type = "toolResult";
				otherFormat[1].agentId = "fixture";
			}
			save([...otherFormat, report]);
			reject(path, /mixed transcript formats/);
			if (shape === "session") {
				const leadingUser = { type: "user", agentId: "fixture", message: { role: "user", content: "fixture" } };
				save([leadingUser, ...messages, report]);
				reject(path, /mixed transcript formats/);
			}
			if (shape === "output" && user) {
				const missingUserId = structuredClone(user);
				delete missingUserId.agentId;
				save([metadata, missingUserId, ...messages, report]);
				reject(path, /invalid task-output agentId/);
				save([metadata, { ...user, agentId: "different" }, ...messages, report]);
				reject(path, /ambiguous mixed transcript/);
				save([{ ...metadata, agentId: "different" }, user, ...messages, report]);
				assert.equal(run("reconcile", receipt.directory, receipt.sha256, "Standards", path).status, 0);
				const mixedAfterUser = structuredClone(messages);
				assert.ok(mixedAfterUser[0]);
				mixedAfterUser[0].type = "message";
				save([user, ...mixedAfterUser, report]);
				reject(path, /mixed transcript formats/);
				for (const value of [undefined, null, 123, "", "  \t"]) {
					const invalidId = structuredClone(messages);
					assert.ok(invalidId[1]);
					if (value === undefined) delete invalidId[1].agentId;
					else (invalidId[1] as Record<string, unknown>).agentId = value;
					save([...invalidId, report]);
					reject(path, /invalid task-output agentId/);
				}
				for (const badAgent of ["another-agent", " fixture "]) {
					const mixed = structuredClone(messages);
					assert.ok(mixed[1]);
					mixed[1].agentId = badAgent;
					save([...mixed, report]);
					reject(path, /ambiguous mixed transcript/);
				}
			}
			const missingRole = structuredClone(messages);
			assert.ok(missingRole[1]);
			delete missingRole[1].message.role;
			save([...missingRole, report]);
			reject(path, /missing required Standards reads/);
			for (const key of ["offset", "limit"]) {
				for (const value of [0, -1, 1.5, "1"]) {
					const invalid = structuredClone(messages);
					const firstTurn = invalid[0] as { message: { content: { arguments: Record<string, unknown> }[] } };
					assert.ok(firstTurn.message.content[0]);
					firstTurn.message.content[0].arguments[key] = value;
					save([...invalid, report]);
					reject(path, /missing required Standards reads/);
				}
			}
		}
		assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
	});

	test("rejects incomplete reads, pre-call replays, non-array content, and reused call IDs", () => {
		const { root, receipt, manifest, saveTranscript, writeTranscript, fullReads, axisReport, reject, run, anchor } =
			setupReconcile();
		const stdOk = writeTranscript("std-ok.jsonl", fullReads("Standards"), axisReport("Standards"));
		interface MutableRecord {
			type?: string;
			message: {
				role?: string;
				stopReason?: string;
				toolName?: string;
				toolCallId?: string;
				isError?: boolean;
				details?: Record<string, unknown>;
				content: unknown;
			};
		}
		const records = readFileSync(stdOk, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as MutableRecord);
		const mustRec = (rec: MutableRecord | undefined): MutableRecord => {
			assert.ok(rec);
			return rec;
		};
		const contentArr = (rec: MutableRecord | undefined): Record<string, unknown>[] => {
			const r = mustRec(rec);
			assert.ok(Array.isArray(r.message.content));
			return r.message.content as Record<string, unknown>[];
		};
		const firstPart = (rec: MutableRecord | undefined): Record<string, unknown> => {
			const part = contentArr(rec)[0];
			assert.ok(part);
			return part;
		};
		const firstArgs = (rec: MutableRecord | undefined): Record<string, unknown> => {
			const args = firstPart(rec).arguments as Record<string, unknown> | undefined;
			assert.ok(args);
			return args;
		};

		// Invalid axis
		reject(stdOk, /invalid axis/, "Other");

		// Pre-call result replay guard (#196): a toolResult seen BEFORE its toolCall cannot be replayed after the call
		const preCallReplay = [structuredClone(records[1]), ...structuredClone(records)];
		reject(saveTranscript("pre-call-replay.jsonl", preCallReplay), /missing required Standards reads/);

		// Non-array content in assistant report (#196): string content accepted, non-string/non-array rejected
		const stringReport = structuredClone(records);
		mustRec(stringReport.at(-1)).message.content = axisReport("Standards");
		assert.equal(
			run(
				"reconcile",
				receipt.directory,
				receipt.sha256,
				"Standards",
				saveTranscript("string-report.jsonl", stringReport),
			).status,
			0,
		);
		const nullContentReport = structuredClone(records);
		mustRec(nullContentReport.at(-1)).message.content = null;
		reject(saveTranscript("null-content-report.jsonl", nullContentReport), /missing final Standards report/);

		// Non-array content in toolResult (#196)
		const nonArrayResult = structuredClone(records);
		mustRec(nonArrayResult[1]).message.content = readFileSync(
			join(receipt.directory, manifest.required.Standards[0] ?? ""),
			"utf8",
		);
		reject(saveTranscript("non-array-result.jsonl", nonArrayResult), /missing required Standards reads/);

		// Unresolvable path in read call hits realpathSync catch branch
		const missingReadPath = structuredClone(records.slice(0, 2));
		firstPart(missingReadPath[0]).id = "ghost";
		firstArgs(missingReadPath[0]).path = join(root, "does-not-exist");
		mustRec(missingReadPath[1]).message.toolCallId = "ghost";
		assert.equal(
			run(
				"reconcile",
				receipt.directory,
				receipt.sha256,
				"Standards",
				saveTranscript("ghost-read.jsonl", [...missingReadPath, ...records]),
			).status,
			0,
		);

		// Missing arguments object on toolCall
		const missingArgs = structuredClone(records);
		delete firstPart(missingArgs[0]).arguments;
		reject(saveTranscript("missing-args.jsonl", missingArgs), /missing required Standards reads/);

		// Body tampering, LF, block splitting, tool name, truncation, offset/limit
		for (const body of ["", "unrelated"]) {
			const changed = structuredClone(records);
			firstPart(changed[1]).text = body;
			reject(saveTranscript(`body-${body}.jsonl`, changed), /missing required Standards reads/);
		}
		const missingFinalLf = structuredClone(records);
		firstPart(missingFinalLf[1]).text = String(firstPart(missingFinalLf[1]).text).slice(0, -1);
		reject(saveTranscript("missing-final-lf.jsonl", missingFinalLf), /missing required Standards reads/);
		const joinedBlocks = structuredClone(records);
		const pageText = String(firstPart(joinedBlocks[1]).text);
		mustRec(joinedBlocks[1]).message.content = [
			{ type: "text", text: pageText.slice(0, -1) },
			{ type: "text", text: "" },
		];
		reject(saveTranscript("two-text-blocks.jsonl", joinedBlocks), /missing required Standards reads/);
		const nonTextBlock = structuredClone(records);
		firstPart(nonTextBlock[1]).type = "other";
		reject(saveTranscript("non-text-block.jsonl", nonTextBlock), /missing required Standards reads/);
		const wrongToolName = structuredClone(records);
		mustRec(wrongToolName[1]).message.toolName = "other";
		reject(saveTranscript("wrong-result-tool.jsonl", wrongToolName), /missing required Standards reads/);
		const exactTruncated = structuredClone(records);
		mustRec(exactTruncated[1]).message.details = { truncation: { truncated: true } };
		reject(saveTranscript("exact-truncated.jsonl", exactTruncated), /missing required Standards reads/);
		for (const [key, value] of [
			["offset", 2],
			["limit", 1],
			["limit", 0],
			["limit", "2000"],
			["limit", 2000.5],
		] as const) {
			const bounded = structuredClone(records);
			firstArgs(bounded[0])[key] = value;
			reject(saveTranscript(`bounded-${key}-${value}.jsonl`, bounded), /missing required Standards reads/);
		}

		// Recovery after incomplete read
		const incomplete = structuredClone(records.slice(0, 2));
		firstPart(incomplete[0]).id = "incomplete";
		firstArgs(incomplete[0]).limit = 0;
		mustRec(incomplete[1]).message.toolCallId = "incomplete";
		firstPart(incomplete[1]).text = "";
		mustRec(incomplete[1]).message.details = { truncation: { truncated: true } };
		assert.equal(
			run(
				"reconcile",
				receipt.directory,
				receipt.sha256,
				"Standards",
				saveTranscript("zero-then-whole.jsonl", [...incomplete, ...records]),
			).status,
			0,
		);

		// Missing stopReason, trailing user, report with call, replayed result after report
		const noStop = structuredClone(records);
		delete mustRec(noStop.at(-1)).message.stopReason;
		reject(saveTranscript("no-stop.jsonl", noStop), /missing final Standards report/);
		reject(
			saveTranscript("trailing-user.jsonl", [
				...records,
				{ type: "message", message: { role: "user", content: "steer" } },
			]),
			/missing final Standards report/,
		);
		const reportWithCall = structuredClone(records);
		contentArr(reportWithCall.at(-1)).push({ type: "toolCall", name: "read", id: "late", arguments: {} });
		reject(saveTranscript("report-with-call.jsonl", reportWithCall), /missing final Standards report/);
		reject(saveTranscript("replayed-result.jsonl", [...records, records[1]]), /missing final Standards report/);

		// Call ID reuse and missing / non-string / empty IDs
		const missingIds = structuredClone(records);
		delete firstPart(missingIds[0]).id;
		delete mustRec(missingIds[1]).message.toolCallId;
		reject(saveTranscript("missing-call-ids.jsonl", missingIds), /missing required Standards reads/);
		for (const badId of ["", 123]) {
			const badIdRecs = structuredClone(records);
			firstPart(badIdRecs[0]).id = badId;
			(mustRec(badIdRecs[1]).message as Record<string, unknown>).toolCallId = badId;
			reject(saveTranscript(`bad-call-id-${String(badId)}.jsonl`, badIdRecs), /missing required Standards reads/);
		}
		const pendingReuse = structuredClone(records);
		const secondPending = structuredClone(mustRec(pendingReuse[0]));
		firstArgs(secondPending).path = join(root, "not-required");
		pendingReuse.splice(1, 0, secondPending);
		reject(saveTranscript("pending-reuse.jsonl", pendingReuse), /missing required Standards reads/);
		const reused = structuredClone(records);
		const firstId = String(firstPart(reused[0]).id);
		firstPart(reused[2]).id = firstId;
		mustRec(reused[3]).message.toolCallId = firstId;
		reject(saveTranscript("reused-call.jsonl", reused), /missing required Standards reads/);
		const nonRead = structuredClone(records);
		firstPart(nonRead[0]).name = "other";
		reject(saveTranscript("non-read-call.jsonl", nonRead), /missing required Standards reads/);
		const failedThenReplay = structuredClone(records);
		mustRec(failedThenReplay[1]).message.isError = true;
		const replayedSuccess = structuredClone(mustRec(failedThenReplay[1]));
		replayedSuccess.message.isError = false;
		failedThenReplay.splice(2, 0, replayedSuccess);
		reject(saveTranscript("failed-then-replay.jsonl", failedThenReplay), /missing required Standards reads/);

		// Missing required page & error read & fabricated continuations
		reject(
			writeTranscript("missing.jsonl", fullReads("Standards").slice(0, -1), axisReport("Standards")),
			/missing required Standards reads/,
		);
		const errorReads = fullReads("Standards");
		assert.ok(errorReads[0]);
		errorReads[0].isError = true;
		reject(writeTranscript("err.jsonl", errorReads, axisReport("Standards")), /missing required Standards reads/);
		const truncReads = fullReads("Standards");
		assert.ok(truncReads[0]);
		truncReads[0] = {
			path: truncReads[0].path,
			limit: 500,
			truncated: true,
			text: "part 1\n[Showing lines 1-50 of 600 (50KB limit). Use offset=51 to continue.]",
		};
		reject(
			writeTranscript("trunc-fail.jsonl", truncReads, axisReport("Standards")),
			/missing required Standards reads/,
		);
		truncReads.push({ path: truncReads[0].path, offset: 51, truncated: false, text: "part 2" });
		reject(
			writeTranscript("trunc-pass.jsonl", truncReads, axisReport("Standards")),
			/missing required Standards reads/,
		);

		// Aborted / length stopReason
		for (const stopReason of ["aborted", "length"]) {
			const preReadPath = join(root, `preread-${stopReason}.jsonl`);
			const lines = [
				JSON.stringify({
					type: "message",
					message: {
						role: "assistant",
						content: [
							{ type: "text", text: axisReport("Standards") },
							...manifest.required.Standards.map((page, i) => ({
								type: "toolCall",
								name: "read",
								id: `c${i}`,
								arguments: { path: join(receipt.directory, page) },
							})),
						],
					},
				}),
				...manifest.required.Standards.map((page, i) =>
					JSON.stringify({
						type: "message",
						message: {
							role: "toolResult",
							toolName: "read",
							toolCallId: `c${i}`,
							isError: false,
							content: [{ type: "text", text: readFileSync(join(receipt.directory, page), "utf8") }],
						},
					}),
				),
				JSON.stringify({
					type: "message",
					message: { role: "assistant", stopReason, content: [{ type: "text", text: axisReport("Standards") }] },
				}),
			];
			writeFileSync(preReadPath, `${lines.join("\n")}\n`);
			reject(preReadPath, /missing final Standards report/);
		}
		assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
	});

	test("enforces strict validateReport skeletons, wrong bases/mode, indented duplicate headers, critic ledger, and template mode", () => {
		const { receipt, writeTranscript, fullReads, axisReport, criticReport, reject, run, anchor } = setupReconcile();
		const otherSha = "f".repeat(40);

		// Explicit template mode checks (#202)
		const legacy2Line = [
			"Axis: Standards",
			`Reviewed HEAD: ${receipt.head}`,
			"Checked:",
			"- rule 1 -- code:1 -- ok",
			"Findings:",
			"None.",
		].join("\n");
		reject(
			writeTranscript("legacy-2line.jsonl", fullReads("Standards"), legacy2Line),
			/uses legacy 2-line template; expected bundle-v3 template/,
		);
		const stdOk = writeTranscript("std-ok.jsonl", fullReads("Standards"), axisReport("Standards"));
		const badTpl = run("reconcile", "--template", "legacy-v2", receipt.directory, receipt.sha256, "Standards", stdOk);
		assert.notEqual(badTpl.status, 0);
		assert.match(badTpl.stderr, /unsupported template mode: legacy-v2/);
		assert.throws(
			() => validateReport("Standards", readManifest(receipt), axisReport("Standards"), "legacy-v2"),
			/unsupported template mode/,
		);

		// Missing headers, wrong Mode, wrong Original base, wrong Review base, wrong HEAD (#197)
		reject(
			writeTranscript("too-short.jsonl", fullReads("Standards"), "Axis: Standards\nMode: whole"),
			/missing required headers/,
		);
		reject(
			writeTranscript("wrong-mode.jsonl", fullReads("Standards"), axisReport("Standards", { mode: "corrective" })),
			/Mode:/,
		);
		reject(
			writeTranscript("wrong-orig.jsonl", fullReads("Standards"), axisReport("Standards", { base: otherSha })),
			/Original base:/,
		);
		reject(
			writeTranscript("wrong-rev.jsonl", fullReads("Standards"), axisReport("Standards", { reviewBase: otherSha })),
			/Review base:/,
		);
		reject(
			writeTranscript(
				"short-head.jsonl",
				fullReads("Standards"),
				axisReport("Standards", { head: receipt.head.slice(0, 12) }),
			),
			/Reviewed HEAD:/,
		);

		// Duplicate header (including indented duplicate header, #197)
		reject(
			writeTranscript(
				"dup-head.jsonl",
				fullReads("Standards"),
				`${axisReport("Standards")}\nReviewed HEAD: ${"0".repeat(40)}`,
			),
			/duplicate header/,
		);
		reject(
			writeTranscript(
				"indented-dup-head.jsonl",
				fullReads("Standards"),
				`${axisReport("Standards")}\n  Reviewed HEAD: ${"0".repeat(40)}`,
			),
			/duplicate header/,
		);

		// Inline Findings: None. and missing Findings: body
		reject(
			writeTranscript(
				"inline-none.jsonl",
				fullReads("Standards"),
				axisReport("Standards", { findingsHeader: "Findings: None.", findings: [] }),
			),
			/standalone Findings:/,
		);
		reject(
			writeTranscript("empty-findings.jsonl", fullReads("Standards"), axisReport("Standards", { findings: [] })),
			/missing Findings: body/,
		);

		// Strict Checked: entries (#197)
		reject(
			writeTranscript("empty-checked.jsonl", fullReads("Standards"), axisReport("Standards", { checked: [] })),
			/missing Checked: entries/,
		);
		reject(
			writeTranscript(
				"loose-checked.jsonl",
				fullReads("Standards"),
				axisReport("Standards", { checked: ["- anything"] }),
			),
			/malformed Checked: entries/,
		);
		reject(
			writeTranscript(
				"no-spec-on-standards.jsonl",
				fullReads("Standards"),
				axisReport("Standards", { checked: ["- No spec available."] }),
			),
			/malformed Checked: entries/,
		);

		// Strict Findings: entries (#197)
		reject(
			writeTranscript(
				"loose-finding.jsonl",
				fullReads("Standards"),
				axisReport("Standards", { findings: ["[hard] x"] }),
			),
			/malformed Findings: entries/,
		);

		// Critic strict validation (#197): missing binding, wrong mode/bases, missing read ledger, binding after verdict, contradiction, loose finding
		reject(
			writeTranscript("critic-no-bind.jsonl", fullReads("critic"), "No findings."),
			/mismatched round binding/,
			"critic",
		);
		reject(
			writeTranscript(
				"critic-wrong-mode.jsonl",
				fullReads("critic"),
				criticReport("No findings.", { mode: "corrective" }),
			),
			/mismatched round binding/,
			"critic",
		);
		reject(
			writeTranscript("critic-wrong-base.jsonl", fullReads("critic"), criticReport("No findings.", { base: otherSha })),
			/mismatched round binding/,
			"critic",
		);
		reject(
			writeTranscript(
				"critic-wrong-rbase.jsonl",
				fullReads("critic"),
				criticReport("No findings.", { reviewBase: otherSha }),
			),
			/mismatched round binding/,
			"critic",
		);
		reject(
			writeTranscript(
				"critic-no-ledger.jsonl",
				fullReads("critic"),
				`Mode: ${receipt.mode}; Original base: ${receipt.base}; Review base: ${receipt.reviewBase}; HEAD: ${receipt.head}\nNo findings.`,
			),
			/missing portable-evidence read ledger/,
			"critic",
		);
		reject(
			writeTranscript(
				"critic-after-verdict.jsonl",
				fullReads("critic"),
				`No findings.\nMode: ${receipt.mode}; Original base: ${receipt.base}; Review base: ${receipt.reviewBase}; HEAD: ${receipt.head}`,
			),
			/must be the first non-empty line/,
			"critic",
		);
		reject(
			writeTranscript("critic-leading-prose.jsonl", fullReads("critic"), `Preface\n${criticReport()}`),
			/must be the first non-empty line/,
			"critic",
		);
		reject(
			writeTranscript(
				"critic-trailing-after-none.jsonl",
				fullReads("critic"),
				`${criticReport()}\nExtra trailing note`,
			),
			/trailing content after No findings/,
			"critic",
		);
		reject(
			writeTranscript("critic-contra.jsonl", fullReads("critic"), `${criticReport()}\n[high] code:1 -- contradiction`),
			/both No findings\. and findings/,
			"critic",
		);
		reject(
			writeTranscript("critic-loose-finding.jsonl", fullReads("critic"), criticReport("[high] x")),
			/missing findings or No findings/,
			"critic",
		);

		// Direct reconcile call works cleanly
		const direct = reconcile(receipt.directory, receipt.sha256, "Standards", stdOk, "bundle-v3");
		assert.equal(direct.ok, true);
		assert.equal(run("cleanup", anchor, receipt.directory, receipt.cleanupReceipt).status, 0);
	});
});

test("evidence bytes ignore hostile Git environment and diff configuration", () => {
	const { repo, git, invoke, anchor } = fixture();
	const lines = Array.from({ length: 60 }, (_, i) => `line ${i}\n`);
	const base = commitFile(repo, git, "text", lines.join(""), "base");
	writeFileSync(join(repo, "caf\u00e9.txt"), "one\n");
	writeFileSync(join(repo, "a-first.txt"), "one\n");
	lines[10] = "changed\n";
	lines[50] = "also changed\n";
	writeFileSync(join(repo, "text"), lines.join(""));
	git("add", ".");
	git("commit", "-qm", "change");
	const kinds = ["diff", "context", "inventory"];
	const capture = (vars: Record<string, string | undefined>) => {
		const prepared = invoke({ PI_SESSION_ID: rootSession, ...vars }, "prepare", "--version", "4", repo, base, anchor);
		assert.equal(prepared.status, 0, prepared.stderr);
		const receipt = JSON.parse(prepared.stdout) as PrepareReceipt;
		return kinds.map((kind) => readArtifact(receipt, kind).contents);
	};
	const clean = capture({});
	assert.match(clean[0] ?? "", /^diff --git a\/text b\/text$/m);
	git("config", "diff.noprefix", "true");
	git("config", "diff.mnemonicPrefix", "true");
	git("config", "core.quotepath", "false");
	git("config", "diff.suppressBlankEmpty", "true");
	git("config", "diff.orderFile", join(repo, "order"));
	writeFileSync(join(repo, "order"), "text\n");
	git("config", "diff.context", "0");
	git("config", "diff.interHunkContext", "200");
	assert.deepEqual(capture({ GIT_DIFF_OPTS: "-u0", GIT_EXTERNAL_DIFF: "false", GIT_PAGER: "false" }), clean);
});
