import assert from "node:assert/strict";
import { constants, existsSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test, vi } from "vitest";
import { freshImport, withConfig } from "./fixtures/harness.ts";

type Storage = typeof import("../src/storage.ts");
type Hook = (original: (...args: unknown[]) => unknown, ...args: unknown[]) => unknown;

// Every `node:fs` function the storage module calls can be intercepted per test; the rest pass straight through.
const state = vi.hoisted(() => ({
	hooks: new Map<string, Hook>(),
	constants: undefined as Record<string, unknown> | undefined,
}));
const hooks = state.hooks;

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const wrapped: Record<string, unknown> = { ...actual };
	for (const [name, value] of Object.entries(actual)) {
		if (typeof value !== "function") continue;
		wrapped[name] = (...args: unknown[]) => {
			const hook = hooks.get(name);
			return hook ? hook(value as never, ...args) : (value as (...a: unknown[]) => unknown)(...args);
		};
	}
	// Read at import time by the module under test, so the override must be consulted on every property access.
	wrapped.constants = new Proxy(
		{ ...actual.constants },
		{
			get: (target, key) => (state.constants ? state.constants[key as string] : target[key as keyof typeof target]),
		},
	);
	return { ...wrapped, default: wrapped };
});

afterEach(() => {
	hooks.clear();
	state.constants = undefined;
	vi.restoreAllMocks();
});

const load = async (env: Record<string, string | undefined> = {}) => {
	const dir = withConfig(undefined, env);
	const storage = await freshImport<Storage>("storage.ts");
	return { storage, dir, cache: storage.getFetchCacheDir() };
};

const fetchData = (id: string, content = "hello", extra: Record<string, unknown> = {}) => ({
	id,
	type: "fetch" as const,
	timestamp: Date.now(),
	urls: [{ url: `https://e.com/${id}`, title: "T", content, error: null, ...extra }],
});

/** A Stats object whose fields or methods are overridden, keeping the rest of the prototype chain. */
const patched = (stat: unknown, patch: Record<string, unknown>) => Object.assign(Object.create(stat as object), patch);

/** Throws a non-Error value. */
const raw = (value: unknown) => () => {
	throw value;
};

const fail = (message: string | unknown) => () => {
	throw typeof message === "string" ? new Error(message) : message;
};

/** Run `fn` the first `count` times it is called with a matching predicate, passing everything else through. */
function once(name: string, replacement: Hook, count = 1) {
	let remaining = count;
	hooks.set(name, (original, ...args) => (remaining-- > 0 ? replacement(original, ...args) : original(...args)));
}

const journal = (ctx: unknown[]) => ({
	sessionManager: { getBranch: () => ctx.map((data) => ({ type: "custom", customType: "web-search-results", data })) },
});

test("metadata is truncated and kept for unavailable results", async () => {
	const { storage } = await load();
	const long = "x".repeat(9000);
	const data = fetchData("meta", "body", { mimeType: "text/html", status: 200, duration: 5, title: long });
	const session = storage.storeFetchedContentResult("meta", data as never);
	assert.equal(session.urlMetadata?.[0]?.title.length, 8195);
	storage.storeResult("gone", {
		id: "gone",
		type: "fetch",
		timestamp: Date.now(),
		urlMetadata: session.urlMetadata,
		fetchCache: { version: 1, key: "no/slash.json", storedAt: 1 },
	});
	const result = storage.getResult("gone");
	assert.equal(result?.urls?.[0]?.mimeType, "text/html");
	assert.equal(result?.urls?.[0]?.status, 200);
	assert.equal(result?.urls?.[0]?.duration, 5);
	assert.match(result?.urls?.[0]?.error ?? "", /missing or expired/);
});

test("fetch results without a cache reference report why", async () => {
	const { storage } = await load();
	storage.storeResult("a", { id: "a", type: "fetch", timestamp: Date.now(), fetchCacheError: "disk full" });
	assert.equal(storage.getResult("a")?.urls?.length, 0);
	storage.storeResult("b", {
		id: "b",
		type: "fetch",
		timestamp: Date.now(),
		urlMetadata: [{ url: "u", title: "t", error: null, contentLength: 1 }],
	});
	assert.match(storage.getResult("b")?.urls?.[0]?.error ?? "", /unavailable/);
	storage.storeResult("c", {
		id: "c",
		type: "fetch",
		timestamp: Date.now(),
		urlMetadata: [{ url: "u", title: "t", error: null, contentLength: 1 }],
		fetchCacheError: "boom",
	});
	assert.match(storage.getResult("c")?.urls?.[0]?.error ?? "", /boom/);
});

