/** The host of a `gh api` call: real git repositories and remotes, fake `gh` and `ssh`. Every host is synthetic. */

import { mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { git } from "@nredd/pi-test-lib/git";
import { createRecordingContext } from "@nredd/pi-test-lib/pi";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveHost } from "../../src/gh/host.ts";
import { registerGhTools } from "../../src/gh/index.ts";
import { apiArgs, assertReadOnlyArgv, loginCheck } from "../../src/gh/run.ts";
import { createToolHost } from "../fixtures/tool-host.ts";

const FIXTURES = join(import.meta.dirname, "..", "fixtures", "gh");
const TOKENS = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];
const ENV = [
	...TOKENS,
	"GH_HOST",
	"GH_REPO",
	"FAKE_GH_MODE",
	"FAKE_GH_LOG",
	"FAKE_GH_LOGINS",
	"FAKE_SSH_LOG",
	"FAKE_GH_RL",
];
const ALL_SET = TOKENS.map((key) => `${key}=set`).join(" ");
const ALL_UNSET = TOKENS.map((key) => `${key}=unset`).join(" ");

const saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
const mock = createToolHost();
let root: string;
let ghLog: string;
let sshLog: string;
let dispose: (() => void) | undefined;
let serial = 0;

beforeAll(() => {
	root = makeTestTempDir("pi-dev-tools-gh-host-", (cleanup) => {
		dispose = cleanup;
	});
	ghLog = join(root, "gh.log");
	sshLog = join(root, "ssh.log");
	registerGhTools(mock.pi, { ghBin: join(FIXTURES, "fake-gh.mjs"), sshBin: join(FIXTURES, "fake-ssh.mjs") });
});
beforeEach(() => {
	for (const key of ENV) delete process.env[key];
	process.env.FAKE_GH_LOG = ghLog;
	process.env.FAKE_SSH_LOG = sshLog;
});
afterEach(() => {
	for (const file of [ghLog, `${ghLog}.env`, `${ghLog}.auth`, sshLog]) rmSync(file, { force: true });
});
afterAll(() => {
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	dispose?.();
});

/** A real repository with these remotes, `name -> url`. */
function checkout(remotes: Record<string, string>): string {
	const dir = join(root, `repo-${++serial}`);
	mkdirSync(dir);
	git(dir, "init", "-q");
	for (const [name, url] of Object.entries(remotes)) git(dir, "config", `remote.${name}.url`, url);
	return dir;
}

const lines = (file: string): string[] => {
	try {
		return readFileSync(file, "utf8").trim().split("\n");
	} catch {
		return [];
	}
};

const api = async (cwd: string, path = "repos/o/r") => {
	const result = await mock.call("gh_api", { path, cwd }, root);
	return { result, text: mock.text(result) };
};

const sentTo = (host: string, path = "repos/o/r") => `api --hostname ${host} --method GET -- ${path}`;

async function expectHost(cwd: string, host: string, path = "repos/o/r") {
	const { result, text } = await api(cwd, path);
	expect(result.isError, text).toBe(false);
	expect(lines(ghLog)).toEqual([sentTo(host, path)]);
}

async function expectRefusal(cwd: string, why: RegExp, path = "repos/o/r") {
	const { result, text } = await api(cwd, path);
	expect(result.isError).toBe(true);
	expect(text).toMatch(why);
	expect(text).toMatch(/Pass `host`, or `cwd` as a checkout with a remote on the host you mean$/);
	expect(lines(ghLog)).toEqual([]);
}

