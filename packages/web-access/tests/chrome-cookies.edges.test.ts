import assert from "node:assert/strict";
import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { freshImport, tempDir, withConfig } from "./fixtures/harness.ts";

type Mod = typeof import("../src/chrome-cookies.ts");
type Row = Record<string, unknown>;
type ExecResult = { stdout?: string; error?: { code?: string | number } };
type Backend = "ok" | "enoent" | "fail" | "badjson" | "notarray" | "empty";

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;

/** Everything the module's collaborators are told to do in one test. */
interface World {
	db: (sql: string) => Row[];
	sqlite: "ok" | "throw" | "import-fails" | "warns";
	cli: Backend;
	python: Backend;
	exec: (cmd: string, args: string[]) => ExecResult | undefined;
	execThrows: boolean;
	realpathThrows: boolean;
	execCalls: string[];
}

let world: World;

function resetWorld(): void {
	world = {
		db: defaultDb([]),
		sqlite: "ok",
		cli: "ok",
		python: "ok",
		exec: () => undefined,
		execThrows: false,
		realpathThrows: false,
		execCalls: [],
	};
}

function defaultDb(rows: Row[], options: { version?: unknown; columns?: string[] } = {}): World["db"] {
	const columns = options.columns ?? ["path", "expires_utc"];
	return (sql) => {
		if (sql.startsWith("SELECT value FROM meta")) {
			return "version" in options
				? options.version === undefined
					? []
					: [{ value: options.version }]
				: [{ value: 24 }];
		}
		if (sql.startsWith("PRAGMA table_info")) return columns.map((name) => ({ name }));
		if (sql.startsWith("SELECT DISTINCT name"))
			return [...new Set(rows.map((row) => row.name))].map((name) => ({ name }));
		return rows;
	};
}

function backendResult(mode: Backend, sql: string): ExecResult {
	switch (mode) {
		case "enoent":
			return { error: { code: "ENOENT" } };
		case "fail":
			return { error: { code: 1 } };
		case "badjson":
			return { stdout: "{ nope" };
		case "notarray":
			return { stdout: "{}" };
		case "empty":
			return { stdout: "" };
		default:
			try {
				return { stdout: JSON.stringify(world.db(sql)) };
			} catch {
				return { error: { code: 1 } };
			}
	}
}

/** (Re-)register the `node:sqlite` stand-in; the mock registry caches factory results, so each mode needs a fresh one. */
function installSqliteMock(): void {
	vi.doMock("node:sqlite", () => {
		if (world.sqlite === "import-fails") throw new Error("no sqlite");
		if (world.sqlite === "warns") {
			process.emitWarning("SQLite is an experimental feature and might change at any time");
			process.emitWarning(new Error("other warning"));
			process.emitWarning(undefined as never);
		}
		return {
			DatabaseSync: class {
				prepare(sql: string) {
					return {
						all: () => {
							if (world.sqlite === "throw") throw new Error("query failed");
							return world.db(sql);
						},
					};
				}
				close() {}
			},
		};
	});
}

function useSqlite(mode: World["sqlite"]): void {
	world.sqlite = mode;
	installSqliteMock();
}

function installMocks(): void {
	vi.doMock("node:child_process", () => ({
		execFile: (cmd: string, args: string[], _options: unknown, callback: (error: unknown, stdout?: string) => void) => {
			world.execCalls.push(cmd);
			if (world.execThrows) throw new Error("spawn failed");
			let result = world.exec(cmd, args);
			if (!result) {
				if (cmd === "sqlite3") result = backendResult(world.cli, args[3]);
				else if (cmd === "python3") result = backendResult(world.python, args[3]);
				else if (cmd === "security") result = { stdout: "pw\n" };
				else result = { error: { code: 1 } };
			}
			const outcome = result;
			queueMicrotask(() =>
				outcome.error
					? callback(Object.assign(new Error("exec failed"), outcome.error))
					: callback(null, outcome.stdout ?? ""),
			);
		},
	}));
	installSqliteMock();
	vi.doMock("node:fs", async (importOriginal) => {
		const actual = await importOriginal<typeof import("node:fs")>();
		return {
			...actual,
			// Directory enumeration can deliver Profile 2 before Profile 02.
			readdirSync: (path: string, options: { withFileTypes: true }) =>
				actual.readdirSync(path, options).sort((a, b) => b.name.localeCompare(a.name, "en")),
			realpathSync: Object.assign(
				(...args: Parameters<typeof actual.realpathSync>) => {
					if (world.realpathThrows) throw new Error("raced");
					return actual.realpathSync(...args);
				},
				{ native: actual.realpathSync.native },
			),
		};
	});
}

