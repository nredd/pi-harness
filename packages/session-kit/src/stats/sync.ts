import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream, type Stats } from "node:fs";
import { access, cp, lstat, mkdir, readdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { HARNESSES, type Harness } from "./load.ts";
import type { RefusalCode } from "./snapshot.ts";
import {
	acquireLock,
	type HeldLock,
	hasErrnoCode,
	lstatIfPresent,
	releaseLock,
	SYNC_ERROR_PREFIX,
	type SyncLockOps,
	UUID_RE,
} from "./sync-lock.ts";

/** The refusal codes an export can report (every code except `cleanRecovery`'s `recovery-` ones). */
export type ExportRefusalCode = Exclude<RefusalCode, `recovery-${string}`>;

export { SYNC_ERROR_PREFIX };

/** The classes of corroborated local Git failure, the one list `gitDiagnostic`, `GIT_FAILURE_RE` and the scheduler share. */
export const GIT_ERROR_CLASSES = [
	"git-index-locked",
	"git-permission-denied",
	"git-not-repository",
	"git-error",
] as const;
export type GitErrorClass = (typeof GIT_ERROR_CLASSES)[number];
const gitTag = (errorClass: GitErrorClass): string => `[${errorClass}]`;

/** The harness-root variables a scheduled run records and an export must never inherit. */
export const HARNESS_ROOT_ENV_KEYS = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_DATA_HOME", "OPENCODE_DB"] as const;

/** Every retry class an exporter can report on the wire. */
export const REFUSAL_RETRY_POLICIES = ["never-until-changed", "after-time"] as const;
export type RefusalRetryPolicy = (typeof REFUSAL_RETRY_POLICIES)[number];

const REFUSAL_PREFIX = "pi-stats-refusal: ";

/** Fixed exporter refusal hints; raw exporter diagnostics are never forwarded. */
export const EXPORT_REFUSAL_HINTS: Readonly<Record<ExportRefusalCode, string>> = {
	"history-unreadable": "published history or its manifest is unreadable",
	"history-over-budget": "published history exceeds the exporter budget",
	"manifest-retired-format": "the published manifest uses a retired format",
	"manifest-missing": "the published outbox manifest is missing",
	"harness-set-narrowed": "the selected harness set omits published history",
	"harness-set-unknown": "the published harness set is unknown",
	"watermark-ahead": "the published watermark is ahead of this clock",
	"export-state-invalid": "export state or outbox bookkeeping is invalid",
};

/** This kit's retry class for a code: what it emits, and the fallback for a legacy code-only trailer (#1494). */
export function refusalRetryPolicy(code: RefusalCode): RefusalRetryPolicy {
	return code === "watermark-ahead" ? "after-time" : "never-until-changed";
}

/** The fixed final stderr line of a refused export or cleanup: its code plus the exporter-owned retry class (#1494). */
export const refusalTrailer = (code: RefusalCode): string =>
	`${REFUSAL_PREFIX}${JSON.stringify({ code, retry: refusalRetryPolicy(code) })}`;

/**
 * The one fixed message for an export refusal; `classifySyncStderr` matches it exactly. The exporter's retry class
 * is carried only when it differs from this kit's policy for the code, so the common message is unchanged.
 */
export const refusalMessage = (code: ExportRefusalCode, retry: RefusalRetryPolicy = refusalRetryPolicy(code)): string =>
	`Export refused (${code}${retry === refusalRetryPolicy(code) ? "" : `, retry ${retry}`}): ${EXPORT_REFUSAL_HINTS[code]}; state retained [export-refused]`;

/** The message for a failed subprocess: only a corroborated, fixed Git diagnostic is ever appended. */
export const failureMessage = (label: string, code: number | null, diagnostic = ""): string =>
	`${label} failed (${code}); state retained${diagnostic ? `; ${diagnostic}` : ""}`;

/** A `failureMessage` for a Git command that carries a corroborated diagnostic class. */
export const GIT_FAILURE_RE = new RegExp(
	`^git [a-z-]+ failed \\((?:\\d+|null)\\); state retained; [^\\r\\n]+ \\[(${GIT_ERROR_CLASSES.join("|")})\\]$`,
);

/** Agent directory a sync runs against: `PI_USAGE_AGENT_DIR`, then `PI_CODING_AGENT_DIR`, then `<home>/.pi/agent`. */
export const resolveSyncAgentDir = (env: NodeJS.ProcessEnv, home: string): string =>
	resolve(env.PI_USAGE_AGENT_DIR || env.PI_CODING_AGENT_DIR || join(home, ".pi/agent"));

/** Local state directory of one agent directory (export state, bookkeeping, sync outbox). */
export const syncStateDir = (agentDir: string): string => join(agentDir, "pi-session-kit");

/** The outbox `sync` exports into and publishes from. */
export const syncOutboxDir = (agentDir: string): string => join(syncStateDir(agentDir), "sync-outbox");

export class RefusedExport extends Error {
	readonly code: ExportRefusalCode;
	readonly retry: RefusalRetryPolicy;
	/** `retry` is the exporter's own class from the wire; absent (legacy trailer), this kit's policy applies. */
	constructor(code: ExportRefusalCode, retry: RefusalRetryPolicy = refusalRetryPolicy(code)) {
		super(refusalMessage(code, retry));
		this.name = "RefusedExport";
		this.code = code;
		this.retry = retry;
	}
}

export interface SyncOptions {
	args?: readonly string[];
	env?: NodeJS.ProcessEnv;
	homeDir?: string;
	stderr?: (text: string) => void;
	lockOps?: Partial<SyncLockOps>;
	/**
	 * Exporter/importer entrypoint run as a bounded subprocess when `PI_USAGE_EXPORTER` is unset. Defaults to
	 * this module's own file, which is the standalone bundle `dist/pi-stats-export.mjs` when shipped.
	 */
	entry?: string;
}

export interface SyncResult {
	machineId: string;
	checkout: string;
	imported: unknown;
}

interface RunOptions {
	cwd?: string;
	network?: boolean;
	allowFailure?: boolean;
}

interface RunResult {
	code: number | null;
	output: string;
	diagnostic: string;
}

/** Network budget and per-command deadline for one sync, in milliseconds (`PI_USAGE_DEADLINE_MS` may only lower it). */
export const SYNC_DEADLINE_MS = 60_000;
/** Combined stdout/stderr cap for one subprocess, in bytes; exceeding it kills the process group. */
export const SYNC_OUTPUT_LIMIT_BYTES = 1_048_576;

/** A `git config --get` result that means "not set here": exit 1, or set to an empty value. */
const isUnsetOrEmpty = (result: RunResult): boolean =>
	result.code === 1 || (result.code === 0 && !result.output.trim());

/** An exporter that rejected its arguments with its `usage:` text (as opposed to failing for another reason). */
class ExportUsageError extends Error {}

const SHARD_NAME_RE = /^\d{4}-(?:0[1-9]|1[0-2])-[a-f0-9]{64}\.json(?:\.gz)?$/;
const DATA_PATH_RE = /^machines\/[0-9a-f-]{36}\/(?:manifest\.json|\d{4}-\d{2}-[a-f0-9]{64}\.json(?:\.gz)?)$/i;
const USAGE_REFSPEC = "+refs/heads/pi-usage:refs/remotes/origin/pi-usage";
const SCAN_REASONS = new Set(["invalid-record", "read-directory", "read-file", "write-cache", "cached-invalid-record"]);
const BIDI_OR_LINE_RE = /[\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/;
// Includes U+2028/U+2029: JSON.parse turns an escaped separator back into a raw one.
const SANITIZE_SCAN_RE = /[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;
const STRIPPED_EXPORTER_ENV = [...HARNESS_ROOT_ENV_KEYS, "PI_CODING_AGENT_SESSION_DIR"];
/** Git variables that would redirect or re-identify a command run against another repository. */
export const STRIPPED_GIT_ENV = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_COMMON_DIR",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_NAMESPACE",
	"GIT_PREFIX",
	"GIT_AUTHOR_NAME",
	"GIT_AUTHOR_EMAIL",
	"GIT_COMMITTER_NAME",
	"GIT_COMMITTER_EMAIL",
	"EMAIL",
];
const ROOT_FLAGS = new Map<string, Harness>([
	["--claude-dir", "claude"],
	["--codex-dir", "codex"],
	["--opencode-db", "opencode"],
]);

/** Whether `value` contains C0/C1 controls, line separators or Unicode bidi controls. */
export function hasPathControls(value: string): boolean {
	for (const character of value) {
		const code = character.charCodeAt(0);
		if (code < 32 || (code >= 127 && code <= 159) || BIDI_OR_LINE_RE.test(character)) return true;
	}
	return false;
}

/** A refusal reported by the exporter: its code and the retry class a caller honours. */
export interface ParsedRefusal {
	readonly code: ExportRefusalCode;
	readonly retry: RefusalRetryPolicy;
}

const JSON_STRING = String.raw`"(?:[^"\\\u0000-\u001f]|\\.)*"`;
const JSON_MEMBER = `(${JSON_STRING})\\s*:\\s*${JSON_STRING}`;
const FLAT_STRING_OBJECT_RE = new RegExp(`^[ \\t]*\\{\\s*(?:${JSON_MEMBER}\\s*(?:,\\s*${JSON_MEMBER}\\s*)*)?\\}$`);
const JSON_MEMBER_KEY_RE = new RegExp(JSON_MEMBER, "g");

/** Whether a flat all-string JSON object text repeats a member name (`JSON.parse` would keep only the last). */
function hasDuplicateMember(text: string): boolean {
	const seen = new Set<string>();
	for (const match of text.matchAll(JSON_MEMBER_KEY_RE)) {
		const key = JSON.parse(match[1] as string) as string;
		if (seen.has(key)) return true;
		seen.add(key);
	}
	return false;
}

/**
 * Parse only a complete final `pi-stats-refusal: {"code":"...","retry":"..."}` line from an exit-1 exporter run.
 * The exporter owns `retry`: a validated wire value is returned as is. A legacy code-only line falls back to this
 * kit's policy for the code. An unknown code or retry value, an extra or duplicate member, or any non-string
 * member is unclassified (`undefined`).
 */
export function parseRefusalTrailer(stderr: string, status: number | null): ParsedRefusal | undefined {
	if (status !== 1) return undefined;
	const lines = stderr
		.split("\n")
		.map((line) => line.trimEnd())
		.filter(Boolean);
	if (lines.filter((line) => line.startsWith(REFUSAL_PREFIX.trimEnd())).length !== 1) return undefined;
	// The one required trailer ensures `lines` is nonempty.
	const last = lines[lines.length - 1] as string;
	if (!last.startsWith(REFUSAL_PREFIX)) return undefined;
	const text = last.slice(REFUSAL_PREFIX.length);
	try {
		if (!FLAT_STRING_OBJECT_RE.test(text) || hasDuplicateMember(text)) return undefined;
		const record = JSON.parse(text) as Record<string, string>;
		const keys = Object.keys(record);
		if (!keys.every((key) => key === "code" || key === "retry")) return undefined;
		const { code, retry } = record;
		if (typeof code !== "string" || !Object.hasOwn(EXPORT_REFUSAL_HINTS, code)) return undefined;
		if (retry === undefined)
			return { code: code as ExportRefusalCode, retry: refusalRetryPolicy(code as ExportRefusalCode) };
		return (REFUSAL_RETRY_POLICIES as readonly string[]).includes(retry)
			? { code: code as ExportRefusalCode, retry: retry as RefusalRetryPolicy }
			: undefined;
	} catch {
		return undefined;
	}
}

/** Forward only the exporter's bounded `pi-stats-scan:` protocol, never arbitrary stderr. */
export function forwardScanDiagnostics(
	stderr: string,
	write: (line: string) => void = (line) => {
		process.stderr.write(line);
	},
): number {
	const prefix = "pi-stats-scan: ";
	let count = 0;
	for (const line of stderr.split(/\r?\n/)) {
		if (count === 20) break;
		if (!line.startsWith(prefix)) continue;
		try {
			const value: unknown = JSON.parse(line.slice(prefix.length));
			if (!value || typeof value !== "object" || Array.isArray(value)) continue;
			const record = value as Record<string, unknown>;
			if (
				Object.keys(record).sort().join(",") !== "line,path,reason" ||
				typeof record.path !== "string" ||
				!record.path ||
				record.path.length > 1024 ||
				typeof record.line !== "number" ||
				!Number.isSafeInteger(record.line) ||
				record.line < 0 ||
				typeof record.reason !== "string" ||
				!SCAN_REASONS.has(record.reason)
			) {
				continue;
			}
			const path = record.path.replace(SANITIZE_SCAN_RE, "\ufffd");
			write(`${prefix}${JSON.stringify({ path, line: record.line, reason: record.reason })}\n`);
			count++;
		} catch {
			// Unrecognized output is not a diagnostic.
		}
	}
	return count;
}

async function exists(path: string): Promise<boolean> {
	return (await lstatIfPresent(path)) !== undefined;
}

/** Resolve existing ancestors too, so symlink aliases cannot bypass isolation checks. */
async function canonical(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch (error) {
		if (!hasErrnoCode(error, "ENOENT")) throw error;
		return join(await canonical(dirname(path)), basename(path));
	}
}

function contains(parent: string, child: string): boolean {
	const rel = relative(parent, child);
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** Validate the shared exporter/importer write root before creating locks or running export/import. */
export async function checkWriteTree(path: string, readDir: typeof readdir = readdir): Promise<void> {
	const info = await lstatIfPresent(path);
	if (!info) return;
	if (info.isSymbolicLink()) throw new Error("Agent state contains a symlink; refusing writes");
	if (info.isDirectory()) {
		let entries: string[];
		try {
			entries = await readDir(path);
		} catch (error) {
			if (hasErrnoCode(error, "ENOENT")) return;
			throw error;
		}
		for (const entry of entries) await checkWriteTree(join(path, entry), readDir);
	} else if (!info.isFile()) {
		throw new Error("Agent state contains a non-regular file; refusing writes");
	}
}

/** Validate the explicit exporter selection/root flags (never `--replace-harnesses` or inherited roots) and return them. */
export async function parseSyncArgs(args: readonly string[]): Promise<string[]> {
	const flags = new Map<string, string>();
	for (let index = 0; index < args.length; index += 2) {
		const flag = args[index];
		const value = args[index + 1];
		if (!flag || flags.has(flag) || !value || (flag !== "--harness" && !ROOT_FLAGS.has(flag))) {
			throw new Error("Invalid usage export arguments; state retained");
		}
		flags.set(flag, value);
	}
	const harnessValue = flags.get("--harness");
	const selected = harnessValue ? harnessValue.split(",") : ["pi"];
	if (new Set(selected).size !== selected.length || selected.some((name) => !HARNESSES.includes(name as Harness))) {
		throw new Error("Invalid usage harness selection; state retained");
	}
	for (const [flag, name] of ROOT_FLAGS) {
		const path = flags.get(flag);
		if (path === undefined) continue;
		if (!selected.includes(name) || !isAbsolute(path) || hasPathControls(path)) {
			throw new Error("Invalid usage root arguments; state retained");
		}
		let info: Stats | undefined;
		try {
			info = await lstatIfPresent(resolve(path));
		} catch {
			throw new Error("Cannot inspect usage root; state retained");
		}
		if (info?.isSymbolicLink()) throw new Error("Unsafe usage root; state retained");
	}
	return [...args];
}

function parseReply(output: string, operation: string): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(output);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error("not an object");
		}
		return parsed as Record<string, unknown>;
	} catch {
		throw new Error(`${operation} returned invalid JSON; state retained`);
	}
}