test("cached content that is invalid or unreadable degrades to an error entry", async () => {
	const { storage, cache } = await load();
	const session = storage.storeFetchedContentResult("inv", fetchData("inv") as never);
	const file = join(cache, "inv.json");
	for (const body of [JSON.stringify({ id: "other", type: "fetch", timestamp: Date.now(), urls: [] }), "[]", "null"]) {
		writeFileSync(file, body);
		storage.storeResult("inv", { ...session });
		assert.match(storage.getResult("inv")?.urls?.[0]?.error ?? "", /invalid/);
	}
	storage.storeResult("inv", { ...session });
	hooks.set("readFileSync", raw("not an Error"));
	assert.match(storage.getResult("inv")?.urls?.[0]?.error ?? "", /could not be read: not an Error/);
});

test("a missing cache directory reads as missing content", async () => {
	const { storage, cache } = await load();
	const session = storage.storeFetchedContentResult("m", fetchData("m") as never);
	const { rmSync } = await import("node:fs");
	rmSync(cache, { recursive: true });
	storage.storeResult("m", { ...session });
	assert.match(storage.getResult("m")?.urls?.[0]?.error ?? "", /missing or expired/);
});

test("deleting a result removes its cache file and tolerates invalid or absent entries", async () => {
	const { storage, cache } = await load();
	storage.storeFetchedContentResult("d", fetchData("d") as never);
	assert.equal(existsSync(join(cache, "d.json")), true);
	assert.equal(storage.deleteResult("d"), true);
	assert.equal(existsSync(join(cache, "d.json")), false);
	// Cache file already gone, then an entry whose key is not a valid file name.
	storage.storeResult("e", {
		id: "e",
		type: "fetch",
		timestamp: Date.now(),
		fetchCache: { version: 1, key: "e.json", storedAt: 1 },
	});
	assert.equal(storage.deleteResult("e"), true);
	storage.storeResult("f", {
		id: "f",
		type: "fetch",
		timestamp: Date.now(),
		fetchCache: { version: 1, key: "../f.json", storedAt: 1 },
	});
	assert.equal(storage.deleteResult("f"), true);
	assert.equal(storage.deleteResult("nope"), false);
});

test("deleting a result leaves a cache entry that is not a regular file", async () => {
	const { storage, cache } = await load();
	storage.storeFetchedContentResult("s", fetchData("s") as never);
	const { rmSync, mkdirSync } = await import("node:fs");
	rmSync(join(cache, "s.json"));
	mkdirSync(join(cache, "s.json"));
	assert.equal(storage.deleteResult("s"), true);
	assert.equal(existsSync(join(cache, "s.json")), true);
});

test("result holders release, drop and delete according to how many sessions hold them", async () => {
	const { storage } = await load();
	const put = (id: string) => storage.storeResult(id, { id, type: "search", timestamp: Date.now(), queries: [] });
	put("x");
	storage.releaseResults(["x"]);
	assert.equal(storage.getResult("x"), null);
	put("y");
	storage.holdResults(["y", "y"]);
	storage.deleteHeldResult("y");
	assert.notEqual(storage.getResult("y"), null);
	storage.deleteHeldResult("y");
	assert.equal(storage.getResult("y"), null);
	put("z");
	storage.deleteHeldResult("z");
	assert.equal(storage.getResult("z"), null);
});