beforeEach(() => {
	resetWorld();
	installMocks();
});

afterEach(() => {
	Object.defineProperty(process, "platform", realPlatform);
	vi.doUnmock("node:child_process");
	vi.doUnmock("node:sqlite");
	vi.doUnmock("node:fs");
	vi.doUnmock("../src/utils.ts");
	vi.restoreAllMocks();
});

type Platform = "darwin" | "linux" | "win32";

const BASES: Record<Platform, Record<string, string>> = {
	darwin: {
		chrome: "Library/Application Support/Google/Chrome",
		brave: "Library/Application Support/BraveSoftware/Brave-Browser",
	},
	linux: { chrome: ".config/google-chrome", chromium: ".config/chromium" },
	win32: { chrome: "AppData/Local/Google/Chrome/User Data", edge: "AppData/Local/Microsoft/Edge/User Data" },
};

interface Setup {
	platform: Platform;
	home: string;
}

function setup(platform: Platform, env: Record<string, string | undefined> = {}): Setup {
	const home = tempDir("pi-chrome-cookies-home-");
	withConfig(
		{ allowBrowserCookies: true },
		{
			LOCALAPPDATA: undefined,
			XDG_CURRENT_DESKTOP: undefined,
			KDE_FULL_SESSION: undefined,
			PI_WEB_ACCESS_DISABLE_NODE_SQLITE: undefined,
			...env,
		},
	);
	Object.defineProperty(process, "platform", { value: platform });
	// The home guard forbids mutating HOME, so the module is handed the fixture home instead.
	vi.doMock("../src/utils.ts", async (importOriginal) => ({
		...(await importOriginal<typeof import("../src/utils.ts")>()),
		userHome: () => home,
	}));
	return { platform, home };
}

function addProfile(s: Setup, profile = "Default", browser = "chrome", sidecars = false): string {
	const base = join(s.home, BASES[s.platform][browser]);
	const dbPath = s.platform === "win32" ? join(base, profile, "Network", "Cookies") : join(base, profile, "Cookies");
	mkdirSync(dirname(dbPath), { recursive: true });
	writeFileSync(dbPath, "database");
	if (sidecars) {
		writeFileSync(`${dbPath}-wal`, "wal");
		writeFileSync(`${dbPath}-shm`, "shm");
	}
	return dbPath;
}

async function load(): Promise<Mod> {
	return await freshImport<Mod>("chrome-cookies.ts");
}

function encryptCbc(value: string, password: string, iterations: number, hash = false): string {
	const key = pbkdf2Sync(password, "saltysalt", iterations, 16, "sha1");
	const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
	const plain = hash ? Buffer.concat([Buffer.alloc(32, 1), Buffer.from(value)]) : Buffer.from(value);
	return Buffer.concat([Buffer.from("v10"), cipher.update(plain), cipher.final()])
		.toString("hex")
		.toUpperCase();
}

function encryptGcm(value: string, key: Buffer, hashHost?: string, version = "v10"): string {
	const nonce = Buffer.alloc(12, 7);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	const plain = hashHost
		? Buffer.concat([createHash("sha256").update(hashHost).digest(), Buffer.from(value)])
		: Buffer.from(value);
	return Buffer.concat([Buffer.from(version), nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()])
		.toString("hex")
		.toUpperCase();
}

const row = (name: string, extra: Row = {}): Row => ({ name, value: "", host_key: ".google.com", path: "/", ...extra });
const HOSTS = ["gemini.google.com", "www.google.com", "localhost"];

