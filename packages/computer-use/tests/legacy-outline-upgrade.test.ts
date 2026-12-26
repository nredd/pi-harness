// Upgrade path from the pre-#1962 outline store, which wrote `{ stateId, outline }` files and no revocation ledger.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { beforeEach, describe, onTestFinished, test, vi } from "vitest";
import { serializeOutline } from "../src/outline.ts";
import { loadStoredOutline, outlineStoreDir } from "../src/outline-store.ts";
import { revocation, StateRevokedError } from "../src/revocation.ts";
import { ensureLedger, readLedgerInternal, revocationLedgerPath, storeRootDir } from "../src/revocation-ledger.ts";
import { desktopRoot, installFakeDesktop } from "./support/fake-desktop.mjs";
import { outlineNode, outlineOf } from "./support/outline-nodes.mjs";

const fsFaults = vi.hoisted(() => ({
	/** Basename whose next `lstatSync` reports `ENOENT`, as when another process purged it first. */
	vanishOnLstat: "",
	/** Basename whose `unlinkSync` fails with the given code. */
	unlinkFail: { name: "", code: "" },
	/** Basename whose `readFileSync` fails. */
	readFail: "",
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const failure = (code: string) => Object.assign(new Error(`${code} simulated`), { code });
	const wrap = {
		...actual,
		lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
			if (path.basename(String(args[0])) === fsFaults.vanishOnLstat) {
				fsFaults.vanishOnLstat = "";
				throw failure("ENOENT");
			}
			return actual.lstatSync(...args);
		},
		unlinkSync: (...args: Parameters<typeof actual.unlinkSync>) => {
			if (path.basename(String(args[0])) === fsFaults.unlinkFail.name) throw failure(fsFaults.unlinkFail.code);
			return actual.unlinkSync(...args);
		},
		readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
			if (path.basename(String(args[0])) === fsFaults.readFail) throw failure("EACCES");
			return actual.readFileSync(...args);
		},
	};
	return { ...wrap, default: wrap };
});

/** Entry name exactly as the pre-#1962 `saveStoredOutline` built it. */
function entryName(stateId: string, seq: number): string {
	const key = createHash("sha256").update(stateId).digest("hex").slice(0, 32);
	return `${String(1_750_000_000_000).padStart(16, "0")}-${String(seq).padStart(6, "0")}-${key}.json`;
}

function outline() {
	return serializeOutline(
		outlineOf(outlineNode("@e1", { wireRef: "w1", role: "AXWindow", title: "Legacy" }), { lookId: "legacy-look" }),
	);
}

/** Write one outline file the way the pre-#1962 store did: `JSON.stringify({ stateId, outline })`, mode `0600`. */
function writeLegacy(stateId: string, seq: number): string {
	const file = path.join(outlineStoreDir(), entryName(stateId, seq));
	fs.writeFileSync(file, JSON.stringify({ stateId, outline: outline() }), { mode: 0o600 });
	return file;
}

/** A pre-#1962 install: legacy outlines, a stray writer temp file, and neither a ledger nor a lock. */
function legacyStore(count = 3): string[] {
	const agentDir = makeTestTempDir("cu-legacy-", onTestFinished);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	fs.mkdirSync(outlineStoreDir(), { recursive: true, mode: 0o700 });
	fs.writeFileSync(path.join(outlineStoreDir(), `.${entryName("S-tmp", 0)}.tmp`), "{");
	return Array.from({ length: count }, (_, seq) => writeLegacy(`S-legacy-${seq}`, seq));
}

function sorted(values: readonly string[]): string[] {
	return [...values].sort();
}

/** Legacy files a read reports as purgeable. */
function listedLegacy(): string[] {
	const read = readLedgerInternal(storeRootDir());
	assert.equal(read.status, "absent");
	return read.status === "absent" ? sorted(read.legacyOutlines) : [];
}

const MAX_BYTES = 16 * 1024 * 1024;
/** State id whose entry name each refusal row plants its bad entry under. */
const PLANTED = "S-planted";

/** A valid legacy record padded with JSON whitespace to exactly `bytes`. */
function paddedLegacy(bytes: number): string {
	return '{"stateId":"S","outline":{}}'.padEnd(bytes, " ");
}