test("session journals load only valid, unexpired entries and reuse live results", async () => {
	const { storage } = await load();
	const now = Date.now();
	const valid = { id: "ok", type: "search", timestamp: now, queries: [] };
	const entries = [
		null,
		"text",
		{ id: "", type: "search", timestamp: now, queries: [] },
		{ id: "n", type: "bogus", timestamp: now },
		{ id: "n", type: "search", timestamp: "now", queries: [] },
		{ id: "n", type: "search", timestamp: now },
		{ id: "old", type: "search", timestamp: now - 2 * 3600_000, queries: [] },
		{ id: "f1", type: "fetch", timestamp: now, urls: [null] },
		{ id: "f2", type: "fetch", timestamp: now },
		{ id: "f3", type: "fetch", timestamp: now, urlMetadata: "x" },
		{ id: "f4", type: "fetch", timestamp: now, urlMetadata: [null] },
		...[
			{ url: 1 },
			{ title: 1 },
			{ error: 1 },
			{ contentLength: "1" },
			{ contentLength: Number.NaN },
			{ contentLength: -1 },
			{ mimeType: 1 },
			{ status: "1" },
			{ duration: "1" },
		].map((patch, i) => ({
			id: `m${i}`,
			type: "fetch",
			timestamp: now,
			urlMetadata: [{ url: "u", title: "t", error: null, contentLength: 1, ...patch }],
		})),
		{ id: "r1", type: "fetch", timestamp: now, urlMetadata: [], fetchCache: null },
		{ id: "r2", type: "fetch", timestamp: now, urlMetadata: [], fetchCache: [] },
		{
			id: "r3",
			type: "fetch",
			timestamp: now,
			urlMetadata: [],
			fetchCache: { version: 2, key: "a.json", storedAt: 1 },
		},
		{ id: "r4", type: "fetch", timestamp: now, urlMetadata: [], fetchCache: { version: 1, key: 5, storedAt: 1 } },
		{ id: "r5", type: "fetch", timestamp: now, urlMetadata: [], fetchCache: { version: 1, key: "bad", storedAt: 1 } },
		{
			id: "r6",
			type: "fetch",
			timestamp: now,
			urlMetadata: [],
			fetchCache: { version: 1, key: "a.json", storedAt: "1" },
		},
		{ id: "r7", type: "fetch", timestamp: now, urlMetadata: [], fetchCacheError: 5 },
		{ id: "a1", type: "research", timestamp: now },
		{ id: "a2", type: "research", timestamp: now, artifact: 5 },
		valid,
		{ id: "a3", type: "research", timestamp: now, artifact: {} },
		{ id: "ok2", type: "fetch", timestamp: now, urlMetadata: [], fetchCacheError: "e" },
	];
	const loaded = storage.loadSessionResults(journal(entries) as never);
	assert.deepEqual(
		loaded.map((entry) => entry.id),
		["ok", "a3", "ok2"],
	);
	// A second restore hands back the live in-memory object instead of the journal copy.
	const again = storage.loadSessionResults(journal([{ ...valid, queries: [{ query: "journal" }] }]) as never);
	assert.equal(again[0], loaded[0]);
	storage.restoreFromSession(journal([valid]) as never);
	assert.equal(storage.getAllResults().length, 1);
});

const pointer = (id: string) => ({
	id,
	type: "fetch" as const,
	timestamp: Date.now(),
	urlMetadata: [{ url: "u", title: "t", error: null, contentLength: 1 }],
	fetchCache: { version: 1 as const, key: `${id}.json`, storedAt: 1 },
});

test("cache path problems surface as cache write and read errors, not crashes", async () => {
	const { dir } = await load();
	writeFileSync(join(dir, "blocker"), "x");
	const blocked = await load({ PI_WEB_ACCESS_CACHE_ROOT: join(dir, "blocker") });
	const session = blocked.storage.storeFetchedContentResult("b", fetchData("b") as never);
	assert.match(session.fetchCacheError ?? "", /Failed to write fetched content cache/);
	blocked.storage.pruneExpiredFetchCache();
	// The cache root is a file, so even a lookup cannot stat the directory.
	blocked.storage.storeResult("q", pointer("q"));
	assert.match(blocked.storage.getResult("q")?.urls?.[0]?.error ?? "", /ENOTDIR/);
});

test("a cache path that is a file is not a safe directory", async () => {
	const { storage, cache } = await load();
	storage.storeFetchedContentResult("seed", fetchData("seed") as never);
	const { rmSync } = await import("node:fs");
	rmSync(cache, { recursive: true });
	writeFileSync(cache, "file where the directory belongs");
	storage.storeResult("n", pointer("n"));
	assert.match(storage.getResult("n")?.urls?.[0]?.error ?? "", /not a safe directory/);
});

test("non-Error write failures are reported as text", async () => {
	const { storage } = await load();
	hooks.set("mkdirSync", raw("string cause"));
	const session = storage.storeFetchedContentResult("t", fetchData("t") as never);
	assert.match(session.fetchCacheError ?? "", /: string cause$/);
});

test("oversized entries are refused before touching the disk", async () => {
	const { storage } = await load();
	vi.spyOn(Buffer, "byteLength").mockReturnValueOnce(2 ** 40);
	const session = storage.storeFetchedContentResult("big", fetchData("big") as never);
	assert.match(session.fetchCacheError ?? "", /exceeds 134217728 bytes/);
});