async function run(mod: Mod, options: Partial<Parameters<Mod["getBrowserCookiesForHosts"]>[0]> = {}) {
	const result = await mod.getBrowserCookiesForHosts({ hosts: HOSTS, browser: "chrome", ...options });
	return {
		result,
		diagnostic: mod.getLastBrowserCookieDiagnostic(),
		details: mod.getLastGoogleCookieDiagnosticDetails(),
	};
}

test("unsupported platforms and unusable host lists are diagnosed", async () => {
	const s = setup("darwin");
	Object.defineProperty(process, "platform", { value: "freebsd" });
	const mod = await load();
	assert.equal(await mod.getGoogleCookies(), null);
	assert.match(mod.getLastGoogleCookieDiagnostic() ?? "", /unsupported on this platform/);
	assert.equal(await mod.getGoogleCookies({ browser: "chrome" }), null);
	assert.match(mod.getLastGoogleCookieDiagnostic() ?? "", /preset 'chrome' is not supported/);
	Object.defineProperty(process, "platform", { value: s.platform });
	assert.equal(await mod.getBrowserCookiesForHosts({ hosts: [" ", ""] }), null);
	assert.match(mod.getLastGoogleCookieDiagnostic() ?? "", /No valid cookie hosts/);
	assert.equal(await mod.getBrowserCookiesForHosts({ hosts: HOSTS, browser: "brave", profile: "../x" }), null);
	assert.match(mod.getLastGoogleCookieDiagnostic() ?? "", /profile directory name/);
});

test("macOS extraction decrypts, filters by request path and reports the cookie header", async () => {
	const s = setup("darwin");
	addProfile(s, "Default", "chrome", true);
	world.db = defaultDb(
		[
			row("plain", { value: "visible", path: "/" }),
			row("secret", { encrypted_value_hex: encryptCbc("decrypted", "pw", 1003, true), path: "/app" }),
			row("nopath", { value: "x", path: 5 }),
			row("other", { value: "y", path: "/elsewhere" }),
			row("", { value: "z" }),
			{ name: 5, value: "z" },
			row("emptyhex", { encrypted_value_hex: "" }),
			row("nothex", { encrypted_value_hex: "zz" }),
			row("garbage", { encrypted_value_hex: "AABBCC" }),
			row("empty", { encrypted_value_hex: Buffer.from("v10").toString("hex") }),
			row("dupe", { value: "first" }),
			row("dupe", { value: "second" }),
		],
		{ columns: ["path", "expires_utc", "top_frame_site_key", "partition_key", "is_partitioned"] },
	);
	const mod = await load();
	const { result } = await run(mod, { requestUrl: new URL("https://gemini.google.com/app/page") });
	assert.deepEqual(result?.cookies, { plain: "visible", secret: "decrypted", nopath: "x", dupe: "first" });
	assert.equal(result?.cookieHeader, "secret=decrypted; plain=visible; nopath=x; dupe=first; dupe=second");
	const bare = await run(mod);
	assert.equal(bare.result?.cookieHeader, undefined);
});

test("rows without path or expiry columns still query", async () => {
	const s = setup("darwin");
	addProfile(s);
	world.db = defaultDb([row("a", { value: "1" })], { columns: [] });
	const sql: string[] = [];
	const inner = world.db;
	world.db = (query) => {
		sql.push(query);
		return inner(query);
	};
	const mod = await load();
	const { result } = await run(mod, { requestUrl: new URL("https://www.google.com/"), cookieNames: ["a", "", "b"] });
	assert.deepEqual(result?.cookies, { a: "1" });
	assert.match(sql.at(-1) ?? "", /'\/' AS path.*0 AS expires_utc/);
	assert.match(sql.at(-1) ?? "", /name IN \('a', 'b'\)/);
});

