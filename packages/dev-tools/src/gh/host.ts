/**
 * The GitHub host of a checkout, read from its git remotes without a request.
 *
 * A checkout names its own remotes (think of a submodule), so everything read here is untrusted. A remote URL
 * can hold credentials: no URL, host or git output goes into a message.
 */

import { abnormalExit, run } from "../core/index.ts";
import { git, gitState } from "../git/run.ts";

/** Where and how to look for the host. */
export interface HostOptions {
	cwd: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Test seam: the ssh binary. */
	sshBin?: string;
}

/** The host, or why there is none: a whole message for the model. */
export type Host = { host: string } | { problem: string };

/** A plain lower-case host name: no port, user, path or leading `-`, nothing a shell reads. */
const PLAIN = /^[a-z0-9]+(?:[._-]+[a-z0-9]+)*$/;
const MAX_HOST = 253;
/** `gh` sends the stored login of `github.com` or of a `ghe.com` tenant to these, though none serves its API. */
const BORROWS_LOGIN = /\.github\.(?:com|localhost)$|\..+\.ghe\.com$/;

function isPlain(name: string): boolean {
	return name.length <= MAX_HOST && PLAIN.test(name);
}

/** Why `host` may not reach `gh --hostname`, if it may not. */
export function assertHost(host: string): string | undefined {
	if (!isPlain(host)) return "host must be a plain lower-case host name";
	return BORROWS_LOGIN.test(host) ? "host is a subdomain that would get another host's login" : undefined;
}

interface RemoteUrl {
	name: string;
	ssh: boolean;
	path: string;
}

/** A remote that names a host this cannot read. */
const UNREADABLE: RemoteUrl = { name: "", ssh: false, path: "" };
const SSH_SCHEMES = ["ssh", "git+ssh", "ssh+git"];

/**
 * `https`, `http`, `ssh`, `git` URLs and `[user@]host:path`. Only `file://`, local paths and drive paths have
 * no host: undefined. Anything else (a broken URL, another scheme, a transport helper) still names a remote,
 * so it stays, as unreadable.
 */
function parseRemoteUrl(url: string): RemoteUrl | undefined {
	const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url)?.[1]?.toLowerCase();
	if (scheme !== undefined) {
		if (scheme === "file") return undefined;
		const ssh = SSH_SCHEMES.includes(scheme);
		if (!(ssh || ["https", "http", "git"].includes(scheme)) || !URL.canParse(url)) return UNREADABLE;
		const parsed = new URL(url);
		return { name: parsed.hostname, ssh, path: parsed.pathname };
	}
	// Without a colon before the first slash it is a local path; `C:\` and `C:/` are drive paths.
	if (!/^[^/]*:/.test(url) || /^[a-z]:[\\/]/i.test(url)) return undefined;
	const [, name, path] = /^(?:[^/:@]*@)?([^/:@]+):(?!:)(.*)$/.exec(url) ?? [];
	// `secret:x@host:path` would read the secret as the host.
	if (name === undefined || path === undefined || /^[^/]*@/.test(path)) return UNREADABLE;
	return { name, ssh: true, path };
}

/** `owner/repo` as a remote path or an API path spells it, for comparison. */
function slug(path: string): string {
	return path
		.replace(/^\/+|\/+$/g, "")
		.replace(/\.git$/i, "")
		.toLowerCase();
}

/**
 * The fetch URL of each remote that has a host, else all its push URLs. A URL with a newline breaks the
 * listing: a line this cannot read is a remote with an unreadable host, not one to skip.
 */
function remoteUrls(listing: string): RemoteUrl[] {
	const fetched = new Map<string, RemoteUrl>();
	const pushed: [string, RemoteUrl][] = [];
	const broken: RemoteUrl[] = [];
	for (const line of listing.split("\n")) {
		// A partial clone adds `[<filter>]` after `(fetch)`.
		const [, remote, url, kind] = /^([^\t]+)\t([^\n]*) \((fetch|push)\)(?: \[[^\]]*\])?$/.exec(line) ?? [];
		if (remote === undefined || url === undefined) {
			// A remote without a URL is listed as its bare name and a tab.
			if (!/^[^\t ]*\t?$/.test(line)) broken.push(UNREADABLE);
			continue;
		}
		const parsed = parseRemoteUrl(url);
		if (parsed && kind === "fetch") fetched.set(remote, parsed);
		else if (parsed) pushed.push([remote, parsed]);
	}
	const pushOnly = pushed.filter(([remote]) => !fetched.has(remote)).map(([, url]) => url);
	return [...fetched.values(), ...pushOnly, ...broken];
}

