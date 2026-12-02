/**
 * `gh` invocation shared by every GitHub tool.
 *
 * There is no mutation path by construction: tools never pass a caller-built subcommand. Each tool
 * builds argv from a fixed read subcommand, and `gh()` re-checks the final argv against an
 * allowlist (read subcommands, an allowlisted flag set, or a validated GET `api` path) before it
 * spawns. Anything else is refused without running `gh`.
 */

import { abnormalExit, type RunResult, run } from "../core/index.ts";

/** Fixed `<group> <subcommand>` pairs a tool may run. Everything else is refused. */
export const READ_COMMANDS: ReadonlySet<string> = new Set([
	"issue view",
	"issue list",
	"pr view",
	"pr list",
	"pr diff",
	"pr checks",
	"run view",
]);

/** Flags the tools emit, by name (the part before `=`). `--web`, `--method`, `--field`, `--input`... are absent. */
const ALLOWED_FLAGS: ReadonlySet<string> = new Set([
	"--repo",
	"--json",
	"--limit",
	"--state",
	"--label",
	"--search",
	"--author",
	"--base",
	"--name-only",
	"--color",
	"--job",
	"--log-failed",
]);

/** Env that keeps `gh` non-interactive, uncoloured and quiet; debug logging would echo request headers. */
export const GH_ENV: Readonly<Record<string, string | undefined>> = {
	GH_PROMPT_DISABLED: "1",
	GH_NO_UPDATE_NOTIFIER: "1",
	GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
	GH_SPINNER_DISABLED: "1",
	GH_PAGER: "cat",
	PAGER: "cat",
	NO_COLOR: "1",
	LC_ALL: "C",
	GH_DEBUG: undefined,
	DEBUG: undefined,
};

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** REST path characters. No scheme, host (`:`), whitespace, braces, `#` or `\`. */
const API_PATH = /^[A-Za-z0-9._~/%@=&?,+-]+$/;
const MAX_API_PATH = 2048;

/** `OWNER/REPO` only: a leading `-` or extra segments could never survive. */
export function assertRepo(repo: string): string | undefined {
	return REPO.test(repo) && !repo.startsWith("-") ? undefined : "repo must be OWNER/REPO";
}

/** A free-text filter value (label, search, author). Goes after `--flag=` so it can never be a flag. */
export function assertFilter(value: string, what: string): string | undefined {
	if (value.trim() === "") return `${what} must not be empty`;
	if (/\p{Cc}/u.test(value)) return `${what} must not contain control characters`;
	if (value.length > 256) return `${what} is longer than 256 characters`;
	return undefined;
}

/**
 * A GET-only REST path such as `repos/o/r/pulls/1/comments?per_page=50`. Refused: other hosts and
 * absolute URLs, `..` segments, a leading `-`, the `graphql` endpoint (POST only) and placeholders.
 */
export function assertApiPath(path: string): string | undefined {
	if (path === "") return "path must not be empty";
	if (path.length > MAX_API_PATH) return `path is longer than ${MAX_API_PATH} characters`;
	if (path.startsWith("-")) return "path must not start with '-'";
	if (!API_PATH.test(path)) return "path may only hold REST path and query characters";
	const pathPart = path.replace(/\?.*$/s, "");
	const segments = pathPart.split("/").filter((seg) => seg !== "");
	if (segments.length === 0) return "path names no endpoint";
	if (pathPart.includes("//")) return "path must not contain '//'";
	if (segments.some((seg) => seg === "." || seg === "..")) return "path must not contain '.' or '..' segments";
	if (segments[0]?.toLowerCase() === "graphql") return "graphql is not GET-only; use the typed gh_* tools";
	return undefined;
}

/** Only `GET` (any case) is accepted for the `method` parameter. */
export function assertGetMethod(method: string | undefined): string | undefined {
	if (method === undefined || method.toUpperCase() === "GET") return undefined;
	return `method ${JSON.stringify(method.slice(0, 16))} refused: gh_api is GET-only`;
}

/** Argv for a validated GET `gh api` call. */
export function apiArgs(path: string): string[] {
	return ["api", "--method", "GET", "--", path];
}

/** Check a final argv against the read-only allowlist. Returns the reason it is refused, if any. */
export function assertReadOnlyArgv(args: readonly string[]): string | undefined {
	if (args[0] === "api") {
		const [, flag, method, sep, path, ...rest] = args;
		if (flag !== "--method" || method !== "GET" || sep !== "--" || path === undefined || rest.length > 0) {
			return "gh api is only run as `api --method GET -- <path>`";
		}
		return assertApiPath(path);
	}
	const command = `${args[0] ?? ""} ${args[1] ?? ""}`;
	if (!READ_COMMANDS.has(command)) return `gh ${command.trim()} is not a read-only command on the allowlist`;
	for (const arg of args.slice(2)) {
		if (!arg.startsWith("-")) continue;
		const name = arg.replace(/=.*$/s, "");
		if (!ALLOWED_FLAGS.has(name)) return `gh flag ${JSON.stringify(name.slice(0, 32))} is not on the allowlist`;
	}
	return undefined;
}

export interface GhRunOptions {
	cwd: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Test seam: the gh binary. */
	ghBin?: string;
	/** In-memory cap per stream. Default 2 MiB. */
	maxBytes?: number;
}

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

/** Run `gh` with an allowlisted argv, or refuse without spawning. */
export async function gh(args: readonly string[], opts: GhRunOptions): Promise<RunResult> {
	const refusal = assertReadOnlyArgv(args);
	if (refusal) throw new Error(`refused: ${refusal}`);
	return run({
		cmd: opts.ghBin ?? "gh",
		args,
		cwd: opts.cwd,
		env: GH_ENV,
		timeoutMs: opts.timeoutMs,
		signal: opts.signal,
		maxBytes: opts.maxBytes ?? DEFAULT_MAX_BYTES,
	});
}

const TOKEN_SHAPES: readonly (readonly [RegExp, string])[] = [
	[/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "<redacted>"],
	[/\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 <redacted>"],
];

/** Blank GitHub token shapes and the literal env tokens before text reaches the transcript or a spill file. */
export function redactTokens(text: string, env: NodeJS.ProcessEnv = process.env): string {
	let out = text;
	for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]) {
		const secret = env[key];
		if (secret && secret.length >= 8) out = out.split(secret).join("<redacted>");
	}
	for (const [pattern, replacement] of TOKEN_SHAPES) out = out.replace(pattern, replacement);
	return out;
}

const EXCERPT_CHARS = 200;

/** Escaped, redacted, capped stderr excerpt: never raw bytes, so no control sequence reaches the model. */
export function stderrExcerpt(stderr: string): string {
	const text = redactTokens(stderr.trim());
	const cut = text.slice(0, EXCERPT_CHARS);
	const escaped = cut.replace(/[\p{Cc}\u2028\u2029]/gu, (c) => {
		if (c === "\n") return "\\n";
		if (c === "\t") return "\\t";
		return `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
	});
	return text.length > EXCERPT_CHARS ? `${escaped}...` : escaped;
}