async function snapshotFiles(path: string): Promise<Set<string>> {
	if (!(await lstat(path)).isDirectory()) throw new Error("Snapshot directory is not a regular directory");
	const entries = await readdir(path, { withFileTypes: true });
	if (entries.some((entry) => !entry.isFile() || (entry.name !== "manifest.json" && !SHARD_NAME_RE.test(entry.name)))) {
		throw new Error("Snapshot contains an unexpected file or link");
	}
	return new Set(entries.map(({ name }) => name));
}

/** Verify the publication allowlist and referenced shard bytes before mutating the Git checkout. */
export async function verifyPublicationFiles(snapshot: string, machineId: string): Promise<Set<string>> {
	const files = await snapshotFiles(snapshot);
	if (!files.has("manifest.json")) throw new Error("Snapshot manifest missing");
	const manifest = parseReply(await readFile(join(snapshot, "manifest.json"), "utf8"), "Manifest");
	if (
		(manifest.version !== 1 && manifest.version !== 2 && manifest.version !== 3) ||
		manifest.machineId !== machineId ||
		!Array.isArray(manifest.shards)
	) {
		throw new Error("Invalid snapshot manifest");
	}
	const keep = new Set<string>();
	for (const ref of manifest.shards) {
		if (
			!ref ||
			typeof ref !== "object" ||
			typeof ref.file !== "string" ||
			typeof ref.month !== "string" ||
			typeof ref.sha256 !== "string" ||
			!SHARD_NAME_RE.test(ref.file) ||
			ref.file !== `${ref.month}-${ref.sha256}.json${manifest.version === 3 ? ".gz" : ""}` ||
			!files.has(ref.file) ||
			keep.has(ref.file) ||
			typeof ref.bytes !== "number" ||
			!Number.isSafeInteger(ref.bytes) ||
			ref.bytes < 0
		) {
			throw new Error("Invalid snapshot shard reference");
		}
		const path = join(snapshot, ref.file);
		if ((await lstat(path)).size !== ref.bytes) throw new Error("Snapshot shard size mismatch");
		const hash = createHash("sha256");
		for await (const chunk of createReadStream(path)) hash.update(chunk);
		if (hash.digest("hex") !== ref.sha256) throw new Error("Snapshot shard digest mismatch");
		keep.add(ref.file);
	}
	// Write the manifest last, after its shards have been copied.
	keep.add("manifest.json");
	return keep;
}