test("required cookies are preflighted and diagnosed", async () => {
	const s = setup("darwin");
	addProfile(s);
	const mod = await load();
	world.db = defaultDb([row("other", { value: "x" })]);
	let outcome = await run(mod, { requiredCookies: ["needed"], requiredLabel: "Gemini" });
	assert.equal(outcome.result, null);
	assert.match(outcome.diagnostic ?? "", /required Gemini cookies/);
	outcome = await run(mod, { requiredCookies: ["needed"] });
	assert.match(outcome.diagnostic ?? "", /required browser cookies/);
	outcome = await run(mod, { requiredCookies: [" ", 5 as never] });
	assert.equal(outcome.result?.cookies.other, "x");

	// Present in the preflight but absent from the rows, so extraction ends without the cookie.
	world.db = (sql) => {
		const base = defaultDb([row("needed")])(sql);
		return sql.startsWith("SELECT name, value") ? [row("other", { value: "x" })] : base;
	};
	outcome = await run(mod, { requiredCookies: ["needed"] });
	assert.match(outcome.diagnostic ?? "", /Required Gemini cookies were not available/);
	assert.equal(outcome.details?.attempts[0].status, "missing-required-cookies");
});

test("undecryptable required cookies are reported as decryption failures", async () => {
	const s = setup("darwin");
	addProfile(s);
	world.db = defaultDb([row("needed", { encrypted_value_hex: encryptCbc("x", "wrong", 1003) })]);
	const mod = await load();
	const outcome = await run(mod, { requiredCookies: ["needed"] });
	assert.match(outcome.diagnostic ?? "", /Required browser cookies could not be decrypted/);
	assert.equal(outcome.details?.attempts[0].status, "decryption-failed");
	world.db = defaultDb([row("needed", { encrypted_value_hex: encryptCbc("x", "wrong", 1003) })]);
	const labelled = await run(mod, { requiredCookies: ["needed"], requiredLabel: "Gemini" });
	assert.match(labelled.diagnostic ?? "", /Required Gemini cookies could not be decrypted/);
});

test("profiles without host cookies, or without any cookie database, are reported", async () => {
	const s = setup("darwin");
	const mod = await load();
	let outcome = await run(mod);
	assert.match(outcome.diagnostic ?? "", /No detected Chromium profile contains a cookie database/);
	outcome = await run(mod, { profile: "Profile 9" });
	assert.match(outcome.diagnostic ?? "", /profile 'Profile 9' does not contain a cookie database/);
	addProfile(s);
	world.db = defaultDb([]);
	outcome = await run(mod);
	assert.match(outcome.diagnostic ?? "", /contains cookies for the requested host/);
	assert.equal(outcome.details?.attempts[0].status, "no-host-cookies");
	outcome = await run(mod, { requestUrl: new URL("https://www.google.com/") });
	assert.match(outcome.diagnostic ?? "", /contains cookies for the requested URL/);
});

test("profiles are listed in a stable order", async () => {
	const s = setup("darwin");
	for (const profile of ["Zeta", "Alpha", "Person 1", "Profile 10", "Profile 2", "Profile 02", "Default"])
		addProfile(s, profile);
	mkdirSync(join(s.home, BASES.darwin.chrome, "NoCookies"), { recursive: true });
	writeFileSync(join(s.home, BASES.darwin.chrome, "stray-file"), "x");
	world.db = defaultDb([]);
	const mod = await load();
	const { details } = await run(mod, { browser: "chrome" });
	assert.deepEqual(
		details?.attempts.map((attempt) => attempt.profile),
		["Default", "Profile 02", "Profile 2", "Profile 10", "Person 1", "Alpha", "Zeta"],
	);
	const empty = setup("darwin");
	mkdirSync(join(empty.home, BASES.darwin.chrome), { recursive: true });
	const fresh = await load();
	assert.equal((await run(fresh)).details?.attempts[0]?.profile, "Default");
});

test("profile roots are protected against symlink escapes and races", async () => {
	const s = setup("darwin");
	const outside = join(tempDir("pi-chrome-outside-"), "Elsewhere");
	mkdirSync(outside, { recursive: true });
	writeFileSync(join(outside, "Cookies"), "x");
	mkdirSync(join(s.home, BASES.darwin.chrome), { recursive: true });
	symlinkSync(outside, join(s.home, BASES.darwin.chrome, "Linked"));
	const mod = await load();
	let outcome = await run(mod, { profile: "Linked" });
	assert.match(outcome.diagnostic ?? "", /must resolve inside the browser profile root/);
	addProfile(s, "Racy");
	world.realpathThrows = true;
	outcome = await run(mod, { profile: "Racy" });
	assert.equal(outcome.details?.attempts[0].status, "missing-database");
});