/** The host name `ssh` connects to for an alias; the alias itself without `ssh`, empty when `ssh` fails. */
async function sshHostName(alias: string, opts: HostOptions): Promise<string | { problem: string }> {
	// `ssh -G` runs the user's `Match exec` lines with the name in them: only a plain host name gets there.
	if (!isPlain(alias.toLowerCase())) return alias;
	const r = await run({
		cmd: opts.sshBin ?? "ssh",
		args: ["-G", alias],
		cwd: opts.cwd,
		timeoutMs: opts.timeoutMs,
		signal: opts.signal,
	});
	if (r.spawnError) return alias;
	if (r.aborted || r.timedOut) return { problem: abnormalExit(r, "`ssh -G`") as string };
	return (r.exitCode === 0 ? /^hostname (\S+)/m.exec(r.stdout)?.[1] : undefined) ?? "";
}

async function hostOf(remote: RemoteUrl, opts: HostOptions): Promise<string | { problem: string }> {
	const name = remote.ssh ? await sshHostName(remote.name, opts) : remote.name;
	if (typeof name !== "string") return name;
	const host = name.toLowerCase().replace(/^www\./, "");
	return host === "ssh.github.com" ? "github.com" : host;
}

function noHost(why: string): Host {
	return { problem: `no host to send this to: ${why}. Pass \`cwd\`, a checkout with a remote on the host you mean` };
}

/**
 * The one host of the remotes of `cwd`. With several, the one whose remote has the `OWNER/REPO` that the
 * REST `path` names; anything less certain is a problem, never a guess. A remote whose host cannot be used
 * still counts, so that another one does not look like the only one.
 */
export async function resolveHost(opts: HostOptions, path?: string): Promise<Host> {
	const r = await git(["remote", "-v"], { cwd: opts.cwd, timeoutMs: opts.timeoutMs, signal: opts.signal });
	// Not the checkout's fault, so no advice about `cwd`.
	if (r.aborted || r.timedOut) return { problem: abnormalExit(r, "`git remote -v`") as string };
	if (r.exitCode !== 0) {
		const outside = gitState(r) === "not a git repository";
		return noHost(outside ? "`cwd` is not in a git checkout" : "`git remote -v` failed in `cwd`");
	}
	const remotes: { host: string; slug: string }[] = [];
	for (const remote of remoteUrls(r.stdout)) {
		const host = await hostOf(remote, opts);
		if (typeof host !== "string") return host;
		remotes.push({ host, slug: slug(remote.path) });
	}
	const [first, ...others] = new Set(remotes.map((remote) => remote.host));
	if (first === undefined) return noHost("the checkout has no remote with a host");
	let host: string | undefined = first;
	if (others.length > 0) {
		const named = /^\/?repos\/([^/?]+\/[^/?]+)/i.exec(path ?? "")?.[1];
		const matches = remotes.filter((remote) => named !== undefined && remote.slug === slug(named));
		const [match, ...more] = new Set(matches.map((remote) => remote.host));
		host = more.length === 0 ? match : undefined;
	}
	if (host === undefined) return noHost("its remotes are on several hosts and the path does not single one out");
	if (assertHost(host)) {
		return noHost(
			"that remote's host cannot be used (not a plain host name, a subdomain of a GitHub host, or `ssh -G` failed)",
		);
	}
	return { host };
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
		// `gh` also takes URL forms in `GH_REPO`; their host is not worth parsing for a hint.
		if (/[:@]/.test(override) || parts.length > 3) return undefined;
		if (parts.length < 3) return {};
		const host = (parts[0] as string).toLowerCase();
		return assertHost(host) ? undefined : { host };
	}
	if (process.env.GH_HOST) return {};
	const resolved = await resolveHost(opts);
	return "host" in resolved ? resolved : undefined;
}