/** Corroborate local Git failures with filesystem checks; never echo untrusted Git stderr. */
export async function gitDiagnostic(
	stderr: string,
	args: readonly string[],
	code: number | null,
	usageIndex: string,
): Promise<string> {
	const first = (stderr.split(/\r?\n/, 1)[0] as string).replace(/\.$/, "");
	if (args[0] === "add" && code === 128 && usageIndex) {
		const prefix = `fatal: Unable to create '${usageIndex}.lock': `;
		if (first === `${prefix}File exists`) {
			try {
				const info = await lstat(`${usageIndex}.lock`);
				if (info.isFile() && !info.isSymbolicLink()) {
					return `fatal: Unable to create '<redacted>/index.lock': File exists; inspect owner before manual recovery, never auto-remove ${gitTag("git-index-locked")}`;
				}
			} catch {
				// Disappearing or inaccessible lock is not evidence of an abandoned local lock.
			}
		}
		for (const [reason, errno] of [
			["Permission denied", "EACCES"],
			["Operation not permitted", "EPERM"],
			["Read-only file system", "EROFS"],
		] as const) {
			if (first !== `${prefix}${reason}`) continue;
			try {
				await access(dirname(usageIndex), constants.W_OK);
			} catch (error) {
				if (hasErrnoCode(error, errno)) {
					return `Git cannot create its local index lock: filesystem permission denied (details redacted) ${gitTag("git-permission-denied")}`;
				}
			}
		}
	}
	if (
		args[0] === "rev-parse" &&
		code === 128 &&
		/^fatal: not a git repository(?: \(or any of the parent directories\): \.git| \(or any parent up to mount point [^\r\n]+\))?$/.test(
			first,
		)
	) {
		return `fatal: not a git repository (path redacted) ${gitTag("git-not-repository")}`;
	}
	return `unrecognized Git diagnostic withheld ${gitTag("git-error")}`;
}