test("sqlite failures surface as backend diagnostics", async () => {
	const s = setup("darwin");
	addProfile(s);
	const mod = await load();
	useSqlite("throw");
	world.cli = "enoent";
	world.python = "enoent";
	let outcome = await run(mod, { requiredCookies: ["needed"] });
	assert.equal(outcome.details?.attempts[0].status, "sqlite-query-failed");
	assert.match(outcome.diagnostic ?? "", /SQLite query failed/);
	for (const [sqlite, cli, python, expected] of [
		["import-fails", "enoent", "enoent", "sqlite-unavailable"],
		["import-fails", "fail", "enoent", "sqlite-query-failed"],
		["import-fails", "enoent", "fail", "sqlite-query-failed"],
		["import-fails", "badjson", "notarray", "sqlite-query-failed"],
		["ok", "ok", "ok", "ok"],
	] as const) {
		useSqlite(sqlite);
		world.cli = cli;
		world.python = python;
		world.db = defaultDb([row("needed", { value: "v" })]);
		const fresh = await load();
		outcome = await run(fresh, { requiredCookies: ["needed"] });
		if (expected === "ok") assert.equal(outcome.result?.cookies.needed, "v");
		else assert.equal(outcome.details?.attempts[0].status, expected, `${cli}/${python}`);
	}
});

test("the sqlite CLI and python fallbacks parse their output", async () => {
	const s = setup("darwin", { PI_WEB_ACCESS_DISABLE_NODE_SQLITE: "1" });
	addProfile(s);
	world.db = defaultDb([row("a", { value: "1" })]);
	for (const [cli, python] of [
		["ok", "fail"],
		["empty", "ok"],
		["notarray", "ok"],
		["badjson", "ok"],
		["fail", "ok"],
		["enoent", "ok"],
		["enoent", "empty"],
		["enoent", "notarray"],
		["enoent", "badjson"],
	] as const) {
		world.cli = cli;
		world.python = python;
		const mod = await load();
		const { result } = await run(mod);
		// The first backend that answers wins, even with an empty result.
		const winner = cli === "ok" || cli === "empty" ? cli : python;
		assert.equal(result?.cookies.a, winner === "ok" ? "1" : undefined, `${cli}/${python}`);
	}
});

test("meta versions are read from numbers, strings or defaulted", async () => {
	const s = setup("darwin");
	addProfile(s);
	// Versions from 24 on prefix the plaintext with a hash that must be stripped.
	for (const version of [24.9, "24", "23", "junk", undefined, {}]) {
		const hashed = version === 24.9 || version === "24";
		world.db = defaultDb([row("a", { encrypted_value_hex: encryptCbc("decrypted", "pw", 1003, hashed) })], { version });
		const mod = await load();
		const { result } = await run(mod);
		assert.equal(result?.cookies.a, "decrypted", String(version));
	}
	world.db = (sql) => {
		if (sql.startsWith("SELECT value FROM meta")) throw new Error("no meta table");
		return defaultDb([row("a", { value: "plain" })])(sql);
	};
	world.cli = "fail";
	world.python = "fail";
	const mod = await load();
	assert.equal((await run(mod)).result?.cookies.a, "plain");
	useSqlite("import-fails");
	world.cli = "enoent";
	world.python = "enoent";
	const unavailable = await load();
	const outcome = await run(unavailable);
	assert.equal(outcome.details?.attempts[0].status, "sqlite-unavailable");
});