export type GhState =
	| "gh not installed"
	| "not authenticated"
	| "rate limited"
	| "forbidden"
	| "not found"
	| `failed (exit ${number | null})`;

/** Named state for a failed `gh` exit, from fixed patterns only. Unrecognised failures say `failed (exit N)`. */
export function ghState(r: RunResult): GhState {
	if (r.spawnError) return "gh not installed";
	const err = r.stderr;
	if (/rate limit|HTTP 429|abuse detection/i.test(err)) return "rate limited";
	if (/HTTP 401|gh auth login|not logged in|authentication required|bad credentials/i.test(err))
		return "not authenticated";
	if (/HTTP 403/i.test(err)) return "forbidden";
	if (/HTTP 404|Could not resolve to|not found/i.test(err)) return "not found";
	return `failed (exit ${r.exitCode})`;
}

/**
 * `gh pr checks` exit codes that are results: 8 (checks pending) always; 1 (a check failed) only when stdout
 * is the check JSON array and stderr names no recognised failure. Any other exit 1 is a generic `gh` error
 * (404, 403/429, auth, network, "no checks reported") and must surface as a failure.
 */
export function isChecksResult(r: RunResult): boolean {
	if (r.exitCode === 8) return true;
	if (r.exitCode !== 1 || ghState(r) !== "failed (exit 1)") return false;
	try {
		return Array.isArray(JSON.parse(r.stdout));
	} catch {
		return false;
	}
}

export interface GhFailure {
	/** Fixed-text diagnostic. */
	message: string;
	/** Named state for a normal non-zero exit; absent for a spawn failure, timeout, abort or signal. */
	state?: GhState;
}

/**
 * Fixed-text diagnostic for an abnormal or non-zero exit, else undefined. `accepts` names non-zero exits that
 * are results for this command.
 */
export function ghFailure(r: RunResult, what: string, accepts?: (r: RunResult) => boolean): GhFailure | undefined {
	if (r.spawnError) return { message: `${what}: gh not installed`, state: "gh not installed" };
	const abnormal = abnormalExit(r, what);
	if (abnormal) return { message: abnormal };
	if (r.exitCode === 0 || accepts?.(r)) return undefined;
	const state = ghState(r);
	const excerpt = r.stderr.trim() ? `\nstderr: "${stderrExcerpt(r.stderr)}"` : "";
	return { message: `${what}: ${state}${excerpt}`, state };
}

interface RateResource {
	remaining?: unknown;
	limit?: unknown;
	reset?: unknown;
}

/** One line per resource (`core`, `graphql`) from a `gh api rate_limit` body, or undefined if unreadable. */
export function formatRateLimit(body: string, now: number = Date.now()): string | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return undefined;
	}
	const resources = (parsed as { resources?: Record<string, RateResource> } | null)?.resources;
	if (!resources || typeof resources !== "object") return undefined;
	const parts: string[] = [];
	for (const name of ["core", "graphql"]) {
		const r = resources[name];
		if (!r || typeof r.remaining !== "number" || typeof r.limit !== "number" || typeof r.reset !== "number") continue;
		const minutes = Math.max(0, Math.ceil((r.reset * 1000 - now) / 60_000));
		parts.push(`${name} ${r.remaining}/${r.limit} resets ${new Date(r.reset * 1000).toISOString()} (in ${minutes}m)`);
	}
	return parts.length > 0 ? `rate limit: ${parts.join("; ")}; wait for the reset, do not retry` : undefined;
}

/** For a rate-limit or forbidden state, ask `gh api rate_limit` (not counted against the limit) once; never retries the call. */
export async function rateLimitNote(opts: GhRunOptions): Promise<string> {
	const r = await gh(apiArgs("rate_limit"), { ...opts, timeoutMs: 15_000, maxBytes: 64 * 1024 });
	if (r.exitCode !== 0) return "rate limit: reset unknown (gh api rate_limit failed); do not retry";
	return formatRateLimit(r.stdout) ?? "rate limit: reset unknown; do not retry";
}