describe("remote forms", () => {
	it.each([
		"https://ghe.example/o/r.git",
		"http://ghe.example/o/r",
		"https://ghe.example:8443/o/r.git",
		"HTTPS://GHE.Example/o/r",
		"https://www.ghe.example/o/r",
		"ssh://git@ghe.example/o/r.git",
		"ssh://ghe.example:2222/o/r.git",
		"git://ghe.example/o/r.git",
		"git@ghe.example:o/r.git",
		"ghe.example:o/r.git",
		"git@ghe.example:/srv/o/r.git",
		"git+ssh://git@ghe.example/o/r",
		"ssh+git://git@ghe.example/o/r",
	])("reads the host of %s", async (url) => {
		await expectHost(checkout({ origin: url }), "ghe.example");
	});

	it.each([
		"file://ghe.example/o/r.git",
		"/srv/git/o/r.git",
		"./o/r",
		"../sibling",
		"./with:colon",
		"C:\\repos\\r",
		"C:/repos/r",
	])("finds no host in %s", async (url) => {
		await expectRefusal(checkout({ origin: url }), /the checkout has no remote with a host/);
	});

	const unusable = [
		"ssh://git@[::1]/o/r",
		"https://ghe.example./o/r",
		"https://",
		"https://ghe.example:99999999/o/r",
		"secret:x@ghe.example:o/r",
		"git@-oProxyCommand=x:o/r",
		"git@[::1]:o/r",
		"me@corp@ghe.example:o/r",
		"ftp://ghe.example/o/r",
		"hg::https://ghe.example/o/r",
		"ext::sh -c x",
		"https://x.github.com/o/r",
		"https://x.tenant.ghe.com/o/r",
		"https://x.github.localhost/o/r",
	];

	it.each(unusable)("refuses the host of %s", async (url) => {
		await expectRefusal(checkout({ origin: url }), /host cannot be used/);
	});

	it.each(unusable)("does not drop %s and take the other host", async (url) => {
		const dir = checkout({ origin: url, mirror: "https://github.com/x/y" });
		await expectRefusal(dir, /several hosts/, "repos/private/repo");
		await expectRefusal(dir, /several hosts/, "user");
		await expectHost(dir, "github.com", "repos/x/y");
	});

	it("applies insteadOf", async () => {
		const dir = checkout({ origin: "short:o/r" });
		git(dir, "config", "url.https://ghe.example/.insteadOf", "short:");
		await expectHost(dir, "ghe.example");
	});

	it("reads the filtered fetch line of a partial clone", async () => {
		const dir = checkout({ origin: "https://ghe.example/o/r" });
		git(dir, "config", "remote.origin.promisor", "true");
		git(dir, "config", "remote.origin.partialclonefilter", "blob:none");
		git(dir, "config", "remote.origin.pushurl", "https://ghe2.invalid/o/r");
		await expectHost(dir, "ghe.example");
	});
});

describe("ssh aliases", () => {
	it.each([
		["git@github-work:o/r.git", "github.com", "-G github-work"],
		["ssh://git@github-443/o/r.git", "github.com", "-G github-443"],
		["git@ghe-work:o/r.git", "ghe.example", "-G ghe-work"],
		["git@ssh.github.com:o/r.git", "github.com", "-G ssh.github.com"],
		["git@work.github.com:o/r.git", "github.com", "-G work.github.com"],
	])("translates %s", async (url, host, call) => {
		await expectHost(checkout({ origin: url }), host);
		expect(lines(sshLog)).toEqual([call]);
	});

	it("refuses an alias ssh cannot translate, alone or beside another host", async () => {
		await expectRefusal(checkout({ origin: "git@broken:o/r.git" }), /host cannot be used/);
		const mixed = checkout({ origin: "git@broken:o/r", mirror: "https://github.com/x/y" });
		await expectRefusal(mixed, /several hosts/, "user");
		await expectRefusal(mixed, /host cannot be used/, "repos/o/r");
		expect(lines(sshLog)).toEqual(["-G broken", "-G broken", "-G broken"]);
	});

	it("counts a one-letter alias and a remote URL with a carriage return", async () => {
		const mirror = "https://github.com/x/y";
		await expectRefusal(checkout({ origin: "g:o/r", mirror }), /several hosts/, "user");
		await expectRefusal(checkout({ origin: "https://ghe.example/o/r\r", mirror }), /several hosts/, "user");
	});

	it("reports an abort during ssh as one", async () => {
		const stop = new AbortController();
		const watch = setInterval(() => lines(sshLog).length > 0 && stop.abort(), 20);
		try {
			const dir = checkout({ origin: "git@slow:o/r" });
			const target = await resolveHost({ cwd: dir, signal: stop.signal, sshBin: join(FIXTURES, "fake-ssh.mjs") });
			expect(target).toEqual({ stopped: expect.stringMatching(/^`ssh -G`: aborted after [\d.]+s$/) });
		} finally {
			clearInterval(watch);
		}
	});

	it("never asks ssh about an https remote or an unsafe name", async () => {
		await expectHost(checkout({ origin: "https://github-work/o/r" }), "github-work");
		rmSync(ghLog);
		await expectRefusal(checkout({ origin: "git@a$(id):o/r" }), /host cannot be used/);
		await expectRefusal(checkout({ origin: "git@-oProxyCommand=x:o/r" }), /host cannot be used/);
		expect(lines(sshLog)).toEqual([]);
	});

	it("runs the ssh on PATH by default", async () => {
		const bin = join(root, "bin");
		mkdirSync(bin);
		symlinkSync(join(FIXTURES, "fake-ssh.mjs"), join(bin, "ssh"));
		const host = createToolHost();
		registerGhTools(host.pi, { ghBin: join(FIXTURES, "fake-gh.mjs") });
		const path = process.env.PATH;
		process.env.PATH = `${bin}:${path}`;
		try {
			await host.call("gh_api", { path: "repos/o/r" }, checkout({ origin: "git@ghe-work:o/r" }));
		} finally {
			process.env.PATH = path;
		}
		expect(lines(ghLog)).toEqual([sentTo("ghe.example")]);
	});

	it("uses the name as it is without ssh", async () => {
		const host = createToolHost();
		registerGhTools(host.pi, { ghBin: join(FIXTURES, "fake-gh.mjs"), sshBin: join(root, "no-such-ssh") });
		const dir = checkout({ origin: "git@ghe.example:o/r.git" });
		const result = await host.call("gh_api", { path: "repos/o/r" }, dir);
		expect(result.isError).toBe(false);
		expect(lines(ghLog)).toEqual([sentTo("ghe.example")]);
	});
});