test("failed row and column queries are reported", async () => {
	const s = setup("darwin");
	addProfile(s);
	const mod = await load();
	for (const [needle, status] of [
		["PRAGMA", "sqlite-query-failed"],
		["SELECT name, value", "sqlite-query-failed"],
	] as const) {
		useSqlite("ok");
		const inner = defaultDb([row("a", { value: "1" })]);
		world.db = (sql) => {
			if (sql.startsWith(needle)) throw new Error("bad query");
			return inner(sql);
		};
		world.cli = "fail";
		world.python = "fail";
		const outcome = await run(mod);
		assert.equal(outcome.details?.attempts.at(-1)?.status, status);
	}
	useSqlite("import-fails");
	world.cli = "enoent";
	world.python = "enoent";
	world.db = (sql) => {
		if (sql.startsWith("SELECT value FROM meta")) return [{ value: 24 }];
		throw new Error("unavailable");
	};
	world.cli = "ok";
	const flaky = await run(await load());
	assert.ok(flaky.result === null);
});

test("an unavailable backend after the version check is reported", async () => {
	const s = setup("darwin");
	addProfile(s);
	let calls = 0;
	world.db = (sql) =>
		sql.startsWith("SELECT value FROM meta") ? [{ value: 24 }] : defaultDb([row("a", { value: "1" })])(sql);
	useSqlite("import-fails");
	world.cli = "ok";
	world.exec = (cmd) => {
		if (cmd !== "sqlite3") return undefined;
		calls++;
		return calls === 1 ? { stdout: JSON.stringify([{ value: 24 }]) } : { error: { code: "ENOENT" } };
	};
	world.python = "enoent";
	const outcome = await run(await load());
	assert.equal(outcome.details?.attempts.at(-1)?.status, "sqlite-unavailable");
	assert.match(outcome.diagnostic ?? "", /SQLite backend unavailable/);
});

test("node sqlite import warnings are filtered without hiding others", async () => {
	const s = setup("darwin");
	addProfile(s);
	useSqlite("warns");
	world.db = defaultDb([row("a", { value: "1" })]);
	const emit = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
	const mod = await load();
	assert.equal((await run(mod)).result?.cookies.a, "1");
	const forwarded = emit.mock.calls.map(([warning]) => (warning as Error | undefined)?.message);
	assert.deepEqual(forwarded, ["other warning", undefined]);
});

test("Linux reads Secret Service, falls back to KWallet and then the default password", async () => {
	const s = setup("linux", { XDG_CURRENT_DESKTOP: "KDE", PI_ALLOW_BROWSER_COOKIES: "1" });
	addProfile(s, "Default", "chromium");
	world.db = defaultDb([row("needed", { encrypted_value_hex: encryptCbc("secret", "kde-pw", 1) })]);
	world.exec = (cmd) => {
		if (cmd === "secret-tool") return { stdout: "service-pw\n" };
		if (cmd === "kwallet-query") return { stdout: "kde-pw\n" };
		return undefined;
	};
	const mod = await load();
	let outcome = await run(mod, { requiredCookies: ["needed"], browser: "chromium" });
	assert.equal(outcome.result?.cookies.needed, "secret");

	// A cached Secret Service password that cannot decrypt, a failing KWallet and a wrong KWallet password.
	for (const kwallet of [{ error: { code: 1 } }, { stdout: "wrong\n" }, { stdout: "" }]) {
		world.exec = (cmd) => {
			if (cmd === "secret-tool") return { stdout: "service-pw\n" };
			if (cmd === "kwallet-query") return kwallet;
			return undefined;
		};
		const fresh = await load();
		outcome = await run(fresh, { requiredCookies: ["needed"], browser: "chromium" });
		assert.equal(outcome.result, null);
		assert.match(outcome.diagnostic ?? "", /Could not read Chromium KWallet|could not be decrypted/);
	}

	// Neither store has a password: the documented default is used.
	world.db = defaultDb([row("needed", { encrypted_value_hex: encryptCbc("peanut", "peanuts", 1) })]);
	world.exec = () => ({ error: { code: 1 } });
	const peanuts = await load();
	outcome = await run(peanuts, { requiredCookies: ["needed"], browser: "chromium" });
	assert.equal(outcome.result?.cookies.needed, "peanut");
	world.exec = (cmd) => (cmd === "secret-tool" ? { error: { code: 1 } } : { stdout: "" });
	assert.equal((await run(await load(), { browser: "chromium" })).result?.cookies.needed, "peanut");
	const plain = setup("linux");
	addProfile(plain, "Default", "chromium");
	world.exec = () => ({ error: { code: 1 } });
	assert.equal((await run(await load(), { browser: "chromium" })).result?.cookies.needed, "peanut");
	// Not a KDE session: KWallet is never queried.
	world.execCalls.length = 0;
	await run(await load(), { browser: "chromium" });
	assert.ok(!world.execCalls.includes("kwallet-query"));
});

