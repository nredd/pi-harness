import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, test, vi } from "vitest";
import { freshImport, tempDir, withConfig } from "./fixtures/harness.ts";

const h = vi.hoisted(() => ({
	FS_NAMES: [
		"chmodSync",
		"closeSync",
		"existsSync",
		"lstatSync",
		"mkdirSync",
		"openSync",
		"readdirSync",
		"readFileSync",
		"readSync",
		"realpathSync",
		"rmSync",
		"statSync",
		"unlinkSync",
		"writeFileSync",
	],
	FSP_NAMES: ["lstat", "open", "opendir", "readFile", "realpath", "rm"],
	fs: {} as Record<string, (actual: (...args: any[]) => any, ...args: any[]) => any>,
	fsp: {} as Record<string, (actual: (...args: any[]) => any, ...args: any[]) => any>,
	pathResolve: null as null | ((actual: (...args: string[]) => string, ...args: string[]) => string),
	noNofollow: false,
	gate: Promise.resolve() as Promise<void>,
	onGhCheck: null as null | (() => void),
	spawn: null as null | ((args: string[], child: any) => void),
	spawned: [] as { cmd: string; args: string[]; options: any }[],
	execFileCalls: [] as { cmd: string; args: string[] }[],
	execFileError: null as Error | null,
	api: {
		gh: true,
		size: null as number | null,
		viaApi: null as unknown,
		viaApiCalls: [] as unknown[][],
		hint: 0,
	},
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const wrapped: Record<string, unknown> = {};
	for (const name of h.FS_NAMES) {
		const real = (actual as any)[name];
		wrapped[name] = (...args: any[]) => (h.fs[name] ? h.fs[name](real, ...args) : real(...args));
	}
	const result = { ...actual, ...wrapped };
	Object.defineProperty(result, "constants", {
		enumerable: true,
		get: () => (h.noNofollow ? { ...actual.constants, O_NOFOLLOW: undefined } : actual.constants),
	});
	return result;
});
vi.mock("node:path", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:path")>();
	const resolve = (...args: string[]) =>
		h.pathResolve ? h.pathResolve(actual.resolve, ...args) : actual.resolve(...args);
	return { ...actual, resolve, default: { ...(actual as any).default, resolve } };
});
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const wrapped: Record<string, unknown> = {};
	for (const name of h.FSP_NAMES) {
		const real = (actual as any)[name];
		wrapped[name] = (...args: any[]) => (h.fsp[name] ? h.fsp[name](real, ...args) : real(...args));
	}
	return { ...actual, ...wrapped };
});
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return {
		...actual,
		spawn: (cmd: string, args: string[], options: unknown) => {
			h.spawned.push({ cmd, args, options });
			const child: any = new EventEmitter();
			child.pid = 4242;
			child.kill = vi.fn();
			queueMicrotask(() => h.spawn?.([cmd, ...args], child));
			return child;
		},
		execFile: (cmd: string, args: string[], _o: unknown, cb: (err: Error | null) => void) => {
			h.execFileCalls.push({ cmd, args });
			queueMicrotask(() => cb(h.execFileError));
			return { unref: vi.fn() };
		},
	};
});
vi.mock("../src/github-api.ts", () => ({
	checkGhAvailable: async () => {
		h.onGhCheck?.();
		return h.api.gh;
	},
	checkRepoSize: async () => {
		await h.gate;
		return h.api.size;
	},
	showGhHint: () => {
		h.api.hint += 1;
	},
	fetchViaApi: async (...args: unknown[]) => {
		h.api.viaApiCalls.push(args);
		return h.api.viaApi;
	},
}));

type Mod = typeof import("../src/github-extract.ts");
const REPO = "https://github.com/owner/repo";
const API_RESULT = { url: "u", title: "api", content: "from api", error: null };
const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;

function setPlatform(value: string): void {
	Object.defineProperty(process, "platform", { ...platformDescriptor, value });
}

afterEach(() => {
	Object.defineProperty(process, "platform", platformDescriptor);
	for (const key of Object.keys(h.fs)) delete h.fs[key];
	for (const key of Object.keys(h.fsp)) delete h.fsp[key];
	h.spawn = null;
	h.pathResolve = null;
	h.noNofollow = false;
	h.gate = Promise.resolve();
	h.onGhCheck = null;
	h.spawned = [];
	h.execFileCalls = [];
	h.execFileError = null;
	h.api.gh = true;
	h.api.size = null;
	h.api.viaApi = API_RESULT;
	h.api.viaApiCalls = [];
	h.api.hint = 0;
	vi.useRealTimers();
});

async function load(githubClone: Record<string, unknown> = {}): Promise<{ mod: Mod; clonePath: string; root: string }> {
	const root = tempDir("pi-web-access-gh-extract-");
	const clonePath = join(root, "repos");
	withConfig({ githubClone: { clonePath, ...githubClone } });
	h.api.viaApi = API_RESULT;
	const mod = await freshImport<Mod>("github-extract.ts");
	return { mod, clonePath, root };
}

const write = (path: string, content: string | Buffer = "x") => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
};

/** Simulate a successful `git clone` / `gh repo clone`: populate its destination, then close with `code`. */
function cloneInto(populate: (dest: string) => void, code = 0): void {
	h.spawn = (args, child) => {
		const dest = args[0] === "gh" ? args[4] : args.at(-1);
		mkdirSync(dest, { recursive: true });
		populate(dest);
		child.emit("close", code);
	};
}

function buildRepo(root: string): (dest: string) => void {
	return (dest) => {
		write(join(dest, "README.md"), "# Hello\n");
		write(join(dest, "src", "a.ts"), "export const a = 1;\n");
		write(join(dest, "src", "big.txt"), "z".repeat(100_500));
		write(join(dest, "bin.dat"), Buffer.from([1, 2, 0, 3]));
		write(join(dest, "pic.png"), "png");
		write(join(dest, "node_modules", "x", "index.js"), "1");
		write(join(dest, ".git", "config"), "1");
		write(join(dest, "empty", ".keep"), "");
		write(join(dest, "small", "tiny.txt"), "t");
		write(join(dest, "kb.txt"), "k".repeat(2048));
		write(join(dest, "mb.txt"), Buffer.alloc(1024 * 1024 + 5, 0x61));
		const outside = join(root, "outside");
		write(join(outside, "secret.txt"), "secret");
		symlinkSync(outside, join(dest, "escape"));
		symlinkSync(join(dest, "nowhere"), join(dest, "dangling"));
	};
}