test("directory identity changes are detected while opening and securing", async () => {
	const { storage } = await load();
	storage.storeFetchedContentResult("seed", fetchData("seed") as never);
	// fstat of the opened directory reports a different inode.
	once("fstatSync", (original, ...args) => patched(original(...args), { ino: -1, isDirectory: () => true }));
	assert.match(
		storage.storeFetchedContentResult("o", fetchData("o") as never).fetchCacheError ?? "",
		/directory changed while opening/,
	);
	// The directory stops being a directory after securing it.
	let calls = 0;
	hooks.set("lstatSync", (original, ...args) => {
		const stat = original(...args) as { isDirectory(): boolean };
		return ++calls === 2 ? Object.assign(Object.create(stat), { isDirectory: () => false }) : stat;
	});
	assert.match(
		storage.storeFetchedContentResult("p", fetchData("p") as never).fetchCacheError ?? "",
		/changed while securing it/,
	);
});

test("cache entry identity changes are detected while reading", async () => {
	const { storage } = await load();
	const session = storage.storeFetchedContentResult("r", fetchData("r") as never);
	// fstat of the opened entry is not a file; the descriptor must still be closed.
	const closed: unknown[] = [];
	hooks.set("closeSync", (original, ...args) => {
		closed.push(args[0]);
		return original(...args);
	});
	// The first fstat belongs to the directory check, the second to the entry.
	once("fstatSync", (original, ...args) => patched(original(...args), { isFile: () => false }), 2);
	storage.storeResult("r", { ...session });
	assert.match(storage.getResult("r")?.urls?.[0]?.error ?? "", /changed while opening/);
	assert.ok(closed.length > 0);
});

test("windows-style platforms skip descriptor-based directory checks", async () => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	Object.defineProperty(process, "platform", { value: "win32" });
	try {
		const { storage } = await load();
		hooks.set("fchmodSync", fail("EPERM"));
		const session = storage.storeFetchedContentResult("w", fetchData("w") as never);
		assert.ok(session.fetchCache);
	} finally {
		Object.defineProperty(process, "platform", platform as PropertyDescriptor);
	}
});

test("missing O_DIRECTORY and O_NOFOLLOW constants fall back to zero flags", async () => {
	state.constants = { ...constants, O_DIRECTORY: undefined, O_NOFOLLOW: undefined };
	const { storage } = await load();
	const r = storage.storeFetchedContentResult("c", fetchData("c") as never);
	assert.ok(r.fetchCache, r.fetchCacheError);
});

test("fchmod failures on a real platform are fatal for the write", async () => {
	const { storage } = await load();
	hooks.set("fchmodSync", fail("EPERM"));
	assert.match(storage.storeFetchedContentResult("h", fetchData("h") as never).fetchCacheError ?? "", /EPERM/);
});

test("pruning removes expired files, honours limits and survives removal failures", async () => {
	const { storage, cache } = await load();
	const names = ["a", "b", "c"];
	for (const name of names) storage.storeFetchedContentResult(name, fetchData(name) as never);
	const same = new Date(Date.now() - 1000);
	for (const name of names) utimesSync(join(cache, `${name}.json`), same, same);
	// Equal mtimes sort by name, so "a" goes first.
	storage.pruneExpiredFetchCache(Date.now(), { maxEntries: 2 });
	assert.deepEqual(readdirSync(cache).sort(), ["b.json", "c.json"]);

	// Every removal fails: the loop gives up once each file was attempted.
	hooks.set("unlinkSync", fail("EBUSY"));
	storage.pruneExpiredFetchCache(Date.now(), { maxEntries: 1 });
	assert.deepEqual(readdirSync(cache).sort(), ["b.json", "c.json"]);
	hooks.delete("unlinkSync");

	// An expired file that cannot be removed aborts the prune.
	const old = new Date(Date.now() - 2 * 3600_000);
	utimesSync(join(cache, "b.json"), old, old);
	hooks.set("unlinkSync", fail("EBUSY"));
	storage.pruneExpiredFetchCache(Date.now(), { maxEntries: 1 });
	assert.ok(existsSync(join(cache, "b.json")));
});

test("pruning tolerates unlistable and unsafe cache directories", async () => {
	const { storage } = await load();
	storage.storeFetchedContentResult("a", fetchData("a") as never);
	hooks.set("readdirSync", fail("EIO"));
	storage.pruneExpiredFetchCache();
	hooks.clear();
	hooks.set("lstatSync", fail("EIO"));
	storage.pruneExpiredFetchCache();
});

test("removal refuses a cache directory that stopped being a directory", async () => {
	const { storage, cache } = await load();
	storage.storeFetchedContentResult("a", fetchData("a") as never);
	const old = new Date(Date.now() - 2 * 3600_000);
	utimesSync(join(cache, "a.json"), old, old);
	let calls = 0;
	hooks.set("lstatSync", (original, ...args) => {
		const stat = original(...args);
		return String(args[0]) === cache && ++calls > 2 ? patched(stat, { isDirectory: () => false }) : stat;
	});
	storage.pruneExpiredFetchCache();
	hooks.clear();
	assert.equal(existsSync(join(cache, "a.json")), true);
});