test("a password lookup that throws is not cached and propagates", async () => {
	const s = setup("linux");
	addProfile(s, "Default", "chromium");
	world.execThrows = true;
	const mod = await load();
	await expect(run(mod, { browser: "chromium" })).rejects.toThrow("spawn failed");
	world.execThrows = false;
	world.exec = () => ({ stdout: "pw" });
	world.db = defaultDb([row("a", { value: "1" })]);
	assert.equal((await run(mod, { browser: "chromium" })).result?.cookies.a, "1");
});

test("macOS password lookups handle failures and empty output", async () => {
	const s = setup("darwin");
	addProfile(s);
	world.db = defaultDb([row("a", { encrypted_value_hex: encryptCbc("x", "pw", 1003) })]);
	for (const result of [{ error: { code: 1 } }, { stdout: "  \n" }]) {
		world.exec = () => result;
		const outcome = await run(await load());
		assert.equal(outcome.result, null);
		assert.equal(outcome.details?.attempts[0].status, "password-read-failed");
		assert.match(outcome.diagnostic ?? "", /Could not read Chrome cookie encryption password/);
	}
	// A successful lookup is cached for the next call.
	world.exec = () => ({ stdout: "pw" });
	const mod = await load();
	assert.equal((await run(mod)).result?.cookies.a, "x");
	world.execCalls.length = 0;
	assert.equal((await run(mod)).result?.cookies.a, "x");
	assert.ok(!world.execCalls.includes("security"));
});

test("cookie value decryption rejects malformed ciphertext", async () => {
	const s = setup("darwin");
	addProfile(s);
	const key = pbkdf2Sync("pw", "saltysalt", 1003, 16, "sha1");
	const raw = (parts: Buffer[]) => Buffer.concat([Buffer.from("v10"), ...parts]).toString("hex");
	const aligned = (plain: Buffer, pad: boolean) => {
		const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
		cipher.setAutoPadding(pad);
		return Buffer.concat([cipher.update(plain), cipher.final()]);
	};
	world.db = defaultDb([
		row("tooshort", { encrypted_value_hex: "AABB" }),
		row("unaligned", { encrypted_value_hex: raw([Buffer.alloc(5)]) }),
		row("zeropad", { encrypted_value_hex: raw([aligned(Buffer.alloc(16, 0), false)]) }),
		row("bigpad", { encrypted_value_hex: raw([aligned(Buffer.alloc(16, 0x30), false)]) }),
		row("invalidutf8", {
			encrypted_value_hex: raw([aligned(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.alloc(14, 14)]), false)]),
		}),
		row("control", { encrypted_value_hex: encryptCbc("\u0001\u0002ok", "pw", 1003) }),
		row("short", { encrypted_value_hex: encryptCbc("s", "pw", 1003) }),
	]);
	const outcome = await run(await load());
	assert.deepEqual(Object.keys(outcome.result?.cookies ?? {}).sort(), ["bigpad", "control", "short"]);
	assert.equal(outcome.result?.cookies.control, "ok");
});