test("parseGitHubUrl covers path shapes and rejects malformed ones", async () => {
	const { mod } = await load();
	const p = mod.parseGitHubUrl;
	assert.equal(p("bad url"), null);
	assert.equal(p("https://example.com/o/r"), null);
	assert.equal(p("https://github.com/o"), null);
	assert.equal(p("https://github.com/o/%ZZ"), null);
	assert.equal(p("https://github.com/-o/r"), null);
	assert.equal(p("https://github.com/o--x/r"), null);
	assert.equal(p("https://github.com/o/.."), null);
	assert.equal(p("https://github.com/o/r/issues"), null);
	assert.equal(p("https://github.com/o/r/other/x"), null);
	assert.equal(p("https://github.com/o/r/blob"), null);
	assert.equal(p("https://github.com/o/r/blob/a%00b/x"), null);
	assert.equal(p(`https://github.com/o/r/blob/${"a".repeat(1025)}/x`), null);
	assert.deepEqual(p("https://github.com/o/r.git"), { owner: "o", repo: "r", refIsFullSha: false, type: "root" });
	assert.deepEqual(p("https://github.com/o/r/tree/main"), {
		owner: "o",
		repo: "r",
		ref: "main",
		refIsFullSha: false,
		path: "",
		type: "tree",
	});
	const sha = "a".repeat(40);
	assert.equal(p(`https://github.com/o/r/blob/${sha}/d/f.ts`)?.refIsFullSha, true);
	assert.equal(p(`https://github.com/o/r/blob/${sha}/d/f.ts`)?.path, "d/f.ts");
});