describe("pre-#1962 outline store upgrade", () => {
	beforeEach(() => {
		fsFaults.vanishOnLstat = "";
		fsFaults.unlinkFail = { name: "", code: "" };
		fsFaults.readFail = "";
	});

	test("reads leave a legacy store untouched and restore nothing", () => {
		const files = legacyStore();
		assert.deepEqual(listedLegacy(), sorted(files));
		assert.equal(loadStoredOutline("S-legacy-0"), undefined);
		assert.equal(revocation.isAllowed({ kind: "browser", scopeKey: "cdp:tab", generation: 0 }), true);
		assert.equal(revocation.unscopedProvenance().ledgerId, undefined);
		assert.ok(files.every((file) => fs.existsSync(file)));
		assert.equal(fs.existsSync(revocationLedgerPath()), false);
	});

	test("the first observation purges legacy files, creates the ledger, and succeeds", async () => {
		const files = legacyStore(112);
		const fake = await installFakeDesktop(onTestFinished, { roots: [desktopRoot({ pid: 41 })] });
		fake.frontmostPid = 41;
		const { stateId } = await fake.observe();
		assert.ok(files.every((file) => !fs.existsSync(file)));
		assert.ok(fs.existsSync(revocationLedgerPath()));
		assert.ok(loadStoredOutline(stateId));
		assert.equal(loadStoredOutline("S-legacy-0"), undefined);
		assert.ok(fs.existsSync(path.join(outlineStoreDir(), `.${entryName("S-tmp", 0)}.tmp`)));
		assert.equal(fs.existsSync(path.join(storeRootDir(), "store.lock")), false);
	});

	test("a protection recorded before any observation also purges and initializes", () => {
		const files = legacyStore();
		assert.equal(revocation.recordProtection("desktop-pid:42"), 1);
		assert.ok(files.every((file) => !fs.existsSync(file)));
		assert.ok(fs.existsSync(revocationLedgerPath()));
	});

	test("a legacy record at the size limit is still purged", () => {
		legacyStore(0);
		const file = path.join(outlineStoreDir(), entryName("S-max", 0));
		fs.writeFileSync(file, paddedLegacy(MAX_BYTES));
		assert.equal(ensureLedger(storeRootDir()).status, "ok");
		assert.equal(fs.existsSync(file), false);
	});

	test("a symlinked outlines/ directory fails closed and its legacy files survive", () => {
		const files = legacyStore();
		const elsewhere = path.join(makeTestTempDir("cu-legacy-moved-", onTestFinished), "outlines");
		fs.renameSync(outlineStoreDir(), elsewhere);
		fs.symlinkSync(elsewhere, outlineStoreDir());
		const result = ensureLedger(storeRootDir());
		assert.equal(result.status, "invalid");
		assert.ok(result.status === "invalid" && result.reason.includes(`delete '${outlineStoreDir()}'`));
		assert.ok(files.every((file) => fs.existsSync(file)));
		assert.equal(fs.existsSync(revocationLedgerPath()), false);
	});

	test("an entry another process purged mid-scan is not a refusal", () => {
		const [first, second] = legacyStore(2) as [string, string];
		fsFaults.vanishOnLstat = path.basename(first);
		assert.deepEqual(listedLegacy(), [second]);
	});

	test("an already-removed file does not stop the purge", () => {
		const [first] = legacyStore(2) as [string, string];
		fsFaults.unlinkFail = { name: path.basename(first), code: "ENOENT" };
		assert.equal(ensureLedger(storeRootDir()).status, "ok");
	});

	test("a legacy file that cannot be removed fails closed without a ledger, then recovers", () => {
		const [first] = legacyStore(1) as [string];
		fsFaults.unlinkFail = { name: path.basename(first), code: "EPERM" };
		const failed = ensureLedger(storeRootDir());
		assert.equal(failed.status, "invalid");
		const reason = failed.status === "invalid" ? failed.reason : "";
		assert.match(reason, /could not initialize.*could not purge legacy outlines.*EPERM/);
		assert.ok(reason.includes(`delete '${outlineStoreDir()}'`), reason);
		assert.equal(fs.existsSync(revocationLedgerPath()), false);
		fsFaults.unlinkFail = { name: "", code: "" };
		assert.equal(ensureLedger(storeRootDir()).status, "ok");
	});

	const current = { version: 1, ledgerId: "l", stateId: "S", provenance: {}, outline: {} };
	const refusals: [string, (file: string) => void][] = [
		["a current-format record", (file) => fs.writeFileSync(file, JSON.stringify(current))],
		["a versioned record", (file) => fs.writeFileSync(file, '{"version":1,"stateId":"S","outline":{}}')],
		["a ledger-bound record", (file) => fs.writeFileSync(file, '{"ledgerId":"l","stateId":"S","outline":{}}')],
		["a record with provenance", (file) => fs.writeFileSync(file, '{"provenance":{},"stateId":"S","outline":{}}')],
		["unparseable JSON", (file) => fs.writeFileSync(file, '{"stateId":')],
		["an empty file", (file) => fs.writeFileSync(file, "")],
		["a non-object", (file) => fs.writeFileSync(file, "[]")],
		["a record without a stateId", (file) => fs.writeFileSync(file, '{"outline":{}}')],
		["a record without an outline", (file) => fs.writeFileSync(file, '{"stateId":"S"}')],
		["a non-string stateId", (file) => fs.writeFileSync(file, '{"stateId":1,"outline":{}}')],
		["a non-object outline", (file) => fs.writeFileSync(file, '{"stateId":"S","outline":null}')],
		["an oversized legacy record", (file) => fs.writeFileSync(file, paddedLegacy(MAX_BYTES + 1))],
		[
			"an unreadable file",
			(file) => {
				writeLegacy(PLANTED, 9);
				fsFaults.readFail = path.basename(file);
			},
		],
		[
			"a symlink to a legacy file",
			(file) => {
				const target = path.join(makeTestTempDir("cu-legacy-target-", onTestFinished), "outline.json");
				fs.writeFileSync(target, '{"stateId":"S","outline":{}}');
				fs.symlinkSync(target, file);
			},
		],
		["a directory", (file) => fs.mkdirSync(file)],
	];

	test.each(refusals)("%s beside legacy files fails closed and deletes nothing", (_label, plant) => {
		const files = legacyStore();
		const bad = path.join(outlineStoreDir(), entryName(PLANTED, 9));
		plant(bad);
		const before = sorted(fs.readdirSync(outlineStoreDir()));
		const failure = (error: unknown) => {
			assert.ok(error instanceof StateRevokedError);
			assert.ok(error.message.includes(`'${storeRootDir()}'`), error.message);
			assert.ok(error.message.includes(`'${path.basename(bad)}'`), error.message);
			assert.ok(error.message.includes(`delete '${outlineStoreDir()}'`), error.message);
			return true;
		};
		assert.throws(() => revocation.currentDesktopProvenance({ pid: 43 }), failure);
		assert.throws(() => revocation.recordProtection("desktop-pid:43"), failure);
		assert.deepEqual(sorted(fs.readdirSync(outlineStoreDir())), before);
		assert.ok(files.every((file) => fs.existsSync(file)));
		assert.equal(fs.existsSync(revocationLedgerPath()), false);
	});

	test("a ledger this process already observed is never rebuilt over legacy files", () => {
		legacyStore(0);
		assert.equal(ensureLedger(storeRootDir()).status, "ok");
		fs.unlinkSync(revocationLedgerPath());
		const file = writeLegacy("S-late", 0);
		const result = ensureLedger(storeRootDir());
		assert.equal(result.status, "invalid");
		const reason = result.status === "invalid" ? result.reason : "";
		assert.match(reason, /disappeared after initialization/);
		assert.ok(reason.includes(`'${storeRootDir()}'`), reason);
		assert.ok(fs.existsSync(file));
	});

	test("deleting the outlines directory, the step the error names, recovers the store", () => {
		legacyStore();
		fs.writeFileSync(path.join(outlineStoreDir(), entryName("S-bad", 9)), "{");
		assert.equal(ensureLedger(storeRootDir()).status, "invalid");
		fs.rmSync(outlineStoreDir(), { recursive: true });
		assert.equal(ensureLedger(storeRootDir()).status, "ok");
	});
});