type Run = (command: string, args: string[], options?: RunOptions) => Promise<RunResult>;
type Git = (args: string[], options?: RunOptions) => Promise<RunResult>;

/** State one sync run threads through its steps. `networkLeft`, `usageIndex` and `commitIdentity` are updated in place. */
interface SyncContext {
	env: NodeJS.ProcessEnv;
	stderr: (text: string) => void;
	exporter: string;
	agentDir: string;
	state: string;
	outbox: string;
	checkout: string;
	networkLeft: number;
	usageIndex: string;
	commitIdentity: Record<string, string>;
}

/** Build the bounded subprocess runner: process-group kill on the 60s deadline or 1 MiB cap, scrubbed child env. */
function createRunner(ctx: SyncContext): Run {
	const { env, stderr, exporter } = ctx;
	return async (command, args, { cwd, network = false, allowFailure = false } = {}) => {
		const timeout = network ? Math.floor(ctx.networkLeft) : SYNC_DEADLINE_MS;
		if (timeout <= 0) throw new Error("60s network budget exhausted; outbox retained");
		const start = performance.now();
		const chunks: Buffer[] = [];
		const diagnostics: Buffer[] = [];
		let bytes = 0;
		let timedOut = false;
		const childEnv: NodeJS.ProcessEnv = { ...env, GIT_TERMINAL_PROMPT: "0" };
		if (command === process.execPath && args[0] === exporter) {
			for (const key of STRIPPED_EXPORTER_ENV) delete childEnv[key];
		}
		if (command === "git") {
			for (const key of STRIPPED_GIT_ENV) delete childEnv[key];
			Object.assign(childEnv, ctx.commitIdentity);
		}
		const result = await new Promise<RunResult>((accept, reject) => {
			const child = spawn(command, args, {
				cwd,
				shell: false,
				detached: true,
				env: childEnv,
				stdio: ["ignore", "pipe", "pipe"],
			});
			const kill = (): void => {
				try {
					process.kill(-(child.pid as number), "SIGKILL");
				} catch (error) {
					// A group already gone is fine; any other failure still has to stop the child.
					if (!hasErrnoCode(error, "ESRCH")) child.kill("SIGKILL");
				}
			};
			const timer = setTimeout(() => {
				timedOut = true;
				kill();
			}, timeout);
			child.stdout.on("data", (data: Buffer) => {
				bytes += data.length;
				if (bytes > SYNC_OUTPUT_LIMIT_BYTES) {
					kill();
					return;
				}
				chunks.push(data);
			});
			child.stderr.on("data", (data: Buffer) => {
				bytes += data.length;
				if (bytes > SYNC_OUTPUT_LIMIT_BYTES) {
					kill();
				} else if (
					command === "git" ||
					(command === process.execPath && args[0] === exporter && args[1] === "export")
				) {
					diagnostics.push(data);
				}
			});
			child.on("error", (error) => {
				clearTimeout(timer);
				reject(error);
			});
			child.on("close", (code) => {
				clearTimeout(timer);
				accept({ code, output: Buffer.concat(chunks).toString("utf8"), diagnostic: "" });
			});
		});
		if (network) ctx.networkLeft -= performance.now() - start;
		if (timedOut || bytes > SYNC_OUTPUT_LIMIT_BYTES) {
			throw new Error(`${command} ${args[0]} exceeded time/output limit; state retained`);
		}
		if (command === "git" && result.code !== 0) {
			result.diagnostic = await gitDiagnostic(
				Buffer.concat(diagnostics).toString("utf8"),
				args,
				result.code,
				ctx.usageIndex,
			);
		}
		if (result.code !== 0 && command === process.execPath && args[0] === exporter && args[1] === "export") {
			const rawStderr = Buffer.concat(diagnostics).toString("utf8");
			forwardScanDiagnostics(rawStderr, stderr);
			const refusal = parseRefusalTrailer(rawStderr, result.code);
			if (refusal) throw new RefusedExport(refusal.code, refusal.retry);
			if (rawStderr.startsWith("usage:")) {
				throw new ExportUsageError(failureMessage(`${command} ${args[0]}`, result.code));
			}
		}
		if (result.code !== 0 && !allowFailure) {
			throw new Error(failureMessage(`${command} ${args[0]}`, result.code, result.diagnostic));
		}
		return result;
	};
}