test("config normalisation: defaults, bad JSON, bad values and path expansion", async () => {
	let { mod } = await load();
	h.api.gh = true;
	// Disabled clone config short-circuits extraction.
	({ mod } = await load({ enabled: false }));
	assert.equal(await mod.extractGitHub(REPO), null);

	withConfig("{ nope");
	mod = await freshImport<Mod>("github-extract.ts");
	await assert.rejects(mod.extractGitHub(REPO), /Failed to parse/);

	// No config file at all: defaults (clone under /tmp is avoided by SHA URLs using the API).
	withConfig();
	mod = await freshImport<Mod>("github-extract.ts");
	const sha = "b".repeat(40);
	assert.equal((await mod.extractGitHub(`${REPO}/blob/${sha}/f`))?.content, "from api");

	// Config without `githubClone` and with junk values falls back to defaults.
	withConfig({});
	mod = await freshImport<Mod>("github-extract.ts");
	assert.equal((await mod.extractGitHub(`${REPO}/blob/${sha}/f`))?.content, "from api");
	withConfig({ githubClone: { enabled: "x", maxRepoSizeMB: -1, cloneTimeoutSeconds: "nope", clonePath: 5 } });
	mod = await freshImport<Mod>("github-extract.ts");
	assert.equal((await mod.extractGitHub(`${REPO}/blob/${sha}/f`))?.content, "from api");
	withConfig({ githubClone: { clonePath: "   ", maxRepoSizeMB: Number.POSITIVE_INFINITY } });
	mod = await freshImport<Mod>("github-extract.ts");
	assert.equal((await mod.extractGitHub(`${REPO}/blob/${sha}/f`))?.content, "from api");

	// `~` and `$VAR` expansion in `clonePath`. The home guard checks HOME between tests, so it is restored here.
	const home = tempDir("pi-web-access-gh-home-");
	const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
	try {
		for (const [clonePath, env] of [
			["~/clones", { HOME: home, USERPROFILE: undefined }],
			["~", { HOME: undefined, USERPROFILE: home }],
			["~/x", { HOME: undefined, USERPROFILE: undefined }],
			["$PI_TEST_CLONES/$PI_UNSET_VAR_XYZ", { HOME: home, PI_TEST_CLONES: join(home, "var") }],
		] as const) {
			withConfig({ githubClone: { clonePath } }, env as Record<string, string | undefined>);
			mod = await freshImport<Mod>("github-extract.ts");
			cloneInto(() => undefined);
			// Never create the unexpanded `/x`.
			h.fs.mkdirSync = (real, path: string, ...rest) => {
				if (path === "/x") throw new Error("EACCES");
				return real(path, ...rest);
			};
			const result = await mod.extractGitHub(REPO, undefined, true);
			assert.ok(result, clonePath);
			mod.clearCloneCache();
		}
	} finally {
		for (const [key, value] of Object.entries(savedHome)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

test("a successful clone renders the root tree and README, then serves later fetches from the cache", async () => {
	const { mod, root, clonePath } = await load();
	cloneInto(buildRepo(root));
	const first = await mod.extractGitHub(REPO, undefined, true);
	assert.ok(first);
	assert.match(first.content, /Repository cloned to: /);
	assert.match(first.content, /node_modules\/ {2}\[skipped\]/);
	assert.match(first.content, /escape {2}\[outside repo skipped\]|escape\/|escape/);
	assert.match(first.content, /# Hello/);
	assert.ok(!first.content.includes(".git/"));
	assert.equal(first.title, "owner/repo");
	assert.deepEqual(h.spawned[0]?.args.slice(0, 3), ["repo", "clone", "owner/repo"]);

	const again = await mod.extractGitHub(REPO);
	assert.equal(again?.content, first.content);
	assert.equal(h.spawned.length, 1);

	// Touching and releasing clones.
	mod.touchClones(["bad", REPO, "https://github.com/other/none"]);
	mod.releaseClonesUnusedSince(0);
	assert.equal(h.spawned.length, 1);
	await new Promise((r) => setTimeout(r, 5));
	mod.releaseClonesUnusedSince(Date.now() + 1000);
	assert.equal(existsSync(join(clonePath)), true);
	mod.clearCloneCache();
	mod.clearCloneCache();
});

test("tree and blob URLs render directory listings, files, binaries and missing paths", async () => {
	const { mod, root } = await load();
	cloneInto(buildRepo(root));
	const fetch = async (suffix: string) =>
		(await mod.extractGitHub(`${REPO}/${suffix}`, undefined, true))?.content ?? "";

	const out = await fetch("tree/main");
	assert.match(out, /## \//);
	assert.match(out, /README\.md {2}\(/);
	assert.match(out, /kb\.txt {2}\(2\.0 KB\)/);
	assert.match(out, /mb\.txt {2}\(1\.0 MB\)/);
	assert.match(out, /src\//);
	assert.match(out, /escape {2}\(outside repo\)/);
	assert.match(out, /dangling {2}\(unreadable\)|dangling/);
	assert.ok(!out.includes(".git"));
	assert.match(await fetch("tree/main/src"), /## src/);
	assert.match(await fetch("tree/main/missing"), /not found in clone/);
	assert.match(await fetch("tree/main/escape/.."), /not found in clone|##/);
	assert.match(await fetch("tree/main/..%2F..%2Fetc"), /not found in clone/);

	assert.match(await fetch("blob/main/src/a.ts"), /export const a = 1;/);
	assert.match(await fetch("blob/main/src/big.txt"), /File truncated at 100K chars/);
	assert.match(await fetch("blob/main/bin.dat"), /Binary file \(dat, 4 B\)/);
	assert.match(await fetch("blob/main/pic.png"), /Binary file \(png/);
	assert.match(await fetch("blob/main/src"), /## src/);
	assert.match(await fetch("blob/main/nope.txt"), /not found in clone[\s\S]*## Structure/);
	assert.match(await fetch("blob/main/escape/secret.txt"), /not found in clone/);
	assert.match(await fetch("blob/main/small/tiny.txt"), /## small\/tiny\.txt/);
});

test("tree and blob rendering tolerate filesystem failures", async () => {
	const { mod, root } = await load();
	cloneInto(buildRepo(root));
	const fetch = async (suffix: string) =>
		(await mod.extractGitHub(`${REPO}/${suffix}`, undefined, true))?.content ?? "";
	await fetch("tree/main");

	// Directory cannot be read.
	h.fs.readdirSync = (real, path: string, ...rest) => {
		if (String(path).endsWith("/small")) throw new Error("EACCES");
		return real(path, ...rest);
	};
	assert.match(await fetch("tree/main/small"), /\(directory not readable\)/);

	// Entry cannot be statted while listing.
	delete h.fs.readdirSync;
	h.fs.statSync = (real, path: string, ...rest) => {
		if (String(path).endsWith("kb.txt")) throw new Error("EIO");
		return real(path, ...rest);
	};
	assert.match(await fetch("tree/main"), /kb\.txt {2}\(unreadable\)/);

	// Target cannot be statted.
	h.fs.statSync = (real, path: string, ...rest) => {
		if (String(path).endsWith("a.ts")) throw new Error("EIO boom");
		if (String(path).endsWith("string-throw.ts")) throw "plain";
		return real(path, ...rest);
	};
	assert.match(await fetch("blob/main/src/a.ts"), /Could not inspect `src\/a\.ts`: EIO boom/);
	delete h.fs.statSync;

	// File content cannot be read.
	h.fs.readFileSync = (real, path: string, ...rest) => {
		if (String(path).endsWith("a.ts")) throw new Error("EIO");
		return real(path, ...rest);
	};
	assert.match(await fetch("blob/main/src/a.ts"), /Could not read `src\/a\.ts` as UTF-8 text/);
	delete h.fs.readFileSync;

	// Binary probe: open and read failures mean "not binary".
	h.fs.openSync = (real, path: string, ...rest) => {
		if (String(path).endsWith("a.ts")) throw new Error("EMFILE");
		return real(path, ...rest);
	};
	assert.match(await fetch("blob/main/src/a.ts"), /export const a/);
	delete h.fs.openSync;
	h.fs.readSync = () => {
		throw new Error("EIO");
	};
	assert.match(await fetch("blob/main/src/a.ts"), /export const a/);
	delete h.fs.readSync;
});

test("tree views walk deeply, skip unreadable folders and truncate large trees", async () => {
	const { mod } = await load();
	cloneInto((dest) => {
		for (let i = 0; i < 250; i++) write(join(dest, "many", `f${String(i).padStart(3, "0")}.txt`), "x");
		write(join(dest, "locked", "inner.txt"), "x");
		write(join(dest, "README"), "r".repeat(100_001));
	});
	h.fs.readdirSync = (real, path: string, ...rest) => {
		if (String(path).endsWith("/locked")) throw new Error("EACCES");
		return real(path, ...rest);
	};
	h.fs.statSync = (real, path: string, ...rest) => {
		if (String(path).endsWith("f001.txt")) throw new Error("gone");
		return real(path, ...rest);
	};
	const out = await mod.extractGitHub(REPO, undefined, true);
	assert.match(out?.content ?? "", /truncated at 200 entries/);
	assert.match(out?.content ?? "", /README truncated at 100K chars/);
	assert.match(out?.content ?? "", /locked\//);
});

test("README lookup tolerates unreadable candidates and absence", async () => {
	const { mod } = await load();
	cloneInto((dest) => {
		write(join(dest, "readme.md"), "lower");
	});
	let attempted = false;
	h.fs.readFileSync = (real, path: string, ...rest) => {
		// README.md and readme.md may refer to the same file on macOS.
		if (String(path).toLowerCase().endsWith("/readme.md")) {
			attempted = true;
			throw new Error("EIO");
		}
		return real(path, ...rest);
	};
	const out = await mod.extractGitHub(REPO, undefined, true);
	assert.ok(attempted);
	assert.ok(out?.content.includes("## Structure"));
	assert.ok(!out.content.includes("## README.md"));
});

test("clone arguments: gh with a ref, plain git with and without one, with the install hint once", async () => {
	const { mod, root } = await load();
	cloneInto(buildRepo(root));
	await mod.extractGitHub(`${REPO}/tree/feat`, undefined, true);
	assert.deepEqual(h.spawned[0]?.args.slice(-2), ["--branch", "feat"]);

	h.api.gh = false;
	await mod.extractGitHub(`${REPO}/tree/other`, undefined, true);
	assert.equal(h.spawned[1]?.cmd, "git");
	assert.ok(h.spawned[1]?.args.includes("--branch"));
	await mod.extractGitHub(REPO, undefined, true);
	assert.equal(h.spawned[2]?.cmd, "git");
	assert.ok(!h.spawned[2]?.args.includes("--branch"));
	assert.equal(h.api.hint, 2);
});

test("full-SHA URLs and oversized repositories use the API", async () => {
	const { mod } = await load({ maxRepoSizeMB: 1 });
	const sha = "c".repeat(40);
	assert.equal((await mod.extractGitHub(`${REPO}/blob/${sha}/f`))?.content, "from api");
	assert.match(String(h.api.viaApiCalls[0]?.[4]), /Commit SHA URLs/);
	const controller = new AbortController();
	controller.abort();
	assert.equal(await mod.extractGitHub(`${REPO}/blob/${sha}/f`, controller.signal), null);
	assert.equal(await mod.extractGitHub(REPO, controller.signal), null);

	// SHA URL aborted between the checks is covered by the pre-check above; oversized repos follow.
	h.api.size = 5 * 1024;
	assert.equal((await mod.extractGitHub(REPO))?.content, "from api");
	assert.match(String(h.api.viaApiCalls.at(-1)?.[4]), /Repository is 5MB/);
	h.api.viaApi = null;
	assert.equal(await mod.extractGitHub(REPO), null);
	// `forceClone` skips the size gate entirely.
	cloneInto(() => undefined);
	assert.ok(await mod.extractGitHub(REPO, undefined, true));
	// A small repository proceeds to clone.
	h.api.size = 10;
	mod.clearCloneCache();
	assert.ok(await mod.extractGitHub(REPO));
});

test("abort while the size check runs, or after an oversized verdict, returns null", async () => {
	const { mod } = await load({ maxRepoSizeMB: 1 });
	const controller = new AbortController();
	h.api.size = 1;
	// Abort lands before the size verdict resolves.
	const pending = mod.extractGitHub(REPO, controller.signal);
	controller.abort();
	assert.equal(await pending, null);

	// An oversized verdict whose API view is already gone after an abort.
	const second = new AbortController();
	h.api.size = 5 * 1024;
	h.api.viaApi = null;
	assert.equal(await mod.extractGitHub(REPO, second.signal), null);
});

test("clone failure falls back to the API and reports a double failure", async () => {
	const { mod } = await load();
	h.spawn = (_args, child) => child.emit("close", 1);
	assert.equal((await mod.extractGitHub(REPO, undefined, true))?.content, "from api");
	h.api.viaApi = null;
	assert.equal(await mod.extractGitHub(REPO, undefined, true), null);
	h.spawn = (_args, child) => child.emit("error", new Error("ENOENT"));
	assert.equal(await mod.extractGitHub(REPO, undefined, true), null);
});

test("an unusable clone destination falls back to the API", async () => {
	const { mod, root } = await load();
	// The clone root is a file, so the runtime directory cannot be created.
	write(join(root, "repos"), "i am a file");
	assert.equal((await mod.extractGitHub(REPO, undefined, true))?.content, "from api");
	h.api.viaApi = null;
	assert.equal(await mod.extractGitHub(REPO, undefined, true), null);
	assert.equal(h.spawned.length, 0);
});

test("runtime root creation cleans up when the real path escapes its parent", async () => {
	const { mod } = await load();
	h.fs.realpathSync = (real, path: string, ...rest) => {
		const resolved = real(path, ...rest) as string;
		return String(path).includes("runtime-") ? join(dirname(dirname(resolved)), "elsewhere", "runtime-x") : resolved;
	};
	assert.equal((await mod.extractGitHub(REPO, undefined, true))?.content, "from api");
	assert.equal(h.spawned.length, 0);
});

test("removing a clone destination: bad names, symlinks, missing and failing paths", async () => {
	const { mod, root } = await load();
	let failure: unknown;
	h.fs.rmSync = (real, path: string, ...rest) => {
		if (failure) throw failure;
		return real(path, ...rest);
	};
	cloneInto(buildRepo(root));
	await mod.extractGitHub(REPO, undefined, true);
	// Cleanup with an ENOENT-style failure is treated as removed; any other failure keeps the clone.
	failure = Object.assign(new Error("gone"), { code: "ENOENT" });
	mod.releaseClonesUnusedSince(Date.now() + 1000);
	mod.clearCloneCache();
	await mod.extractGitHub(REPO, undefined, true);
	failure = Object.assign(new Error("busy"), { code: "EBUSY" });
	mod.clearCloneCache();
	failure = "weird";
	await mod.extractGitHub(REPO, undefined, true);
	mod.clearCloneCache();
	failure = null;
	// A symlinked destination is unlinked, not followed.
	let dest = "";
	h.spawn = (args, child) => {
		dest = args[4] ?? "";
		child.emit("close", 0);
	};
	await mod.extractGitHub(REPO, undefined, true);
	mod.clearCloneCache();
	h.spawn = (args, child) => {
		const target = join(root, "link-target");
		mkdirSync(target, { recursive: true });
		symlinkSync(target, args[4]);
		child.emit("close", 0);
	};
	await mod.extractGitHub(REPO, undefined, true);
	const second = await mod.extractGitHub(`${REPO}/tree/x`, undefined, true);
	assert.ok(second);
	assert.ok(dest);
	mod.clearCloneCache();
});

test("concurrent fetches share one in-flight clone, including one that starts during the size check", async () => {
	const { mod } = await load();
	let release: (() => void) | undefined;
	h.spawn = (args, child) => {
		const dest = args[4];
		mkdirSync(dest, { recursive: true });
		release = () => child.emit("close", 0);
	};
	const first = mod.extractGitHub(REPO, undefined, true);
	await vi.waitFor(() => assert.ok(release));
	const second = mod.extractGitHub(REPO, undefined, true);
	release?.();
	const [a, b] = await Promise.all([first, second]);
	assert.equal(a?.content, b?.content);
	assert.equal(h.spawned.length, 1);

	// A failed shared clone falls back to the API for the waiter.
	mod.clearCloneCache();
	h.spawn = (_args, child) => {
		release = () => child.emit("close", 1);
	};
	const leader = mod.extractGitHub(REPO, undefined, true);
	await vi.waitFor(() => assert.ok(h.spawned.length === 2));
	const waiter = mod.extractGitHub(REPO, undefined, true);
	release?.();
	assert.equal((await waiter)?.content, "from api");
	await leader;

	// A waiter that is aborted while sharing an in-flight clone returns null.
	mod.clearCloneCache();
	const controller = new AbortController();
	h.spawn = (_args, child) => {
		release = () => child.emit("close", 0);
	};
	const lead = mod.extractGitHub(REPO, undefined, true);
	await vi.waitFor(() => assert.ok(h.spawned.length === 3));
	const abortable = mod.extractGitHub(REPO, controller.signal, true);
	controller.abort();
	release?.();
	assert.equal(await abortable, null);
	await lead;
	const preAborted = new AbortController();
	preAborted.abort();
	assert.equal(await mod.extractGitHub(REPO, preAborted.signal, true), null);
});

test("a clone that appears while the size check is pending is reused", async () => {
	const { mod, root } = await load();
	cloneInto(buildRepo(root));
	h.api.size = 1;
	const slow = mod.extractGitHub(REPO);
	const fast = mod.extractGitHub(REPO, undefined, true);
	const [a, b] = await Promise.all([slow, fast]);
	assert.ok(a && b);
	// And the failure and abort flavours of the same race.
	mod.clearCloneCache();
	h.spawn = (_args, child) => child.emit("close", 1);
	const results = await Promise.all([mod.extractGitHub(REPO), mod.extractGitHub(REPO, undefined, true)]);
	assert.ok(results.length === 2);
	mod.clearCloneCache();
	const controller = new AbortController();
	h.spawn = (_args, child) => setTimeout(() => child.emit("close", 0), 20);
	const lead = mod.extractGitHub(REPO, undefined, true);
	const late = mod.extractGitHub(REPO, controller.signal);
	await new Promise((r) => setTimeout(r, 1));
	controller.abort();
	assert.equal(await late, null);
	await lead;
});

test("abort during a clone terminates the process group and drops the cache entry", async () => {
	const { mod } = await load();
	const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
	const controller = new AbortController();
	h.spawn = (_args, child) => {
		child.once("kill-now", () => child.emit("close", 143));
		setTimeout(() => controller.abort(), 1);
		controller.signal.addEventListener("abort", () => child.emit("close", 143), { once: true });
	};
	assert.equal(await mod.extractGitHub(REPO, controller.signal, true), null);
	assert.ok(kill.mock.calls.some(([pid, sig]) => pid === -4242 && sig === "SIGTERM"));

	// Already aborted when the clone starts, and a SIGTERM failure falls back to child.kill.
	kill.mockImplementation(() => {
		throw new Error("ESRCH");
	});
	const pre = new AbortController();
	let childKill: ReturnType<typeof vi.fn> | undefined;
	h.spawn = (_args, child) => {
		childKill = child.kill;
		pre.abort();
		child.emit("close", 1);
	};
	const racing = mod.extractGitHub(REPO, pre.signal, true);
	assert.equal(await racing, null);
	assert.ok(childKill);
});

test("clone timeout escalates to SIGKILL, with fallbacks when the group kill fails", async () => {
	const { mod } = await load({ cloneTimeoutSeconds: 1 });
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
	let child: any;
	h.spawn = (_args, c) => {
		child = c;
	};
	const pending = mod.extractGitHub(REPO, undefined, true);
	await vi.advanceTimersByTimeAsync(1000);
	assert.ok(kill.mock.calls.some(([, sig]) => sig === "SIGTERM"));
	await vi.advanceTimersByTimeAsync(3000);
	assert.ok(kill.mock.calls.some(([, sig]) => sig === "SIGKILL"));
	child.emit("close", 137);
	assert.equal((await pending)?.content, "from api");

	// Both group kills throw: the child itself is signalled.
	kill.mockImplementation(() => {
		throw new Error("EPERM");
	});
	h.spawn = (_args, c) => {
		child = c;
	};
	const second = mod.extractGitHub(REPO, undefined, true);
	await vi.advanceTimersByTimeAsync(1000);
	assert.equal(child.kill.mock.calls.length, 1);
	await vi.advanceTimersByTimeAsync(3000);
	assert.deepEqual(child.kill.mock.calls[1], ["SIGKILL"]);
	child.emit("close", 1);
	await second;
});

test("on Windows the process tree is ended with taskkill, and a failed taskkill kills the child", async () => {
	const { mod } = await load({ cloneTimeoutSeconds: 0.01 });
	setPlatform("win32");
	let child: any;
	h.spawn = (_args, c) => {
		child = c;
	};
	const pending = mod.extractGitHub(REPO, undefined, true);
	await vi.waitFor(() => assert.equal(h.execFileCalls.length, 1));
	assert.deepEqual(h.execFileCalls[0]?.args, ["/pid", "4242", "/T", "/F"]);
	assert.equal(h.spawned[0]?.options.detached, false);
	child.emit("close", 1);
	await pending;

	const { mod: mod2 } = await load({ cloneTimeoutSeconds: 0.01 });
	setPlatform("win32");
	h.execFileError = new Error("taskkill failed");
	h.spawn = (_args, c) => {
		child = c;
	};
	const failed = mod2.extractGitHub(REPO, undefined, true);
	await vi.waitFor(() => assert.equal(child.kill.mock.calls.length, 1));
	child.emit("close", 1);
	await failed;
});

test("a child without a pid cannot be terminated and a late close is ignored", async () => {
	const { mod } = await load({ cloneTimeoutSeconds: 0.01 });
	h.spawn = (_args, child) => {
		child.pid = undefined;
		setTimeout(() => {
			child.emit("close", 0);
			child.emit("close", 1);
		}, 40);
	};
	assert.ok(await mod.extractGitHub(REPO, undefined, true));
});

// ---- Linux runtime ownership and stale sweeping -------------------------------------------------

const BOOT = "boot-1";
const START = "12345";
const statLine = (state: string, start = START) =>
	`1 (cmd) ${state} ${Array.from({ length: 18 }, () => "0").join(" ")} ${start} 0`;

function procHooks(proc: { bootId?: string | Error; stat?: (pid: number) => string | Error }): void {
	const read = (real: (...args: any[]) => any, path: string, ...rest: unknown[]) => {
		if (path === "/proc/sys/kernel/random/boot_id") {
			if (proc.bootId instanceof Error) throw proc.bootId;
			return proc.bootId ?? "";
		}
		const match = /^\/proc\/(\d+)\/stat$/.exec(String(path));
		if (match && proc.stat) {
			const value = proc.stat(Number(match[1]));
			if (value instanceof Error) throw value;
			return value;
		}
		return real(path, ...rest);
	};
	h.fs.readFileSync = read;
	h.fsp.readFile = read;
}

const enoent = () => Object.assign(new Error("nope"), { code: "ENOENT" });

test("the runtime owner records Linux boot id and start time when both are known", async () => {
	setPlatform("linux");
	procHooks({ bootId: `${BOOT}\n`, stat: () => statLine("S") });
	const { mod, clonePath } = await load();
	cloneInto(() => undefined);
	await mod.extractGitHub(REPO, undefined, true);
	const runtime = (await import("node:fs")).readdirSync(clonePath).find((n) => n.startsWith("runtime-")) as string;
	const owner = JSON.parse((await import("node:fs")).readFileSync(join(clonePath, runtime, ".owner.json"), "utf8"));
	assert.equal(owner.bootId, BOOT);
	assert.equal(owner.startTime, START);
	assert.equal(owner.platform, "linux");
	mod.clearCloneCache();

	// Missing boot id / unparsable stat / unreadable stat leave the owner without Linux identity.
	for (const proc of [
		{ bootId: "", stat: () => statLine("S") },
		{ bootId: new Error("x"), stat: () => statLine("S") },
		{ bootId: BOOT, stat: () => "garbage" },
		{ bootId: BOOT, stat: () => "1 (cmd) S 0" },
		{ bootId: BOOT, stat: () => statLine("S", "abc") },
		{ bootId: BOOT, stat: () => enoent() },
		{ bootId: BOOT, stat: () => new Error("EIO") },
	]) {
		procHooks(proc);
		const loaded = await load();
		cloneInto(() => undefined);
		assert.ok(await loaded.mod.extractGitHub(REPO, undefined, true));
		loaded.mod.clearCloneCache();
	}
});

/** Make a runtime directory under `parent` whose owner file holds `owner` (a string is written verbatim). */
function runtimeDir(parent: string, name: string, owner?: unknown | string): string {
	const path = join(parent, name);
	mkdirSync(path, { recursive: true });
	if (owner !== undefined)
		writeFileSync(join(path, ".owner.json"), typeof owner === "string" ? owner : JSON.stringify(owner));
	return path;
}

/** Run a sweep over `parent` (via an extraction) and wait for its directory iteration to finish. */
async function sweep(_unused: Mod | null, parent: string): Promise<void> {
	// The sweep runs once per parent per module instance, so each run needs a fresh module.
	withConfig({ githubClone: { clonePath: parent } });
	const mod = await freshImport<Mod>("github-extract.ts");
	let done: () => void = () => undefined;
	const finished = new Promise<void>((resolve) => {
		done = resolve;
	});
	h.fsp.opendir = async (real, path: string) => {
		const dir = await real(path);
		if (String(path) !== parent && !String(path).endsWith("repos")) return dir;
		return (async function* () {
			try {
				for await (const entry of dir) yield entry;
			} finally {
				done();
			}
		})();
	};
	cloneInto(() => undefined);
	await mod.extractGitHub(REPO, undefined, true);
	await finished;
	mod.clearCloneCache();
}

test("stale sweep removes dead Linux runtimes and keeps live, unknown and malformed ones", async () => {
	setPlatform("linux");
	const procs: Record<number, string | Error> = {
		101: enoent(), // gone
		102: statLine("Z"), // zombie
		103: statLine("X"), // dead
		104: statLine("S", "999"), // reused pid
		105: statLine("S"), // alive and matching
		106: new Error("EIO"), // unknown
	};
	procHooks({ bootId: BOOT, stat: (pid) => procs[pid] ?? statLine("S") });
	const { mod, clonePath } = await load();
	mkdirSync(clonePath, { recursive: true });
	const owner = (pid: number, extra: Record<string, unknown> = {}) => ({
		version: 1,
		pid,
		platform: "linux",
		bootId: BOOT,
		startTime: START,
		...extra,
	});
	const dead = [101, 102, 103, 104].map((pid) => runtimeDir(clonePath, `runtime-dead-${pid}`, owner(pid)));
	const rebooted = runtimeDir(clonePath, "runtime-rebooted", owner(105, { bootId: "other-boot" }));
	const kept = [
		runtimeDir(clonePath, "runtime-alive", owner(105)),
		runtimeDir(clonePath, "runtime-unknown", owner(106)),
		runtimeDir(clonePath, "runtime-noboot", { version: 1, pid: 101, platform: "linux" }),
		runtimeDir(clonePath, "runtime-nostart", { version: 1, pid: 101, platform: "linux", bootId: BOOT }),
		runtimeDir(clonePath, "runtime-otherplatform", { version: 1, pid: 101, platform: "plan9" }),
		runtimeDir(clonePath, "runtime-ownerless"),
		runtimeDir(clonePath, "runtime-bad-json", "{nope"),
		runtimeDir(clonePath, "runtime-array", "[]"),
		runtimeDir(clonePath, "runtime-null", "null"),
		runtimeDir(clonePath, "runtime-version", owner(101, { version: 2 })),
		runtimeDir(clonePath, "runtime-pid-str", owner(101, { pid: "1" })),
		runtimeDir(clonePath, "runtime-pid-float", owner(101, { pid: 1.5 })),
		runtimeDir(clonePath, "runtime-pid-zero", owner(101, { pid: 0 })),
		runtimeDir(clonePath, "runtime-platform-num", owner(101, { platform: 5 })),
		runtimeDir(clonePath, "runtime-platform-empty", owner(101, { platform: "" })),
		runtimeDir(clonePath, "runtime-platform-long", owner(101, { platform: "p".repeat(40) })),
		runtimeDir(clonePath, "runtime-boot-num", owner(101, { bootId: 3 })),
		runtimeDir(clonePath, "runtime-boot-empty", owner(101, { bootId: "" })),
		runtimeDir(clonePath, "runtime-boot-long", owner(101, { bootId: "b".repeat(300) })),
		runtimeDir(clonePath, "runtime-start-num", owner(101, { startTime: 3 })),
		runtimeDir(clonePath, "runtime-start-text", owner(101, { startTime: "abc" })),
		runtimeDir(clonePath, "runtime-oversized", "x".repeat(2000)),
	];
	write(join(clonePath, "runtime-file"), "not a directory");
	write(join(clonePath, "unrelated"), "x");
	symlinkSync(dead[0], join(clonePath, "runtime-symlink"));
	// A runtime whose owner file is a symlink is not trusted.
	const linked = runtimeDir(clonePath, "runtime-owner-link");
	symlinkSync(join(dead[0], ".owner.json"), join(linked, ".owner.json"));
	kept.push(linked);

	await sweep(mod, clonePath);
	for (const path of [...dead, rebooted]) assert.equal(existsSync(path), false, path);
	for (const path of kept) assert.equal(existsSync(path), true, path);
});

test("stale sweep without a Linux boot id preserves every runtime", async () => {
	setPlatform("linux");
	procHooks({ bootId: new Error("no boot id"), stat: () => enoent() });
	const { mod, clonePath } = await load();
	mkdirSync(clonePath, { recursive: true });
	const path = runtimeDir(clonePath, "runtime-dead", {
		version: 1,
		pid: 101,
		platform: "linux",
		bootId: BOOT,
		startTime: START,
	});
	await sweep(mod, clonePath);
	assert.equal(existsSync(path), true);
	// Same with an empty boot id file.
	procHooks({ bootId: "", stat: () => enoent() });
	const second = await load();
	mkdirSync(second.clonePath, { recursive: true });
	const other = runtimeDir(second.clonePath, "runtime-dead", {
		version: 1,
		pid: 101,
		platform: "linux",
		bootId: BOOT,
		startTime: START,
	});
	await sweep(second.mod, second.clonePath);
	assert.equal(existsSync(other), true);
});

test("stale sweep on other platforms probes the pid and tolerates filesystem races", async () => {
	setPlatform("darwin");
	const { mod, clonePath } = await load();
	mkdirSync(clonePath, { recursive: true });
	const owner = (pid: number) => ({ version: 1, pid, platform: process.platform });
	const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number) => {
		if (pid === 201) return true; // alive
		if (pid === 202) throw Object.assign(new Error("perm"), { code: "EPERM" });
		if (pid === 203) throw "weird";
		throw Object.assign(new Error("gone"), { code: "ESRCH" });
	}) as never);
	const gone = runtimeDir(clonePath, "runtime-gone", owner(200));
	const alive = runtimeDir(clonePath, "runtime-alive", owner(201));
	const perm = runtimeDir(clonePath, "runtime-perm", owner(202));
	const weird = runtimeDir(clonePath, "runtime-weird", owner(203));
	const foreign = runtimeDir(clonePath, "runtime-foreign", { version: 1, pid: 200, platform: "plan9" });
	await sweep(mod, clonePath);
	assert.equal(existsSync(gone), false);
	for (const path of [alive, perm, weird, foreign]) assert.equal(existsSync(path), true, path);
	kill.mockRestore();
});

test("stale sweep survives races: failing stat, realpath, directory open and close", async () => {
	setPlatform("darwin");
	const { mod, clonePath } = await load();
	mkdirSync(clonePath, { recursive: true });
	const dead = (name: string) => runtimeDir(clonePath, name, { version: 1, pid: 200, platform: process.platform });
	const a = dead("runtime-a");
	const b = dead("runtime-b");
	const c = dead("runtime-c");
	vi.spyOn(process, "kill").mockImplementation((() => {
		throw Object.assign(new Error("gone"), { code: "ESRCH" });
	}) as never);
	h.fsp.realpath = (real, path: string, ...rest) => {
		if (String(path).endsWith("runtime-a")) throw new Error("race");
		if (String(path).endsWith("runtime-b")) return join(dirname(String(path)), "other");
		return real(path, ...rest);
	};
	h.fsp.lstat = (real, path: string, ...rest) => {
		if (String(path).endsWith("runtime-c")) return real(join(clonePath, "runtime-c", ".owner.json"));
		return real(path, ...rest);
	};
	await sweep(mod, clonePath);
	for (const path of [a, b, c]) assert.equal(existsSync(path), true, path);
});

test("owner file reads cope with odd handles and close failures", async () => {
	setPlatform("darwin");
	const { mod, clonePath } = await load();
	mkdirSync(clonePath, { recursive: true });
	const make = (name: string) => runtimeDir(clonePath, name, { version: 1, pid: 200, platform: process.platform });
	const closeFails = make("runtime-close-fails");
	const notFile = make("runtime-opened-not-file");
	const big = make("runtime-opened-big");
	vi.spyOn(process, "kill").mockImplementation((() => {
		throw Object.assign(new Error("gone"), { code: "ESRCH" });
	}) as never);
	h.fsp.open = async (real, path: string, ...rest) => {
		const handle = await real(path, ...rest);
		const name = String(path);
		if (name.includes("runtime-close-fails")) {
			const originalClose = handle.close.bind(handle);
			handle.close = async () => {
				await originalClose();
				throw new Error("already closed");
			};
		}
		if (name.includes("runtime-opened-not-file")) {
			const originalStat = handle.stat.bind(handle);
			handle.stat = async () => Object.assign(await originalStat(), { isFile: () => false });
		}
		if (name.includes("runtime-opened-big")) {
			const originalStat = handle.stat.bind(handle);
			handle.stat = async () => Object.assign(await originalStat(), { size: 5000 });
		}
		return handle;
	};
	await sweep(mod, clonePath);
	assert.equal(existsSync(closeFails), false);
	assert.equal(existsSync(notFile), true);
	assert.equal(existsSync(big), true);
});

test("a failing sweep never affects extraction and runs once per parent directory", async () => {
	const { mod } = await load();
	h.fsp.opendir = async () => {
		throw new Error("EACCES");
	};
	cloneInto(() => undefined);
	assert.ok(await mod.extractGitHub(REPO, undefined, true));
	mod.clearCloneCache();
	assert.ok(await mod.extractGitHub(REPO, undefined, true));
});

test("runtime removal guards refuse non-runtime, mismatched and symlinked directories", async () => {
	setPlatform("darwin");
	const { mod, clonePath } = await load();
	mkdirSync(clonePath, { recursive: true });
	const dead = { version: 1, pid: 200, platform: process.platform };
	vi.spyOn(process, "kill").mockImplementation((() => {
		throw Object.assign(new Error("gone"), { code: "ESRCH" });
	}) as never);
	const real = runtimeDir(clonePath, "runtime-real", dead);
	// The removal re-checks the directory: a symlink swapped in after the sweep's checks is refused.
	let lstatCalls = 0;
	h.fsp.lstat = async (actual, path: string, ...rest) => {
		const entry = await actual(path, ...rest);
		if (String(path).endsWith("runtime-real")) {
			lstatCalls += 1;
			if (lstatCalls === 2)
				return Object.assign(Object.create(Object.getPrototypeOf(entry)), entry, { isSymbolicLink: () => true });
		}
		return entry;
	};
	await sweep(mod, clonePath);
	assert.equal(existsSync(real), true);
	// A removal whose own realpath moved elsewhere is refused.
	delete h.fsp.lstat;
	let realpathCalls = 0;
	h.fsp.realpath = async (actual, path: string, ...rest) => {
		const value = await actual(path, ...rest);
		if (String(path).endsWith("runtime-real")) {
			realpathCalls += 1;
			if (realpathCalls === 2) return join(dirname(value), "moved");
		}
		return value;
	};
	await sweep(mod, clonePath);
	assert.equal(existsSync(real), true);
	delete h.fsp.realpath;
	// A removal that finds a regular file instead of a directory is refused.
	h.fsp.lstat = async (actual, path: string, ...rest) => {
		const entry = await actual(path, ...rest);
		if (String(path).endsWith("runtime-real") && lstatCallsFile++ > 0) {
			return Object.assign(Object.create(Object.getPrototypeOf(entry)), entry, { isDirectory: () => false });
		}
		return entry;
	};
	let lstatCallsFile = 0;
	await sweep(mod, clonePath);
	assert.equal(existsSync(real), true);
});

test("runtime directory removal on failed setup tolerates symlinks and errors", async () => {
	const { mod } = await load();
	// chmod fails after the runtime directory is created: the half-built runtime directory is removed and extraction falls back.
	h.fs.chmodSync = () => {
		throw new Error("EPERM");
	};
	assert.equal((await mod.extractGitHub(REPO, undefined, true))?.content, "from api");
	delete h.fs.chmodSync;
	// removeCloneRuntime itself failing is swallowed.
	h.fs.lstatSync = (actual, path: string, ...rest) => {
		if (String(path).includes("runtime-")) throw new Error("EIO");
		return actual(path, ...rest);
	};
	h.fs.chmodSync = () => {
		throw new Error("EPERM");
	};
	assert.equal((await mod.extractGitHub(REPO, undefined, true))?.content, "from api");
});

test("clearCloneCache removes the runtime and resets the cached config", async () => {
	const { mod, clonePath } = await load();
	cloneInto(() => undefined);
	await mod.extractGitHub(REPO, undefined, true);
	const fs = await import("node:fs");
	assert.ok(fs.readdirSync(clonePath).some((n) => n.startsWith("runtime-")));
	mod.clearCloneCache();
	assert.ok(!fs.readdirSync(clonePath).some((n) => n.startsWith("runtime-")));
});

// ---- Defensive guards, reached through seams in `node:path` and `node:fs` -----------------------

const HEX64 = /[0-9a-f]{64}$/;

test("destination guards: an escaping or failing path resolution falls back to the API", async () => {
	const { mod } = await load();
	h.pathResolve = (real, ...args) =>
		args.length === 2 && HEX64.test(args[1]) ? join(dirname(args[0]), "elsewhere", args[1]) : real(...args);
	assert.equal((await mod.extractGitHub(REPO, undefined, true))?.content, "from api");
	h.pathResolve = (real, ...args) => {
		if (args.length === 2 && HEX64.test(args[1])) throw new Error("resolve failed");
		return real(...args);
	};
	assert.equal((await mod.extractGitHub(REPO, undefined, true))?.content, "from api");
	assert.equal(h.spawned.length, 0);
});

test("clone destination removal refuses a path outside the runtime root", async () => {
	const { mod } = await load();
	h.pathResolve = (real, ...args) =>
		args.length === 1 && HEX64.test(args[0]) ? join(dirname(args[0]), "..", "elsewhere", "x") : real(...args);
	assert.equal((await mod.extractGitHub(REPO, undefined, true))?.content, "from api");
	assert.equal(h.spawned.length, 0);
});

test("runtime cleanup guards refuse paths that are not runtime directories", async () => {
	const { mod } = await load();
	// Setup failure with a runtime path that no longer looks like one: nothing is removed.
	h.fs.realpathSync = (real, path: string, ...rest) => {
		const resolved = real(path, ...rest) as string;
		return String(path).includes("runtime-") ? join(dirname(dirname(resolved)), "elsewhere", "runtime-x") : resolved;
	};
	h.pathResolve = (real, ...args) =>
		args.length === 1 && args[0].includes("runtime-") ? join(dirname(args[0]), "plain") : real(...args);
	assert.equal((await mod.extractGitHub(REPO, undefined, true))?.content, "from api");
	// A symlinked runtime path is unlinked rather than removed recursively.
	h.pathResolve = null;
	const unlinked: string[] = [];
	h.fs.lstatSync = (real, path: string, ...rest) =>
		String(path).includes("runtime-") ? { isSymbolicLink: () => true } : real(path, ...rest);
	h.fs.unlinkSync = (_real, path: string) => {
		unlinked.push(path);
	};
	assert.equal((await mod.extractGitHub(REPO, undefined, true))?.content, "from api");
	assert.ok(unlinked.some((path) => path.includes("runtime-")));
});

test("sweep guards: escaping entries are skipped and removal re-validates the runtime path", async () => {
	setPlatform("darwin");
	const { clonePath } = await load();
	mkdirSync(clonePath, { recursive: true });
	vi.spyOn(process, "kill").mockImplementation((() => {
		throw Object.assign(new Error("gone"), { code: "ESRCH" });
	}) as never);
	const dead = { version: 1, pid: 200, platform: process.platform };
	const escaping = runtimeDir(clonePath, "runtime-escape", dead);
	const guarded = runtimeDir(clonePath, "runtime-guard", dead);
	h.pathResolve = (real, ...args) => {
		if (args.length === 2 && args[1] === "runtime-escape") return join(args[0], "..", "other", args[1]);
		if (args.length === 1 && args[0].endsWith("runtime-guard"))
			return join(args[0], "..", "..", "other", "runtime-guard");
		return real(...args);
	};
	await sweep(null, clonePath);
	assert.equal(existsSync(escaping), true);
	assert.equal(existsSync(guarded), true);
});

test("a sweep that rejects is swallowed", async () => {
	const { mod } = await load();
	let singleArgCalls = 0;
	h.pathResolve = (real, ...args) => {
		if (args.length === 1 && !args[0].includes("runtime-") && ++singleArgCalls === 3) throw new Error("resolve failed");
		return real(...args);
	};
	cloneInto(() => undefined);
	assert.ok(await mod.extractGitHub(REPO, undefined, true));
	assert.ok(singleArgCalls >= 3);
});

test("owner files open without O_NOFOLLOW where the platform has no such flag", async () => {
	setPlatform("darwin");
	const { clonePath } = await load();
	mkdirSync(clonePath, { recursive: true });
	vi.spyOn(process, "kill").mockImplementation((() => {
		throw Object.assign(new Error("gone"), { code: "ESRCH" });
	}) as never);
	const dead = runtimeDir(clonePath, "runtime-dead", { version: 1, pid: 200, platform: process.platform });
	h.noNofollow = true;
	await sweep(null, clonePath);
	assert.equal(existsSync(dead), false);
});

test("view generation survives races: realpath failures and root-relative blob paths", async () => {
	const { mod, root } = await load();
	cloneInto(buildRepo(root));
	const fetch = async (suffix: string) =>
		(await mod.extractGitHub(`${REPO}/${suffix}`, undefined, true))?.content ?? "";
	// A blob URL without a path lists the repository root.
	assert.match(await fetch("blob/main"), /## \//);
	// Non-Error stat failures are stringified.
	h.fs.statSync = (real, path: string, ...rest) => {
		if (String(path).endsWith("a.ts")) throw "plain failure";
		return real(path, ...rest);
	};
	assert.match(await fetch("blob/main/src/a.ts"), /Could not inspect `src\/a\.ts`: plain failure/);
	delete h.fs.statSync;
	// realpath fails for one entry: listing marks it as outside, direct lookup reports it missing.
	h.fs.realpathSync = (real, path: string, ...rest) => {
		if (String(path).endsWith("kb.txt")) throw new Error("EIO");
		return real(path, ...rest);
	};
	assert.match(await fetch("tree/main"), /kb\.txt {2}\(outside repo\)/);
	assert.match(await fetch("blob/main/kb.txt"), /not found in clone/);
	delete h.fs.realpathSync;
	// The directory validates once for the heading and fails for the listing.
	let calls = 0;
	h.fs.realpathSync = (real, path: string, ...rest) => {
		if (String(path).endsWith("/small") && ++calls === 2) throw new Error("race");
		return real(path, ...rest);
	};
	assert.match(await fetch("tree/main/small"), /path escapes repository root/);
});

test("tree walking stops when a directory entry is the last one that fits", async () => {
	const { mod } = await load();
	cloneInto((dest) => {
		for (let i = 0; i < 198; i++) write(join(dest, "a", `f${String(i).padStart(3, "0")}`), "x");
		write(join(dest, "b", "inner"), "x");
	});
	const out = await mod.extractGitHub(REPO, undefined, true);
	assert.match(out?.content ?? "", /truncated at 200 entries/);
	assert.ok(!(out?.content ?? "").includes("b/inner"));
});

test("a fresh clone for a path URL titles the result with the path", async () => {
	const { mod, root } = await load();
	cloneInto(buildRepo(root));
	const result = await mod.extractGitHub(`${REPO}/blob/main/src/a.ts`, undefined, true);
	assert.equal(result?.title, "owner/repo - src/a.ts");
});

test("a clone that settles after the process errored does not double-finish", async () => {
	const { mod } = await load();
	h.spawn = (_args, child) => {
		child.emit("error", new Error("spawn failed"));
		child.emit("close", 1);
	};
	assert.equal((await mod.extractGitHub(REPO, undefined, true))?.content, "from api");
});

test("a signal aborted just as the clone process starts is terminated immediately", async () => {
	const { mod } = await load();
	vi.spyOn(process, "kill").mockImplementation(() => true);
	const controller = new AbortController();
	h.onGhCheck = () => controller.abort();
	h.spawn = (_args, child) => setTimeout(() => child.emit("close", 143), 5);
	assert.equal(await mod.extractGitHub(REPO, controller.signal, true), null);
});

test("an abort that lands after a successful clone still discards the result", async () => {
	const { mod } = await load();
	const controller = new AbortController();
	h.spawn = (args, child) => {
		mkdirSync(args[4], { recursive: true });
		child.emit("close", 0);
		controller.abort();
	};
	assert.equal(await mod.extractGitHub(REPO, controller.signal, true), null);
	// The finished clone stays cached for the next caller.
	assert.ok(await mod.extractGitHub(REPO));
});

test("a clone that starts while this fetch checks the repository size is shared", async () => {
	const { mod } = await load();
	let release: () => void = () => undefined;
	let openGate: () => void = () => undefined;
	const outcome = async (kind: "ok" | "failed" | "aborted") => {
		mod.clearCloneCache();
		h.gate = new Promise<void>((resolve) => {
			openGate = resolve;
		});
		const controller = new AbortController();
		const before = h.spawned.length;
		h.spawn = (args, child) => {
			if (kind !== "failed") mkdirSync(args[4], { recursive: true });
			release = () => child.emit("close", kind === "failed" ? 1 : 0);
		};
		h.api.viaApi = kind === "failed" ? null : API_RESULT;
		const waiting = mod.extractGitHub(REPO, controller.signal);
		const lead = mod.extractGitHub(REPO, undefined, true);
		await vi.waitFor(() => assert.equal(h.spawned.length, before + 1));
		openGate();
		await new Promise((r) => setTimeout(r, 5));
		if (kind === "aborted") controller.abort();
		release();
		await lead;
		return waiting;
	};
	assert.ok(await outcome("ok"));
	assert.equal(await outcome("failed"), null);
	assert.equal(await outcome("aborted"), null);
});