test("Windows extraction decrypts v10 values with the DPAPI-protected key", async () => {
	const s = setup("win32");
	addProfile(s, "Default", "chrome", true);
	const key = Buffer.alloc(32, 9);
	const base = join(s.home, BASES.win32.chrome);
	writeFileSync(
		join(base, "Local State"),
		JSON.stringify({
			os_crypt: { encrypted_key: Buffer.concat([Buffer.from("DPAPI"), Buffer.from("protected")]).toString("base64") },
		}),
	);
	world.exec = (cmd) => (cmd === "powershell.exe" ? { stdout: `${key.toString("base64")}\n` } : undefined);
	world.db = defaultDb([
		row("hashed", { encrypted_value_hex: encryptGcm("value", key, "google.com") }),
		row("short", { encrypted_value_hex: encryptGcm("v", key) }),
		row("tiny", { encrypted_value_hex: "763130" }),
		row("tampered", { encrypted_value_hex: encryptGcm("x", key).replace(/.{2}$/, "00") }),
	]);
	const mod = await load();
	let outcome = await run(mod);
	assert.equal(outcome.result?.cookies.hashed, "value");
	assert.equal(outcome.result?.cookies.short, "v");
	world.db = defaultDb([row("old", { encrypted_value_hex: encryptGcm("old", key) })], { version: 23 });
	outcome = await run(await load());
	assert.equal(outcome.result?.cookies.old, "old");
	world.db = defaultDb([row("hashed", { encrypted_value_hex: encryptGcm("v", key, "google.com") })], { version: 23 });
	outcome = await run(await load());
	assert.notEqual(outcome.result?.cookies.hashed, "v");
	world.db = defaultDb([row("appbound", { encrypted_value_hex: encryptGcm("x", key, undefined, "v20") })]);
	outcome = await run(await load(), { requiredCookies: ["appbound"] });
	assert.match(outcome.diagnostic ?? "", /app-bound cookies are not supported/);
});

test("Windows key discovery tolerates every failure mode", async () => {
	const s = setup("win32", { LOCALAPPDATA: undefined });
	addProfile(s);
	const base = join(s.home, BASES.win32.chrome);
	world.db = defaultDb([row("a", { encrypted_value_hex: encryptGcm("x", Buffer.alloc(32, 9)) })]);
	const dpapi = (payload: string) => Buffer.concat([Buffer.from("DPAPI"), Buffer.from(payload)]).toString("base64");
	const states: unknown[] = [
		undefined,
		"{ nope",
		{ os_crypt: {} },
		{ os_crypt: { encrypted_key: Buffer.from("NOTDPAPI").toString("base64") } },
		{ os_crypt: { encrypted_key: dpapi("x") } },
	];
	for (const [index, state] of states.entries()) {
		if (state !== undefined)
			writeFileSync(join(base, "Local State"), typeof state === "string" ? state : JSON.stringify(state));
		world.exec = (cmd) => {
			if (cmd !== "powershell.exe") return undefined;
			return index === 4 ? { error: { code: 1 } } : { stdout: Buffer.alloc(16).toString("base64") };
		};
		const outcome = await run(await load());
		assert.equal(outcome.result, null);
		assert.equal(outcome.details?.attempts[0].status, "password-read-failed");
		assert.match(outcome.diagnostic ?? "", /Windows cookie encryption key/);
	}
	// A key of the wrong length is rejected too.
	writeFileSync(join(base, "Local State"), JSON.stringify({ os_crypt: { encrypted_key: dpapi("x") } }));
	world.exec = (cmd) => (cmd === "powershell.exe" ? { stdout: Buffer.alloc(16).toString("base64") } : undefined);
	assert.equal((await run(await load())).result, null);
});

test("Windows honors LOCALAPPDATA when present", async () => {
	const s = setup("win32");
	const local = tempDir("pi-chrome-localappdata-");
	process.env.LOCALAPPDATA = local;
	const dbPath = join(local, "Google/Chrome/User Data/Default/Network/Cookies");
	mkdirSync(dirname(dbPath), { recursive: true });
	writeFileSync(dbPath, "database");
	const outcome = await run(await load(), { browser: "chrome" });
	assert.match(outcome.diagnostic ?? "", /Windows cookie encryption key/);
	assert.equal(s.platform, "win32");
});

test("blank profile names are ignored and odd column rows tolerated", async () => {
	const s = setup("darwin");
	addProfile(s);
	world.db = (sql) => {
		if (sql.startsWith("PRAGMA")) return [{ name: 5 }, { name: "path" }];
		if (sql.startsWith("SELECT DISTINCT")) return [{ name: 5 }, { name: "needed" }];
		return defaultDb([row("needed", { value: "v" })])(sql);
	};
	const { result } = await run(await load(), { profile: "  ", requiredCookies: ["needed"] });
	assert.equal(result?.cookies.needed, "v");
});
