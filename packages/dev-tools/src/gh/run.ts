/**
 * `gh` invocation shared by every GitHub tool.
 *
 * There is no mutation path by construction: tools never pass a caller-built subcommand. Each tool
 * builds argv from a fixed read subcommand, and `gh()` re-checks the final argv against an
 * allowlist (read subcommands, an allowlisted flag set, or a validated GET `api` path and host) before it
 * spawns. Anything else is refused without running `gh`. A host it names must be `github.com`, `GH_HOST` or one
 * with a stored login, and environment tokens stay with the first two.
 */

import { existsSync } from "node:fs";
import { abnormalExit, type RunResult, run } from "../core/index.ts";
import { assertHost, type HostOptions } from "./host.ts";

/** Fixed `<group> <subcommand>` pairs a tool may run. Everything else is refused. */
const READ_COMMANDS: ReadonlySet<string> = new Set([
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

const TOKEN_ENV = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] as const;

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** REST path characters. No scheme, host (`:`), whitespace, braces, `#` or `\`. */
const API_PATH = /^[A-Za-z0-9._~/%@=&?,+-]+$/;
const MAX_API_PATH = 2048;

/** `OWNER/REPO` or `HOST/OWNER/REPO`, as `gh --repo` takes it: no URL, no leading `-`, a usable host. */
export function assertRepo(repo: string): string | undefined {
	const parts = repo.split("/");
	const name = parts.slice(-2).join("/");
	if (parts.length > 3 || !REPO.test(name) || name.startsWith("-")) return "repo must be OWNER/REPO or HOST/OWNER/REPO";
	return parts.length === 3 ? assertHost(parts[0] as string) : undefined;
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

/** Argv for a validated GET `gh api` call. Without a `host`, `gh`'s default one: for `rate_limit` only. */
export function apiArgs(path: string, host?: string): string[] {
	const target = host === undefined ? [] : ["--hostname", host];
	return ["api", ...target, "--method", "GET", "--", path];
}

/** `api --hostname <host> --method GET -- <path>`, or the same without the host for `rate_limit`. */
function assertApiArgv(args: readonly string[]): string | undefined {
	const hosted = args[0] === "--hostname";
	const [flag, method, sep, path, ...rest] = hosted ? args.slice(2) : args;
	if (flag !== "--method" || method !== "GET" || sep !== "--" || path === undefined || rest.length > 0) {
		return "gh api is only run as `api --hostname <host> --method GET -- <path>`";
	}
	if (hosted) return assertHost(args[1] as string) ?? assertApiPath(path);
	return path === "rate_limit" ? undefined : "gh api needs `--hostname`; only `rate_limit` goes to the default host";
}

/** Check a final argv against the read-only allowlist. Returns the reason it is refused, if any. */
export function assertReadOnlyArgv(args: readonly string[]): string | undefined {
	if (args[0] === "api") return assertApiArgv(args.slice(1));
	const command = `${args[0] ?? ""} ${args[1] ?? ""}`;
	if (!READ_COMMANDS.has(command)) return `gh ${command.trim()} is not a read-only command on the allowlist`;
	let repos = 0;
	for (const arg of args.slice(2)) {
		if (!arg.startsWith("-")) continue;
		const name = arg.replace(/=.*$/s, "");
		if (!ALLOWED_FLAGS.has(name)) return `gh flag ${JSON.stringify(name.slice(0, 32))} is not on the allowlist`;
		if (name !== "--repo") continue;
		// One `--repo=` value: its host is the one `ghEnv` reads.
		if (++repos > 1) return "gh takes one `--repo`";
		const problem = assertRepo(arg.slice("--repo=".length));
		if (problem) return problem;
	}
	return undefined;
}

/** The host an allowlisted argv names, if it names one: `api --hostname` or `--repo=HOST/OWNER/REPO`. */
export function argvHost(args: readonly string[]): string | undefined {
	if (args[0] === "api") return args[1] === "--hostname" ? args[2] : undefined;
	const parts = args
		.find((arg) => arg.startsWith("--repo="))
		?.slice("--repo=".length)
		.split("/");
	return parts?.length === 3 ? parts[0] : undefined;
}

/** One `gh` spawn: where it runs, its limits and the test seams. */
export interface GhRunOptions extends HostOptions {
	/** Test seam: the gh binary. */
	ghBin?: string;
	/** In-memory cap per stream. Default 2 MiB. */
	maxBytes?: number;
}

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

/** Every environment token unset. */
const NO_TOKENS = Object.fromEntries(TOKEN_ENV.map((key) => [key, undefined]));

/** `github.com` and the host `GH_HOST` names: environment tokens may go there, and no login is asked for. */
function isOwnHost(host: string): boolean {
	return host === "github.com" || host === process.env.GH_HOST?.toLowerCase();
}

/**
 * A host named in the argv (`--hostname`, `--repo=HOST/...`) gets `GH_ENTERPRISE_TOKEN`, and on `*.ghe.com`
 * `GH_TOKEN`, from `gh`, whoever it is, and a checkout can pick it. So environment tokens reach only the own
 * hosts; `gh`'s own stored logins stay with their hosts.
 */
function ghEnv(host: string | undefined): Readonly<Record<string, string | undefined>> {
	return host === undefined || isOwnHost(host) ? GH_ENV : { ...GH_ENV, ...NO_TOKENS };
}

const NO_LOGIN =
	"refused: `gh` has no stored login for that host, so nothing is sent there. Run `gh auth login`, or name the host in `GH_HOST`";

/**
 * Ask `gh`, offline, whether it has a stored login for `host`. Not on the read allowlist: this fixed argv is the
 * only `auth` call. It prints the token, so none of its output is kept (`maxBytes: 0`) and only the exit code
 * counts. Environment tokens are unset, or it says yes for any host.
 */
export function loginCheck(host: string, opts: GhRunOptions): Promise<RunResult> {
	return run({
		cmd: opts.ghBin ?? "gh",
		args: ["auth", "token", "--hostname", host],
		cwd: opts.cwd,
		env: { ...GH_ENV, ...NO_TOKENS },
		timeoutMs: opts.timeoutMs,
		signal: opts.signal,
		maxBytes: 0,
	});
}

/**
 * Run `gh` with an allowlisted argv, or refuse without spawning. An argv that names a host runs only for an own
 * host or one with a stored login, and throws `refused: ...` for any other. When `gh` cannot even be asked, that
 * result is returned.
 */
export async function gh(args: readonly string[], opts: GhRunOptions): Promise<RunResult> {
	const refusal = assertReadOnlyArgv(args);
	if (refusal) throw new Error(`refused: ${refusal}`);
	const host = argvHost(args);
	if (host !== undefined && !isOwnHost(host)) {
		const login = await loginCheck(host, opts);
		if (abnormalExit(login, "gh auth token")) return login;
		if (login.exitCode !== 0) throw new Error(NO_LOGIN);
	}
	return run({
		cmd: opts.ghBin ?? "gh",
		args,
		cwd: opts.cwd,
		env: ghEnv(host),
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
	for (const key of TOKEN_ENV) {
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

/** A state recognised from `gh`'s stderr, as opposed to the generic `failed (exit N)`. */
type NamedState = Exclude<GhState, `failed (exit ${number | null})` | "gh not installed">;

const STATE_PATTERNS: readonly (readonly [NamedState, RegExp])[] = [
	["rate limited", /rate limit|HTTP 429|abuse detection/i],
	["not authenticated", /HTTP 401|gh auth login|not logged in|authentication required|bad credentials/i],
	["forbidden", /HTTP 403/i],
	["not found", /HTTP 404|Could not resolve to|not found/i],
];

function namedState(r: RunResult): NamedState | undefined {
	return STATE_PATTERNS.find(([, pattern]) => pattern.test(r.stderr))?.[0];
}

/** Whether `gh`'s stderr names a failure we recognise (rate limit, auth, 403, 404). */
export function recognisedFailure(r: RunResult): boolean {
	return namedState(r) !== undefined;
}

/** Named state for a failed `gh` exit, from fixed patterns only. Unrecognised failures say `failed (exit N)`. */
export function ghState(r: RunResult): GhState {
	return namedState(r) ?? `failed (exit ${r.exitCode})`;
}

/**
 * `gh pr checks` exit codes that are results: 8 (checks pending) always; 1 (a check failed) only when stdout
 * is the check JSON array and stderr names no recognised failure. Any other exit 1 is a generic `gh` error
 * (404, 403/429, auth, network, "no checks reported") and must surface as a failure.
 */
export function isChecksResult(r: RunResult): boolean {
	if (r.exitCode === 8) return true;
	if (r.exitCode !== 1 || recognisedFailure(r)) return false;
	try {
		return Array.isArray(JSON.parse(r.stdout));
	} catch {
		return false;
	}
}

export interface GhFailure {
	/** Fixed-text diagnostic. */
	message: string;
	/** Named state; absent for a timeout, abort, signal or a spawn failure other than a missing `gh`. */
	state?: GhState;
}

export interface GhFailureOptions {
	/** Non-zero exits that are results for this command. */
	accepts?: (r: RunResult) => boolean;
	/** The binary that was spawned. Default `gh`. */
	bin?: string;
	/** The working directory it was spawned in. */
	cwd?: string;
}

/**
 * The one spawn-error mapping. Only an ENOENT that names the binary, with a working directory that exists,
 * means `gh` is missing; a bad `cwd` also reports ENOENT, and EACCES is a permission problem.
 */
function spawnFailure(error: string, what: string, bin: string, cwd: string | undefined): GhFailure {
	// Node says `spawn <bin> ENOENT`, Bun `ENOENT: no such file or directory, posix_spawn '<bin>'`.
	if (error.includes("ENOENT") && error.includes(bin) && (cwd === undefined || existsSync(cwd))) {
		return { message: `${what}: gh not installed`, state: "gh not installed" };
	}
	return { message: `${what}: could not start: ${stderrExcerpt(error)}` };
}

/** Fixed-text diagnostic for an abnormal or non-zero exit, else undefined. */
export function ghFailure(r: RunResult, what: string, opts: GhFailureOptions = {}): GhFailure | undefined {
	if (r.spawnError) return spawnFailure(r.spawnError, what, opts.bin ?? "gh", opts.cwd);
	const abnormal = abnormalExit(r, what);
	if (abnormal) return { message: abnormal };
	if (r.exitCode === 0 || opts.accepts?.(r)) return undefined;
	const state = ghState(r);
	const excerpt = r.stderr.trim() ? `\nstderr: "${stderrExcerpt(r.stderr)}"` : "";
	return { message: `${what}: ${state}${excerpt}`, state };
}

interface RateResource {
	remaining?: unknown;
	limit?: unknown;
	reset?: unknown;
}

interface RateLine {
	name: string;
	remaining: number;
	limit: number;
	reset: number;
}

/** The `core` and `graphql` resources of a `gh api rate_limit` body, or undefined if unreadable. */
function rateLines(body: string): RateLine[] | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return undefined;
	}
	const resources = (parsed as { resources?: Record<string, RateResource> } | null)?.resources;
	if (!resources || typeof resources !== "object") return undefined;
	const lines: RateLine[] = [];
	for (const name of ["core", "graphql"]) {
		const r = resources[name];
		if (!r || typeof r.remaining !== "number" || typeof r.limit !== "number" || typeof r.reset !== "number") continue;
		// The host is picked by a checkout: a reset no `Date` can hold would throw in the formatter.
		if (Number.isNaN(new Date(r.reset * 1000).getTime())) continue;
		lines.push({ name, remaining: r.remaining, limit: r.limit, reset: r.reset });
	}
	return lines.length > 0 ? lines : undefined;
}

/** One line per resource (`core`, `graphql`) from a `gh api rate_limit` body, or undefined if unreadable. */
export function formatRateLimit(body: string, now: number = Date.now()): string | undefined {
	const lines = rateLines(body);
	if (!lines) return undefined;
	const parts = lines.map((r) => {
		const minutes = Math.max(0, Math.ceil((r.reset * 1000 - now) / 60_000));
		return `${r.name} ${r.remaining}/${r.limit} resets ${new Date(r.reset * 1000).toISOString()} (in ${minutes}m)`;
	});
	return `rate limit: ${parts.join("; ")}; wait for the reset, do not retry`;
}

/** The `rate_limit` answer, undefined when refused: a hint never turns a failure into a refusal. */
function readRateLimit(opts: GhRunOptions, host: string | undefined): Promise<RunResult | undefined> {
	const args = apiArgs("rate_limit", host);
	return gh(args, { ...opts, timeoutMs: 15_000, maxBytes: 64 * 1024 }).catch(() => undefined);
}

/** Ask `host`'s `rate_limit` (not counted against the limit) once for the reset; never retries the call. */
export async function rateLimitNote(opts: GhRunOptions, host?: string): Promise<string> {
	const r = await readRateLimit(opts, host);
	if (r?.exitCode !== 0) return "rate limit: reset unknown (gh api rate_limit failed); do not retry";
	return formatRateLimit(r.stdout) ?? "rate limit: reset unknown; do not retry";
}

/** Like `rateLimitNote`, for a 403 that may be a permission error: a note only when a resource is at 0. */
export async function exhaustedRateLimitNote(opts: GhRunOptions, host?: string): Promise<string | undefined> {
	const r = await readRateLimit(opts, host);
	if (r?.exitCode !== 0 || !rateLines(r.stdout)?.some((line) => line.remaining === 0)) return undefined;
	return formatRateLimit(r.stdout);
}