const checkDataBranch = async (git: Git): Promise<void> => {
	for (const path of (await git(["ls-files", "-z"])).output.split("\0").filter(Boolean)) {
		if (path !== "README.md" && path !== ".gitignore" && !DATA_PATH_RE.test(path)) {
			throw new Error("Usage branch contains non-data files; refusing to publish");
		}
	}
};

const checkSharedHistory = async (git: Git): Promise<void> => {
	const base = await git(["merge-base", "HEAD", "refs/remotes/origin/pi-usage"], { allowFailure: true });
	if (base.code === 1) throw new Error("Usage history changed; preserve checkout and reclone");
	if (base.code !== 0) throw new Error("Cannot compare usage histories; state retained");
};

interface SourceInfo {
	source: string;
	checkoutPath: string;
	identity: [string, string][];
	remote: string;
	cloneRemote: string;
}

/** Resolve the source repository and prove checkout, source and agent state are disjoint; read identity and remote. */
async function resolveSource(ctx: SyncContext, run: Run): Promise<SourceInfo> {
	const { env } = ctx;
	const source = resolve(
		env.PI_USAGE_SOURCE_DIR || env.CHEZMOI_SOURCE_DIR || (await run("chezmoi", ["source-path"])).output.trim(),
	);
	const sourcePath = await canonical(source);
	const checkoutPath = await canonical(ctx.checkout);
	if (contains(sourcePath, checkoutPath) || contains(checkoutPath, sourcePath)) {
		throw new Error("Usage checkout must be separate from chezmoi source");
	}
	const statePath = await canonical(ctx.state);
	if (contains(sourcePath, statePath) || contains(statePath, sourcePath)) {
		throw new Error("Agent state must be separate from chezmoi source");
	}
	if (contains(checkoutPath, statePath) || contains(statePath, checkoutPath)) {
		throw new Error("Usage checkout must be separate from agent state");
	}
	await checkWriteTree(ctx.state);
	const identity: [string, string][] = [];
	for (const key of ["user.name", "user.email"]) {
		const result = await run("git", ["config", "--local", "--get", key], { cwd: source, allowFailure: true });
		if (result.code !== 0 || !result.output.trim()) {
			throw new Error("Source repository requires local user.name and user.email; refusing global identity");
		}
		identity.push([key, result.output.replace(/\n$/, "")]);
	}
	const remote =
		env.PI_USAGE_REMOTE || (await run("git", ["remote", "get-url", "origin"], { cwd: source })).output.trim();
	if (!remote || remote.startsWith("-")) throw new Error("Invalid usage remote");
	// Clone from the unrewritten URL: scheduled runs add `url.<ssh>.insteadOf`, and `get-url` applies it, so
	// cloning the rewritten value would store an SSH URL that a manual run (no rewrite) rejects as different.
	const cloneRemote =
		env.PI_USAGE_REMOTE ||
		((await run("git", ["config", "--get-all", "remote.origin.url"], { cwd: source })).output.split(
			"\n",
			1,
		)[0] as string);
	return { source, checkoutPath, identity, remote, cloneRemote };
}