describe("several remotes", () => {
	it("takes the one host they share", async () => {
		const dir = checkout({ origin: "https://ghe.example/me/r", upstream: "git@ghe.example:o/r" });
		await expectHost(dir, "ghe.example", "user");
	});

	const twoHosts = { origin: "https://ghe.example/o/r.git", other: "git@ghe2.invalid:Team/Tool.git" };

	it.each([
		["repos/o/r", "ghe.example"],
		["/repos/team/TOOL/pulls?per_page=1", "ghe2.invalid"],
		["repos/team/tool?x=1", "ghe2.invalid"],
	])("picks by the repository %s names", async (path, host) => {
		await expectHost(checkout(twoHosts), host, path);
	});

	it.each(["repos/o/other", "user", "rate_limit", "orgs/o/r"])("refuses %s on two hosts", async (path) => {
		await expectRefusal(checkout(twoHosts), /several hosts and none alone has the repository asked for/, path);
	});

	it("refuses a repository that is on both hosts", async () => {
		const dir = checkout({ origin: "https://ghe.example/o/r", mirror: "https://ghe2.invalid/o/r" });
		await expectRefusal(dir, /several hosts/);
	});

	it("counts every push URL when the fetch URL has no host", async () => {
		const dir = checkout({ origin: "/srv/git/r" });
		for (const url of ["https://ghe.example/o/r", "https://github.com/o/r"]) {
			git(dir, "config", "--add", "remote.origin.pushurl", url);
		}
		await expectRefusal(dir, /several hosts/, "repos/o/r");
		await expectRefusal(dir, /several hosts/, "user");
	});

	it.each(["https://ghe.example/o/r\nx", "\nhttps://ghe.example/o/r", "https://github.com/o/r (fetch)\nx"])(
		"counts the remote whose URL %j breaks the listing",
		async (url) => {
			const dir = checkout({ origin: url, mirror: "https://github.com/x/y" });
			await expectRefusal(dir, /several hosts/, "user");
		},
	);

	it("does not count a remote without a URL", async () => {
		const dir = checkout({ origin: "https://ghe.example/o/r" });
		git(dir, "config", "remote.bare.prune", "true");
		await expectHost(dir, "ghe.example", "user");
	});

	it("goes by the fetch URL, and by the push URL when the fetch URL has no host", async () => {
		const fetchWins = checkout({ origin: "https://ghe.example/o/r" });
		git(fetchWins, "config", "remote.origin.pushurl", "https://ghe2.invalid/o/r");
		await expectHost(fetchWins, "ghe.example", "user");
		rmSync(ghLog);
		const pushOnly = checkout({ origin: "/srv/git/r" });
		git(pushOnly, "config", "remote.origin.pushurl", "https://ghe2.invalid/o/r");
		await expectHost(pushOnly, "ghe2.invalid", "user");
	});
});

