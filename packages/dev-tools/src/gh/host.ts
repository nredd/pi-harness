/**
 * The GitHub host of a checkout, read from its git remotes without a request.
 *
 * A checkout names its own remotes (think of a submodule), so everything read here is untrusted. A remote URL
 * can hold credentials: no URL, host or git output goes into a message.
 */

import { run } from "../core/index.ts";
import { git } from "../git/run.ts";

export interface HostOptions {
	cwd: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Test seam: the ssh binary. */
	sshBin?: string;
}

export type Host = { host: string } | { problem: string };

/** A plain lower-case host name: no port, user, path or leading `-`, nothing a shell reads. */
const HOST = /^[a-z0-9]+(?:[._-]+[a-z0-9]+)*$/;
const MAX_HOST = 253;

export function assertHost(host: string): string | undefined {
	return host.length <= MAX_HOST && HOST.test(host) ? undefined : "host must be a plain lower-case host name";
}

interface RemoteUrl {
	name: string;
	ssh: boolean;
	path: string;
}

/** `https`, `http`, `ssh`, `git` URLs and `[user@]host:path`. `file://`, local paths and drive letters have no host. */
function parseRemoteUrl(url: string): RemoteUrl | undefined {
	const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url)?.[1]?.toLowerCase();
	if (scheme !== undefined) {
		if (!["https", "http", "ssh", "git"].includes(scheme) || !URL.canParse(url)) return undefined;
		const parsed = new URL(url);
		return { name: parsed.hostname, ssh: scheme === "ssh", path: parsed.pathname };
	}
	// A slash before the colon is a local path, one letter is a drive, `::` is a transport helper.
	const [, name, path] = /^(?:[^/:@]*@)?([^/:@]{2,}):(?!:)(.*)$/.exec(url) ?? [];
	// `secret:x@host:path` would read the secret as the host.
	if (name === undefined || path === undefined || /^[^/]*@/.test(path)) return undefined;
	return { name, ssh: true, path };
}

/** `owner/repo` as a remote path or an API path spells it, for comparison. */
function slug(path: string): string {
	return path
		.replace(/^\/+|\/+$/g, "")
		.replace(/\.git$/i, "")
		.toLowerCase();
}

/** The fetch URL of each remote that has a host, else its push URL, as `gh` picks them. */
function remoteUrls(listing: string): RemoteUrl[] {
	const fetch = new Map<string, RemoteUrl>();
	const push = new Map<string, RemoteUrl>();
	for (const line of listing.split("\n")) {
		// A partial clone adds `[<filter>]` after `(fetch)`.
		const [, remote, url, kind] = /^([^\t]+)\t(.*) \((fetch|push)\)(?: \[[^\]]*\])?$/.exec(line) ?? [];
		const parsed = url === undefined ? undefined : parseRemoteUrl(url);
		if (remote !== undefined && parsed) (kind === "fetch" ? fetch : push).set(remote, parsed);
	}
	return [...new Map([...push, ...fetch]).values()];
}

/** The host name `ssh` connects to for an alias; the alias itself when `ssh` cannot say. */
async function sshHostName(alias: string, opts: HostOptions): Promise<string> {
	// `ssh -G` runs the user's `Match exec` lines with the name in them: only a plain host name gets there.
	if (assertHost(alias.toLowerCase())) return alias;
	const r = await run({
		cmd: opts.sshBin ?? "ssh",
		args: ["-G", alias],
		cwd: opts.cwd,
		timeoutMs: opts.timeoutMs,
		signal: opts.signal,
	});
	return (r.exitCode === 0 ? /^hostname (\S+)/m.exec(r.stdout)?.[1] : undefined) ?? alias;
}

async function hostOf(remote: RemoteUrl, opts: HostOptions): Promise<string> {
	const name = remote.ssh ? await sshHostName(remote.name, opts) : remote.name;
	const host = name.toLowerCase().replace(/^www\./, "");
	return host === "ssh.github.com" ? "github.com" : host;
}

/**
 * The one host of the remotes of `cwd`. With several, the one whose remote has the `OWNER/REPO` that the
 * REST `path` names; anything less certain is a problem, never a guess.
 */
export async function resolveHost(opts: HostOptions, path?: string): Promise<Host> {
	const r = await git(["remote", "-v"], { cwd: opts.cwd, timeoutMs: opts.timeoutMs, signal: opts.signal });
	if (r.exitCode !== 0) {
		if (/not a git repository/i.test(r.stderr)) return { problem: "`cwd` is not in a git checkout" };
		return { problem: "`git remote -v` failed in `cwd`" };
	}
	const remotes: { host: string; slug: string }[] = [];
	for (const remote of remoteUrls(r.stdout)) {
		const host = await hostOf(remote, opts);
		if (!assertHost(host)) remotes.push({ host, slug: slug(remote.path) });
	}
	const [first, ...others] = new Set(remotes.map((remote) => remote.host));
	if (first === undefined) return { problem: "the checkout has no remote with a host" };
	if (others.length === 0) return { host: first };
	const named = /^\/?repos\/([^/?]+\/[^/?]+)/i.exec(path ?? "")?.[1];
	const [match, ...more] = new Set(
		remotes.filter((remote) => named !== undefined && remote.slug === slug(named)).map((remote) => remote.host),
	);
	if (match !== undefined && more.length === 0) return { host: match };
	return { problem: "its remotes are on several hosts and the path does not single one out" };
}

/**
 * Where a typed `gh` call went, to ask that host for its limit: `{}` is `gh`'s default host, `undefined` is
 * unknown. `--repo`, `GH_REPO` without a host and `GH_HOST` all send `gh` to the default host.
 */
export async function typedCallHost(
	opts: HostOptions,
	repo: string | undefined,
): Promise<{ host?: string } | undefined> {
	const override = repo ?? process.env.GH_REPO;
	if (override) {
		const parts = override.split("/");
		if (parts.length < 3) return {};
		const host = (parts.at(-3) as string).toLowerCase();
		return assertHost(host) ? undefined : { host };
	}
	if (process.env.GH_HOST) return {};
	const resolved = await resolveHost(opts);
	return "host" in resolved ? resolved : undefined;
}