interface ExportedSnapshot {
	machineId: string;
	/** Machine directory relative to a sync root: `machines/<UUID>`. */
	own: string;
	snapshot: string;
	/** Files to publish: referenced shards, then `manifest.json`. */
	keep: Set<string>;
}

/** Export into the outbox as a killable subprocess and verify what it published before Git sees it. */
async function exportSnapshot(ctx: SyncContext, run: Run, exportArgs: readonly string[]): Promise<ExportedSnapshot> {
	// Always a killable subprocess with the 60s deadline and 1 MiB output cap, so a hung scan cannot hold both locks.
	let exportResult: RunResult;
	try {
		exportResult = await run(process.execPath, [
			ctx.exporter,
			"export",
			"--agent-dir",
			ctx.agentDir,
			"--output",
			ctx.outbox,
			...exportArgs,
		]);
	} catch (error) {
		// Only an external exporter can predate `--harness`/root flags; the bundled one keeps its real cause.
		if (ctx.env.PI_USAGE_EXPORTER && exportArgs.length && error instanceof ExportUsageError) {
			throw new Error(
				"Explicit harness export failed; verify exporter supports --harness and root flags; state retained",
			);
		}
		throw error;
	}
	const reply = parseReply(exportResult.output, "Export");
	const machineId = typeof reply.machineId === "string" ? reply.machineId : "";
	const snapshotDir = typeof reply.snapshotDir === "string" ? reply.snapshotDir : "";
	if (!UUID_RE.test(machineId)) throw new Error("Exporter returned an invalid machine UUID");
	const own = `machines/${machineId}`;
	const snapshot = join(ctx.outbox, own);
	if (resolve(snapshotDir) !== snapshot) throw new Error("Exporter returned a snapshot outside its outbox");
	return { machineId, own, snapshot, keep: await verifyPublicationFiles(snapshot, machineId) };
}