describe("checkouts", () => {
	it("refuses a directory that is not one, and one without a remote", async () => {
		const plain = join(root, "plain");
		mkdirSync(plain);
		await expectRefusal(plain, /^gh api: no host to send this to: `cwd` is not in a git checkout\./);
		await expectRefusal(checkout({}), /the checkout has no remote with a host/);
		await expectRefusal(join(root, "no-such-dir"), /`git remote -v` failed in `cwd`/);
	});

	it("reports an abort as one, without advice about cwd", async () => {
		const tool = mock.tools.get("gh_api");
		const result = (await tool?.execute(
			"id",
			{ path: "user" },
			AbortSignal.abort(),
			undefined,
			createRecordingContext({ cwd: checkout({ origin: "https://ghe.example/o/r" }) }).ctx,
		)) as unknown as Parameters<typeof mock.text>[0];
		expect(mock.text(result)).toMatch(/^gh api: `git remote -v`: aborted after [\d.]+s$/);
		expect(lines(ghLog)).toEqual([]);
	});

	it("resolves from a subdirectory and a linked worktree", async () => {
		const dir = checkout({ origin: "https://ghe.example/o/r" });
		const sub = join(dir, "a", "b");
		mkdirSync(sub, { recursive: true });
		await expectHost(sub, "ghe.example");
		rmSync(ghLog);
		git(dir, "commit", "-q", "--allow-empty", "-m", "Initial");
		const linked = join(root, "linked");
		git(dir, "worktree", "add", "-q", linked, "-b", "side");
		await expectHost(linked, "ghe.example");
	});

	it("uses the session directory when cwd is omitted", async () => {
		const result = await mock.call("gh_api", { path: "user" }, checkout({ origin: "https://ghe.example/o/r" }));
		expect(result.isError).toBe(false);
		expect(lines(ghLog)).toEqual([sentTo("ghe.example", "user")]);
	});

	it("keeps a remote's credentials out of everything", async () => {
		const secret = "synthetic-credential-0123456789";
		for (const url of [
			`https://user:${secret}@ghe.example/o/r`,
			`${secret}:x@ghe.example:o/r`,
			`https://${secret}@[bad/o/r`,
		]) {
			const dir = checkout({ origin: url, other: "https://ghe2.invalid/o/x" });
			for (const path of ["repos/o/r", "user"]) {
				for (const mode of ["ok", "notfound"]) {
					process.env.FAKE_GH_MODE = mode;
					const { result } = await api(dir, path);
					expect(JSON.stringify(result)).not.toContain(secret);
				}
			}
		}
		expect([...lines(ghLog), ...lines(sshLog)].join("\n")).not.toContain(secret);
	});

	it("tells the model about cwd up front", () => {
		const tool = mock.tools.get("gh_api");
		const schema = tool?.parameters as unknown as { properties: { cwd: { description: string } } };
		expect(schema.properties.cwd.description).toMatch(/git checkout whose remote's host gets the request/i);
		expect(tool?.description).toMatch(/refused without either/);
	});
});

describe("environment tokens", () => {
	beforeEach(() => {
		for (const key of TOKENS) process.env[key] = "synthetic-env-token";
	});

	it.each([
		["ghe.example", undefined, ALL_UNSET],
		["tenant.ghe.com", undefined, ALL_UNSET],
		["github.localhost", undefined, ALL_UNSET],
		["github.com.invalid", undefined, ALL_UNSET],
		["ghe.example", "other.invalid", ALL_UNSET],
		["github.com", undefined, ALL_SET],
		["github.com", "ghe.example", ALL_SET],
		["ghe.example", "GHE.example", ALL_SET],
		["tenant.ghe.com", "tenant.ghe.com", ALL_SET],
	])("sends them to %s with GH_HOST=%s as %s", async (host, ghHost, state) => {
		if (ghHost) process.env.GH_HOST = ghHost;
		await expectHost(checkout({ origin: `https://${host}/o/r` }), host);
		expect(lines(`${ghLog}.env`)).toEqual([state]);
	});

	it("withholds them from the rate-limit question too", async () => {
		process.env.FAKE_GH_MODE = "rate";
		const { text } = await api(checkout({ origin: "https://ghe.example/o/r" }));
		expect(text).toMatch(/rate limit: core 0\/5000/);
		expect(lines(ghLog)).toEqual([sentTo("ghe.example"), sentTo("ghe.example", "rate_limit")]);
		expect(lines(`${ghLog}.env`)).toEqual([ALL_UNSET, ALL_UNSET]);
	});
});

const typed = async (cwd: string, repo: string | undefined, tool = "gh_issue_view") => {
	const params = tool === "gh_issue_view" ? { number: 1 } : {};
	const result = await mock.call(tool, { ...params, cwd, ...(repo === undefined ? {} : { repo }) }, root);
	return { result, text: mock.text(result) };
};
/** The `--repo` value of each typed call that ran. */
const repos = () => lines(ghLog).flatMap((line) => /--repo=(\S+)/.exec(line)?.[1] ?? []);

describe("environment tokens with a named host", () => {
	beforeEach(() => {
		for (const key of TOKENS) process.env[key] = "synthetic-env-token";
	});

	const cases = [
		["ghe.example", undefined, ALL_UNSET],
		["tenant.ghe.com", undefined, ALL_UNSET],
		["ghe.example", "other.invalid", ALL_UNSET],
		["github.com", undefined, ALL_SET],
		["www.github.com", undefined, ALL_SET],
		["GHE.example", "ghe.example", ALL_SET],
	] as const;

	it.each(cases)("sends them with repo %s/o/r and GH_HOST=%s as %s", async (host, ghHost, state) => {
		if (ghHost) process.env.GH_HOST = ghHost;
		const { result, text } = await typed(root, `${host}/o/r`);
		expect(result.isError, text).toBe(false);
		expect(repos()).toEqual([`${host.toLowerCase().replace(/^www\./, "")}/o/r`]);
		expect(lines(`${ghLog}.env`)).toEqual([state]);
	});

	it.each(cases)("sends them with host %s and GH_HOST=%s as %s", async (host, ghHost, state) => {
		if (ghHost) process.env.GH_HOST = ghHost;
		const result = await mock.call("gh_api", { path: "user", host }, root);
		expect(result.isError, mock.text(result)).toBe(false);
		expect(lines(ghLog)).toEqual([sentTo(host.toLowerCase().replace(/^www\./, ""), "user")]);
		expect(lines(`${ghLog}.env`)).toEqual([state]);
	});

	it("withholds them from a host the checkout names for a repo", async () => {
		const { result } = await typed(checkout({ origin: "https://ghe.example/o/x" }), "o/r");
		expect(result.isError).toBe(false);
		expect(repos()).toEqual(["ghe.example/o/r"]);
		expect(lines(`${ghLog}.env`)).toEqual([ALL_UNSET]);
	});

	it.each(["x.github.com", "x.tenant.ghe.com", "ghe.example:443", "-x", "a b", "user@ghe.example", ""])(
		"refuses the named host %j without running gh",
		async (host) => {
			const viaHost = await mock.call("gh_api", { path: "user", host }, root);
			expect(viaHost.isError).toBe(true);
			expect(mock.text(viaHost)).toMatch(/^gh api: host /);
			const viaRepo = await typed(root, `${host}/o/r`);
			expect(viaRepo.result.isError).toBe(true);
			expect(viaRepo.text).toMatch(/^gh issue view: (host |repo must be)/);
			expect(lines(ghLog)).toEqual([]);
		},
	);
});

describe("repo without a host", () => {
	it("goes to the host of cwd", async () => {
		const { result } = await typed(checkout({ origin: "https://ghe.example/me/x" }), "o/r", "gh_issue_list");
		expect(result.isError).toBe(false);
		expect(repos()).toEqual(["ghe.example/o/r"]);
	});

	it("is singled out by itself on several hosts", async () => {
		const dir = checkout({ origin: "https://ghe.example/o/x", other: "git@github-work:Team/Tool.git" });
		await typed(dir, "team/TOOL");
		expect(repos()).toEqual(["github.com/team/TOOL"]);
	});

	it.each([
		["several hosts", { a: "https://ghe.example/o/x", b: "https://ghe2.invalid/o/y" }, /none alone has the repository/],
		["an unusable host", { a: "https://ghe.example./o/r" }, /host cannot be used/],
	])("is refused with %s", async (_name, remotes, why) => {
		const { result, text } = await typed(checkout(remotes), "o/r");
		expect(result.isError).toBe(true);
		expect(text).toMatch(/^gh issue view: no host for `repo`: /);
		expect(text).toMatch(why);
		expect(text).toMatch(/Pass it as HOST\/OWNER\/REPO$/);
		expect(lines(ghLog)).toEqual([]);
	});

	it.each([
		["outside a checkout", () => root],
		["without a remote", () => checkout({})],
		["with local remotes only", () => checkout({ origin: "/srv/git/r" })],
	])("stays with gh's default host %s", async (_name, dir) => {
		const { result } = await typed(dir(), "o/r");
		expect(result.isError).toBe(false);
		expect(repos()).toEqual(["o/r"]);
	});

	it("is refused when the remotes cannot be read", async () => {
		const { result, text } = await typed(join(root, "no-such-dir"), "o/r");
		expect(result.isError).toBe(true);
		expect(text).toMatch(/`git remote -v` failed in `cwd`\. Pass it as HOST/);
		expect(lines(ghLog)).toEqual([]);
	});

	it("reports an abort as one", async () => {
		const tool = mock.tools.get("gh_issue_view");
		const result = (await tool?.execute(
			"id",
			{ number: 1, repo: "o/r" },
			AbortSignal.abort(),
			undefined,
			createRecordingContext({ cwd: root }).ctx,
		)) as unknown as Parameters<typeof mock.text>[0];
		expect(mock.text(result)).toMatch(/^gh issue view: `git remote -v`: aborted after [\d.]+s$/);
		expect(lines(ghLog)).toEqual([]);
	});
});

describe("where the reset is asked", () => {
	const limited = async (cwd: string, params: object = {}, mode = "rate") => {
		process.env.FAKE_GH_MODE = mode;
		const result = await mock.call("gh_issue_view", { number: 1, cwd, ...params }, root);
		expect(result.isError).toBe(true);
		return mock.text(result);
	};
	const asked = () => lines(ghLog).filter((line) => line.startsWith("api"));
	const onDefault = "api --method GET -- rate_limit";

	it("asks the host the path picked after gh_api", async () => {
		process.env.FAKE_GH_MODE = "rate";
		await api(checkout({ a: "https://ghe.example/o/x", b: "https://ghe2.invalid/o/r" }));
		expect(asked()).toEqual([sentTo("ghe2.invalid"), sentTo("ghe2.invalid", "rate_limit")]);
	});

	it("asks the host of cwd after a typed tool without repo", async () => {
		expect(await limited(checkout({ origin: "https://ghe.example/o/r" }))).toMatch(/core 0\/5000/);
		expect(asked()).toEqual([sentTo("ghe.example", "rate_limit")]);
	});

	it.each([
		["repo with a host", { repo: "ghe2.invalid/o/r" }, {}, "ghe.example", sentTo("ghe2.invalid", "rate_limit")],
		["repo on the host of cwd", { repo: "o/r" }, {}, "ghe.example", sentTo("ghe.example", "rate_limit")],
		["repo outside a checkout", { repo: "o/r" }, {}, undefined, onDefault],
		["GH_HOST", {}, { GH_HOST: "ghe2.invalid" }, "ghe.example", onDefault],
	])("follows the call with %s", async (_name, params, env, remote, call) => {
		Object.assign(process.env, env);
		const cwd = remote ? checkout({ origin: `https://${remote}/o/r` }) : root;
		expect(await limited(cwd, params)).toMatch(/core 0\/5000/);
		expect(asked()).toEqual([call]);
	});

	it.each([
		["no checkout", () => root, {}],
		["two hosts", () => checkout({ a: "https://ghe.example/o/r", b: "https://ghe2.invalid/o/r" }), {}],
		["GH_REPO", () => checkout({ a: "https://ghe.example/o/r" }), { GH_REPO: "ghe2.invalid/o/r" }],
	])("keeps the failure and asks no one with %s", async (_name, dir, env) => {
		Object.assign(process.env, env);
		const cwd = dir();
		expect(await limited(cwd)).toMatch(
			/^gh issue view: rate limited\nstderr: .*\nrate limit: reset unknown; do not retry$/,
		);
		expect(await limited(cwd, {}, "forbidden")).toMatch(/^gh issue view: forbidden\nstderr: "[^\n]*"$/);
		expect(asked()).toEqual([]);
	});
});

describe("hosts without a stored login", () => {
	const refused =
		/: refused: `gh` has no stored login for that host, so nothing is sent there\. Run `gh auth login`, or name the host in `GH_HOST`$/;
	const logins = () => lines(`${ghLog}.auth`);
	const checked = (host: string) => `auth token --hostname ${host} ${ALL_UNSET}`;
	/** Each way a call can name a host. */
	const ways: [string, (host: string) => Promise<{ isError: boolean; content: { text: string }[] }>][] = [
		["gh_api host", (host) => mock.call("gh_api", { path: "user", host }, root)],
		[
			"a remote for gh_api",
			(host) => mock.call("gh_api", { path: "user" }, checkout({ origin: `https://${host}/o/r` })),
		],
		["HOST/OWNER/REPO", (host) => mock.call("gh_issue_view", { number: 1, repo: `${host}/o/r` }, root)],
		[
			"a remote for repo",
			(host) => mock.call("gh_issue_view", { number: 1, repo: "o/r" }, checkout({ origin: `https://${host}/o/r` })),
		],
	];

	it.each(ways)("are refused before a request, named by %s", async (_name, call) => {
		process.env.FAKE_GH_LOGINS = "ghe.example";
		for (const key of TOKENS) process.env[key] = "synthetic-env-token";
		for (const host of ["stranger.invalid", "x.ghe.example"]) {
			const result = await call(host);
			expect(result.isError).toBe(true);
			expect(mock.text(result as never)).toMatch(refused);
		}
		expect(lines(ghLog)).toEqual([]);
		// Environment tokens are unset for the question, or `gh` answers yes for any host.
		expect(logins()).toEqual([checked("stranger.invalid"), checked("x.ghe.example")]);
	});

	it.each(ways)("are not asked about with a stored login, named by %s", async (_name, call) => {
		process.env.FAKE_GH_LOGINS = "ghe.example";
		const result = await call("ghe.example");
		expect(result.isError, mock.text(result as never)).toBe(false);
		expect(logins()).toEqual([checked("ghe.example")]);
		expect(lines(ghLog)).toHaveLength(1);
	});

	it.each(ways)("asks nothing for github.com and GH_HOST, named by %s", async (_name, call) => {
		process.env.FAKE_GH_LOGINS = "";
		process.env.GH_HOST = "GHE.example";
		for (const host of ["github.com", "ghe.example"]) expect((await call(host)).isError).toBe(false);
		expect(logins()).toEqual([]);
		expect(lines(ghLog)).toHaveLength(2);
	});

	it("asks nothing where gh picks the host", async () => {
		process.env.FAKE_GH_LOGINS = "";
		for (const params of [{ number: 1 }, { number: 1, repo: "o/r" }]) {
			expect((await mock.call("gh_issue_view", params, root)).isError).toBe(false);
		}
		expect(logins()).toEqual([]);
	});

	it("does not fall back to the mirror of a host without a login", async () => {
		process.env.FAKE_GH_LOGINS = "";
		const dir = checkout({ origin: "https://stranger.invalid/o/private", mirror: "https://github.com/o/mirror" });
		expect((await api(dir, "repos/o/private")).text).toMatch(refused);
		expect((await typed(dir, "o/private")).text).toMatch(refused);
		expect(lines(ghLog)).toEqual([]);
	});

	it("keeps no output of the question, which prints the token", async () => {
		process.env.FAKE_GH_LOGINS = "ghe.example";
		const r = await loginCheck("ghe.example", { cwd: root, ghBin: join(FIXTURES, "fake-gh.mjs") });
		expect(r).toMatchObject({ exitCode: 0, stdout: "", stderr: "" });
		expect(r.stdoutDropped).toBeGreaterThan(0);
	});

	it("never shows the token, whatever becomes of the call", async () => {
		process.env.FAKE_GH_LOGINS = "ghe.example";
		const results: unknown[] = [];
		for (const mode of ["ok", "notfound", "rate", "forbidden", "silent"]) {
			process.env.FAKE_GH_MODE = mode;
			results.push((await api(checkout({ origin: "https://ghe.example/o/r" }))).result);
			results.push((await typed(root, "ghe.example/o/r")).result);
		}
		expect(JSON.stringify(results)).not.toContain("stored-login-");
		expect([...lines(ghLog), ...logins()].join("\n")).not.toContain("stored-login-");
	});

	it("keeps a failure whose rate_limit question is refused", async () => {
		process.env.FAKE_GH_LOGINS = "once";
		process.env.FAKE_GH_MODE = "rate";
		const { text } = await api(checkout({ origin: "https://ghe.example/o/r" }));
		expect(text).toMatch(
			/^gh api: rate limited\n.*\nrate limit: reset unknown \(gh api rate_limit failed\); do not retry$/,
		);
		expect(lines(ghLog)).toEqual([sentTo("ghe.example")]);
	});

	it("says what is wrong when the question itself cannot be asked", async () => {
		const host = createToolHost();
		registerGhTools(host.pi, { ghBin: join(root, "no-such-gh") });
		const result = await host.call("gh_api", { path: "user", host: "ghe.example" }, root);
		expect(host.text(result)).toBe("gh api: gh not installed");
	});
});

describe("the argv gate", () => {
	it("accepts a validated host, and the default host only for rate_limit", () => {
		expect(assertReadOnlyArgv(apiArgs("repos/o/r", "ghe.example"))).toBeUndefined();
		expect(assertReadOnlyArgv(apiArgs("rate_limit"))).toBeUndefined();
		expect(assertReadOnlyArgv(apiArgs("repos/o/r"))).toMatch(/needs `--hostname`/);
	});

	it.each([
		"",
		"-X",
		"--",
		"GHE.example",
		"ghe.example:443",
		"ghe.example/x",
		"user@ghe.example",
		"ghe.example ",
		"ghe.example.",
		".ghe.example",
		"ghe example",
		"a\nb",
		`${"a".repeat(250)}.example`,
	])("refuses the host %j", (host) => {
		expect(assertReadOnlyArgv(["api", "--hostname", host, "--method", "GET", "--", "user"])).toMatch(/plain/);
	});

	it("accepts a repo with a validated host", () => {
		for (const repo of ["o/r", "ghe.example/o/r"]) {
			expect(assertReadOnlyArgv(["issue", "list", `--repo=${repo}`])).toBeUndefined();
		}
	});

	it.each([
		["--repo=x.github.com/o/r"],
		["--repo=GHE.example/o/r"],
		["--repo=https://ghe.example/o/r"],
		["--repo=git@ghe.example:o/r"],
		["--repo=a/b/c/d"],
		["--repo=o"],
		["--repo", "ghe.example/o/r"],
		["--repo=o/r", "--repo=ghe.example/o/r"],
	])("refuses a typed argv with %j %j", (...flags) => {
		expect(assertReadOnlyArgv(["issue", "list", ...flags.filter(Boolean)])).toBeTruthy();
	});

	it.each([
		["api", "--hostname"],
		["api", "--hostname", "ghe.example", "--method", "POST", "--", "user"],
		["api", "--hostname", "ghe.example", "--method", "GET", "--", "user", "-f", "a=b"],
		["api", "--hostname=ghe.example", "--method", "GET", "--", "user"],
		["api", "--method", "GET", "--hostname", "ghe.example", "--", "user"],
		["api", "--hostname", "ghe.example", "--method", "GET", "--", "graphql"],
	])("refuses %j", (...argv) => {
		expect(assertReadOnlyArgv(argv)).toBeTruthy();
	});
});