test("removal refuses entries that were swapped or whose directory vanished", async () => {
	const { storage, cache } = await load();
	for (const name of ["a", "b"]) storage.storeFetchedContentResult(name, fetchData(name) as never);
	const old = new Date(Date.now() - 2 * 3600_000);
	// Directory lstat fails inside removal only (the first calls belong to the safe-directory check).
	for (const name of ["a", "b"]) utimesSync(join(cache, `${name}.json`), old, old);
	let calls = 0;
	hooks.set("lstatSync", (original, ...args) => {
		if (String(args[0]) === cache && ++calls > 2) throw new Error("gone");
		return original(...args);
	});
	storage.pruneExpiredFetchCache();
	hooks.clear();
	assert.equal(existsSync(join(cache, "a.json")), true);

	// The entry's inode changes between listing and removal.
	let swapped = false;
	hooks.set("lstatSync", (original, ...args) => {
		const stat = original(...args) as object;
		if (String(args[0]).endsWith("a.json") && swapped)
			return patched(stat, { ino: -5, isFile: () => true, isSymbolicLink: () => false });
		if (String(args[0]).endsWith("a.json")) swapped = true;
		return stat;
	});
	storage.pruneExpiredFetchCache();
	hooks.clear();
	assert.equal(existsSync(join(cache, "a.json")), true);

	// The entry vanished before removal: that counts as removed.
	hooks.set("lstatSync", (original, ...args) => {
		if (String(args[0]).endsWith("b.json") && swapped) {
			swapped = false;
			return original(...args);
		}
		if (String(args[0]).endsWith("b.json")) throw Object.assign(new Error("gone"), { code: "ENOENT" });
		return original(...args);
	});
	storage.pruneExpiredFetchCache();
});

test("reserving space and verifying the written entry can fail", async () => {
	const { storage, cache } = await load();
	// Pruning during reservation cannot list the directory.
	storage.storeFetchedContentResult("seed", fetchData("seed") as never);
	hooks.set("readdirSync", fail("EIO"));
	assert.match(
		storage.storeFetchedContentResult("r1", fetchData("r1") as never).fetchCacheError ?? "",
		/could not reserve space/,
	);
	hooks.clear();

	// The final path is a different file after the rename.
	let afterRename = false;
	hooks.set("renameSync", (original, ...args) => {
		afterRename = true;
		return original(...args);
	});
	hooks.set("lstatSync", (original, ...args) => {
		const stat = original(...args) as object;
		return afterRename && String(args[0]).endsWith("r2.json") ? patched(stat, { ino: -9, isFile: () => true }) : stat;
	});
	assert.match(
		storage.storeFetchedContentResult("r2", fetchData("r2") as never).fetchCacheError ?? "",
		/changed after writing/,
	);
	hooks.clear();

	// The post-write prune cannot list the directory.
	hooks.set("renameSync", (original, ...args) => {
		const result = original(...args);
		hooks.set("readdirSync", fail("EIO"));
		return result;
	});
	assert.match(
		storage.storeFetchedContentResult("r3", fetchData("r3") as never).fetchCacheError ?? "",
		/could not meet its limits/,
	);
	hooks.clear();
	assert.equal(existsSync(join(cache, "r3.json")), false);
});

test("a failed write closes its descriptor and removes the temp file", async () => {
	const { storage, cache } = await load();
	hooks.set("fsyncSync", fail("EIO"));
	assert.match(storage.storeFetchedContentResult("w", fetchData("w") as never).fetchCacheError ?? "", /EIO/);
	assert.deepEqual(readdirSync(cache), []);
	hooks.clear();

	// Opening the temp file fails before any temp file exists.
	hooks.set("openSync", (original, ...args) => {
		if (String(args[0]).endsWith(".tmp")) throw new Error("EEXIST");
		return original(...args);
	});
	assert.match(storage.storeFetchedContentResult("v", fetchData("v") as never).fetchCacheError ?? "", /EEXIST/);
	hooks.clear();

	// closeSync failing while cleaning up must not mask the original error.
	hooks.set("fsyncSync", fail("EIO"));
	let closes = 0;
	hooks.set("closeSync", (original, ...args) => {
		if (++closes > 2) throw new Error("close failed");
		return original(...args);
	});
	assert.match(storage.storeFetchedContentResult("u", fetchData("u") as never).fetchCacheError ?? "", /EIO/);
});