/** Clone the `pi-usage` branch when the checkout does not exist yet (into a temporary directory, then rename). */
async function ensureCheckout(ctx: SyncContext, run: Run, checkoutPath: string, cloneRemote: string): Promise<void> {
	if (await exists(ctx.checkout)) return;
	const temporary = `${checkoutPath}.clone-${process.pid}`;
	if (await exists(temporary)) throw new Error("Partial clone exists; inspect it before retrying");
	try {
		await run("git", ["clone", "--single-branch", "--no-tags", "--branch", "pi-usage", "--", cloneRemote, temporary], {
			network: true,
		});
		await rename(temporary, ctx.checkout);
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
}

/** Prove the checkout is an independent `pi-usage` clone of the configured remote, clean apart from this machine. */
async function validateCheckout(ctx: SyncContext, run: Run, git: Git, info: SourceInfo, own: string): Promise<void> {
	if ((await canonical((await git(["rev-parse", "--show-toplevel"])).output.trim())) !== info.checkoutPath) {
		throw new Error("Usage checkout is not an independent repository root");
	}
	const common = await canonical(resolve(ctx.checkout, (await git(["rev-parse", "--git-common-dir"])).output.trim()));
	const sourceCommon = await canonical(
		resolve(info.source, (await run("git", ["rev-parse", "--git-common-dir"], { cwd: info.source })).output.trim()),
	);
	if (common === sourceCommon) throw new Error("Usage checkout shares the chezmoi git directory");
	ctx.usageIndex = await canonical(
		resolve(ctx.checkout, (await git(["rev-parse", "--git-path", "index"])).output.trim()),
	);
	if ((await git(["branch", "--show-current"])).output.trim() !== "pi-usage") {
		throw new Error("Usage checkout must stay on pi-usage");
	}
	for (const args of [
		["remote", "get-url", "--all", "origin"],
		["remote", "get-url", "--push", "--all", "origin"],
	]) {
		if ((await git(args)).output.trim() !== info.remote) {
			throw new Error("Usage remote differs from configured remote");
		}
	}
	await checkDataBranch(git);
	for (const marker of ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD"]) {
		if (await exists(join(common, marker))) {
			throw new Error("Unfinished Git operation; resolve manually, state retained");
		}
	}
	for (const args of [
		["diff", "--name-only", "-z"],
		["diff", "--cached", "--name-only", "-z"],
		["ls-files", "--others", "--exclude-standard", "-z"],
	]) {
		const paths = (await git(args)).output.split("\0").filter(Boolean);
		if (paths.some((path) => !path.startsWith(`${own}/`))) {
			throw new Error("Unrelated checkout edits; state retained");
		}
	}
}

/** Give the checkout the source's local identity when it has none, and pin author/committer for later commits. */
async function configureIdentity(ctx: SyncContext, git: Git, identity: [string, string][]): Promise<void> {
	for (const [key, value] of identity) {
		const current = await git(["config", "--local", "--get", key], { allowFailure: true });
		if (isUnsetOrEmpty(current)) {
			await git(["config", "--local", key, value]);
		} else if (current.code !== 0) {
			throw new Error("Cannot inspect usage checkout local identity; state retained");
		}
	}
	for (const role of ["author", "committer"]) {
		for (const field of ["name", "email"]) {
			const local = await git(["config", "--local", "--get", `${role}.${field}`], { allowFailure: true });
			const selected = isUnsetOrEmpty(local)
				? await git(["config", "--local", "--get", `user.${field}`], { allowFailure: true })
				: local;
			if (selected.code !== 0 || !selected.output.trim()) {
				throw new Error("Cannot inspect usage checkout local identity; state retained");
			}
			ctx.commitIdentity[`GIT_${role.toUpperCase()}_${field.toUpperCase()}`] = selected.output.replace(/\n$/, "");
		}
	}
}

/** Copy the verified snapshot into the checkout, stage exactly it, and commit when it changed. */
async function commitSnapshot(ctx: SyncContext, git: Git, exported: ExportedSnapshot): Promise<void> {
	const { own, snapshot, keep, machineId } = exported;
	const destination = join(ctx.checkout, own);
	const machinesDir = join(ctx.checkout, "machines");
	const machinesInfo = await lstatIfPresent(machinesDir);
	if (machinesInfo && (!machinesInfo.isDirectory() || machinesInfo.isSymbolicLink())) {
		throw new Error("machines is not a regular directory");
	}
	await mkdir(machinesDir, { recursive: true });
	const old = (await lstatIfPresent(destination)) ? await snapshotFiles(destination) : new Set<string>();
	await mkdir(destination, { recursive: true });
	for (const file of keep) await cp(join(snapshot, file), join(destination, file));
	for (const file of old) {
		if (!keep.has(file)) await rm(join(destination, file));
	}
	await git(["add", "-A", "--", own]);
	const staged = (await git(["ls-files", "-z", "--", own])).output.split("\0").filter(Boolean);
	if (staged.length !== keep.size || staged.some((file) => !keep.has(file.slice(own.length + 1)))) {
		throw new Error("Staged files do not match the snapshot manifest");
	}
	const changed = await git(["diff", "--cached", "--quiet"], { allowFailure: true });
	if (changed.code === 1) await git(["commit", "-m", `Sync usage for ${machineId}`]);
	else if (changed.code !== 0) throw new Error("Cannot inspect usage index");
}

/** Rebase onto `origin/pi-usage` and push, re-fetching and retrying a bounded number of times on a race. */
async function publish(git: Git, own: string): Promise<void> {
	const ownTree = (await git(["rev-parse", `HEAD:${own}`])).output;
	await git(["rebase", "refs/remotes/origin/pi-usage"]);
	for (let attempt = 0; ; attempt++) {
		await checkDataBranch(git);
		if ((await git(["rev-parse", `HEAD:${own}`])).output !== ownTree) {
			throw new Error("Own snapshot changed during rebase; retry sync before publishing");
		}
		const pushed = await git(["push", "--porcelain", "origin", "HEAD:refs/heads/pi-usage"], {
			network: true,
			allowFailure: true,
		});
		if (pushed.code === 0) return;
		if (attempt >= 3) throw new Error("Usage push rejected; committed snapshot and previous imports retained");
		const before = (await git(["rev-parse", "refs/remotes/origin/pi-usage"])).output.trim();
		await git(["fetch", "--no-tags", "origin", USAGE_REFSPEC], { network: true });
		const after = (await git(["rev-parse", "refs/remotes/origin/pi-usage"])).output.trim();
		if (before === after) {
			throw new Error("Usage push rejected; committed snapshot and previous imports retained");
		}
		await checkSharedHistory(git);
		await git(["rebase", "refs/remotes/origin/pi-usage"]);
	}
}

/** Synchronize allowlisted usage snapshots with a dedicated `pi-usage` Git checkout. */
export async function syncUsage(options: SyncOptions): Promise<SyncResult> {
	const env = options.env ?? process.env;
	const home = options.homeDir ?? homedir();
	const agentDir = resolveSyncAgentDir(env, home);
	const ctx: SyncContext = {
		env,
		stderr:
			options.stderr ??
			((text: string) => {
				process.stderr.write(text);
			}),
		exporter: env.PI_USAGE_EXPORTER
			? resolve(env.PI_USAGE_EXPORTER)
			: (options.entry ?? fileURLToPath(import.meta.url)),
		agentDir,
		state: syncStateDir(agentDir),
		outbox: syncOutboxDir(agentDir),
		checkout: resolve(env.PI_USAGE_CHECKOUT || join(home, "code/pi-usage-data")),
		networkLeft: Number(env.PI_USAGE_DEADLINE_MS || SYNC_DEADLINE_MS),
		usageIndex: "",
		commitIdentity: {},
	};
	const lockOps = { stderr: ctx.stderr, ...options.lockOps };
	const locks: HeldLock[] = [];
	const run = createRunner(ctx);
	// Every Git command in this flow runs in the usage checkout unless a step says otherwise.
	const git: Git = (args, opts = {}) => run("git", args, { cwd: ctx.checkout, ...opts });

	try {
		if (!Number.isFinite(ctx.networkLeft) || ctx.networkLeft <= 0 || ctx.networkLeft > SYNC_DEADLINE_MS) {
			throw new Error("PI_USAGE_DEADLINE_MS must be in (0, 60000]");
		}
		const exportArgs = await parseSyncArgs(options.args ?? []);
		const info = await resolveSource(ctx, run);

		locks.push(await acquireLock(join(ctx.state, "usage-sync.lock"), lockOps));
		locks.push(await acquireLock(`${info.checkoutPath}.lock`, lockOps));
		await mkdir(ctx.outbox, { recursive: true, mode: 0o700 });

		const exported = await exportSnapshot(ctx, run, exportArgs);
		await ensureCheckout(ctx, run, info.checkoutPath, info.cloneRemote);
		await validateCheckout(ctx, run, git, info, exported.own);
		await configureIdentity(ctx, git, info.identity);

		await git(["fetch", "--no-tags", "origin", USAGE_REFSPEC], { network: true });
		await checkSharedHistory(git);
		await commitSnapshot(ctx, git, exported);
		await publish(git, exported.own);

		const imported = parseReply(
			(await run(process.execPath, [ctx.exporter, "import", "--agent-dir", ctx.agentDir, "--input", ctx.checkout]))
				.output,
			"Import",
		);
		return { machineId: exported.machineId, checkout: ctx.checkout, imported };
	} finally {
		for (const held of locks.reverse()) await releaseLock(held, lockOps);
	}
}
