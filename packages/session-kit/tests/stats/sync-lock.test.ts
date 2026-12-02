import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { lstat, rename } from "node:fs/promises";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { beforeEach, describe, expect, it } from "vitest";
import {
	acquireLock,
	LOCKED_ERROR_MESSAGE,
	parseOwnerRecord,
	readBootId,
	releaseLock,
	staleReason,
} from "../../src/stats/sync-lock.ts";

let dir: string;
const BOOT_A = "11111111-1111-4111-8111-111111111111";
const BOOT_B = "22222222-2222-4222-8222-222222222222";
const STARTED = "2026-10-01T00:00:00.000Z";
const NONCE_A = "aaaaaaaaaaaaaaaa";
const NONCE_B = "bbbbbbbbbbbbbbbb";

function esrch(): NodeJS.ErrnoException {
	return Object.assign(new Error("ESRCH"), { code: "ESRCH" });
}

function eperm(): NodeJS.ErrnoException {
	return Object.assign(new Error("EPERM"), { code: "EPERM" });
}

function writeLockDir(path: string, record: unknown): void {
	mkdirSync(path, { recursive: true });
	writeFileSync(join(path, "owner.json"), typeof record === "string" ? record : JSON.stringify(record));
}

beforeEach(({ onTestFinished }) => {
	dir = makeTestTempDir("stats-sync-lock-", onTestFinished);
});

describe("owner record validation (fail-closed)", () => {
	it("accepts valid owner records with or without optional boot and nonce", () => {
		expect(parseOwnerRecord({ pid: 42, startedAt: STARTED })).toEqual({ pid: 42, startedAt: STARTED });
		expect(parseOwnerRecord({ pid: 42, startedAt: STARTED, nonce: NONCE_A, boot: BOOT_A }, true)).toEqual({
			pid: 42,
			startedAt: STARTED,
			nonce: NONCE_A,
			boot: BOOT_A,
		});
	});

	it("rejects garbled boot IDs, missing/invalid timestamps, bad PIDs, bad nonces and unknown keys", () => {
		for (const bad of [
			null,
			[],
			"string",
			{ pid: 42 },
			{ pid: 0, startedAt: STARTED },
			{ pid: -1, startedAt: STARTED },
			{ pid: 1.5, startedAt: STARTED },
			{ pid: "42", startedAt: STARTED },
			{ pid: 42, startedAt: "not-a-date" },
			{ pid: 42, startedAt: "2026-99-99T00:00:00.000Z" },
			{ pid: 42, startedAt: STARTED, boot: "garbled-boot-id" },
			{ pid: 42, startedAt: STARTED, boot: 123 },
			{ pid: 42, startedAt: STARTED, nonce: "short" },
			{ pid: 42, startedAt: STARTED, nonce: 123 },
			{ pid: 42, startedAt: STARTED, extra: true },
		]) {
			expect(parseOwnerRecord(bad)).toBeUndefined();
		}
		expect(parseOwnerRecord({ pid: 42, startedAt: STARTED }, true)).toBeUndefined();
	});

	it("fails closed in staleReason on garbled boot, EPERM, or live PID and detects ESRCH or prior boot", () => {
		expect(
			staleReason({ pid: 42, startedAt: STARTED, boot: "garbled" }, BOOT_A, () => {
				throw esrch();
			}),
		).toBe("");
		expect(
			staleReason({ pid: 42 }, BOOT_A, () => {
				throw esrch();
			}),
		).toBe("");
		expect(staleReason({ pid: 42, startedAt: STARTED, boot: BOOT_A }, BOOT_B, () => {})).toBe(
			"owner started before this boot",
		);
		expect(
			staleReason({ pid: 42, startedAt: STARTED, boot: BOOT_A }, BOOT_A, () => {
				throw esrch();
			}),
		).toBe("owner pid 42 is gone");
		expect(
			staleReason({ pid: 42, startedAt: STARTED }, "", () => {
				throw eperm();
			}),
		).toBe("");
		expect(staleReason({ pid: 42, startedAt: STARTED }, "", () => {})).toBe("");
		expect(staleReason({ pid: process.pid, startedAt: STARTED }, "")).toBe("");
	});

	it("readBootId returns a valid Linux boot UUID or empty string on invalid/missing", async () => {
		await expect(readBootId(async () => `${BOOT_A}\n`)).resolves.toBe(BOOT_A);
		await expect(readBootId(async () => "not-a-uuid\n")).resolves.toBe("");
		await expect(
			readBootId(async () => {
				throw new Error("ENOENT");
			}),
		).resolves.toBe("");
	});
});

describe("acquireLock and releaseLock", () => {
	it("acquires, rejects concurrent acquisition, and releases cleanly", async () => {
		const defaultPath = join(dir, "default-args.lock");
		const defaultHeld = await acquireLock(defaultPath);
		await releaseLock(defaultHeld);

		const lockPath = join(dir, "nested", "usage-sync.lock");
		const held = await acquireLock(lockPath, { bootId: async () => BOOT_A, pid: 100 });
		expect(existsSync(join(lockPath, "owner.json"))).toBe(true);
		await expect(acquireLock(lockPath, { bootId: async () => BOOT_A, pid: 200, kill: () => {} })).rejects.toThrow(
			LOCKED_ERROR_MESSAGE,
		);
		await releaseLock(held);
		expect(existsSync(lockPath)).toBe(false);
		// Second release is a safe no-op.
		await releaseLock(held);
	});

	it("reclaims a dead owner lock once and sweeps dead leftover directories", async () => {
		const lockPath = join(dir, "usage-sync.lock");
		const messages: string[] = [];
		writeLockDir(lockPath, { pid: 999991, startedAt: STARTED, nonce: NONCE_A, boot: BOOT_A });
		// Dead leftover with owner.json, dead leftover without owner.json (filename PID), live leftover, unrelated file.
		writeLockDir(`${lockPath}.new-999992-abcdef`, { pid: 999992, startedAt: STARTED });
		mkdirSync(`${lockPath}.rel-999993-abcdef`);
		writeLockDir(`${lockPath}.stale-100-abcdef`, { pid: 100, startedAt: STARTED });
		writeFileSync(join(dir, "unrelated.txt"), "keep");
		writeFileSync(`${lockPath}.other`, "keep");

		const held = await acquireLock(lockPath, {
			pid: 200,
			bootId: async () => BOOT_A,
			kill: (pid) => {
				if (pid >= 999990) throw esrch();
			},
			stderr: (text) => messages.push(text),
		});
		expect(messages.join("")).toContain("reclaimed stale lock");
		expect(existsSync(`${lockPath}.new-999992-abcdef`)).toBe(false);
		expect(existsSync(`${lockPath}.rel-999993-abcdef`)).toBe(false);
		expect(existsSync(`${lockPath}.stale-100-abcdef`)).toBe(true);
		expect(existsSync(join(dir, "unrelated.txt"))).toBe(true);
		await releaseLock(held);
	});

	it("tombstones a dead .reclaim mutex and reclaims the underlying dead lock", async () => {
		const lockPath = join(dir, "usage-sync.lock");
		writeLockDir(lockPath, { pid: 999991, startedAt: STARTED, nonce: NONCE_A });
		writeLockDir(`${lockPath}.reclaim`, { pid: 999992, startedAt: STARTED, nonce: NONCE_B });

		const held = await acquireLock(lockPath, {
			pid: 200,
			bootId: async () => "",
			kill: (pid) => {
				if (pid >= 999990) throw esrch();
			},
			stderr: () => {},
		});
		expect(existsSync(`${lockPath}.reclaim.dead-${NONCE_B}`)).toBe(true);
		expect(existsSync(`${lockPath}.reclaim`)).toBe(false);
		await releaseLock(held);
	});

	it("closes the release-and-reacquire race on the plain lock path (pre-rename re-verification)", async () => {
		const lockPath2 = join(dir, "plain-race.lock");
		const heldA = await acquireLock(lockPath2, { pid: 101, bootId: async () => BOOT_A });
		let lstatCalls = 0;
		let swapped = false;
		const renamedTo: string[] = [];
		let heldB: Awaited<ReturnType<typeof acquireLock>> | undefined;
		await expect(
			acquireLock(lockPath2, {
				pid: 303,
				bootId: async () => BOOT_A,
				rename: async (from, to) => {
					renamedTo.push(to);
					await rename(from, to);
				},
				lstat: async (path) => {
					if (path === lockPath2) {
						lstatCalls++;
						// Call 1: createLock check. Call 2: snapshotOwner(before). Call 3: snapshotOwner(verified)!
						if (lstatCalls === 3 && !swapped) {
							swapped = true;
							await releaseLock(heldA);
							heldB = await acquireLock(lockPath2, { pid: 202, bootId: async () => BOOT_A });
						}
					}
					return await lstat(path);
				},
				kill: (pid) => {
					if (pid === 101) throw esrch();
				},
				stderr: () => {},
			}),
		).rejects.toThrow(LOCKED_ERROR_MESSAGE);

		expect(heldB).toBeDefined();
		// The pre-rename re-check refused before moving the successor's lock aside at all.
		expect(renamedTo.filter((to) => to.includes(".stale-"))).toEqual([]);
		const survivor = JSON.parse(readFileSync(join(lockPath2, "owner.json"), "utf8"));
		expect(survivor.pid).toBe(202);
		await releaseLock(heldB as NonNullable<typeof heldB>);
	});

	it("closes the release-and-reacquire race on the .reclaim mutex path (pre-rename re-verification)", async () => {
		const lockPath = join(dir, "reclaim-race.lock");
		const mutexPath = `${lockPath}.reclaim`;
		writeLockDir(lockPath, { pid: 999991, startedAt: STARTED, nonce: NONCE_A });
		const mutexA = await acquireLock(mutexPath, { pid: 101, bootId: async () => BOOT_A });
		let mutexLstats = 0;
		let mutexB: Awaited<ReturnType<typeof acquireLock>> | undefined;
		const renamedTo: string[] = [];

		await expect(
			acquireLock(lockPath, {
				pid: 303,
				bootId: async () => BOOT_A,
				rename: async (from, to) => {
					renamedTo.push(to);
					await rename(from, to);
				},
				lstat: async (path) => {
					if (path === mutexPath) {
						mutexLstats++;
						// Call 1: createLock(mutex). Call 2: snapshotOwner(before). Call 3: snapshotOwner(verified)!
						if (mutexLstats === 3 && !mutexB) {
							await releaseLock(mutexA);
							mutexB = await acquireLock(mutexPath, { pid: 202, bootId: async () => BOOT_A });
						}
					}
					return await lstat(path);
				},
				kill: (pid) => {
					if (pid === 101 || pid === 999991) throw esrch();
				},
				stderr: () => {},
			}),
		).rejects.toThrow(LOCKED_ERROR_MESSAGE);

		expect(mutexB).toBeDefined();
		expect(renamedTo.filter((to) => to.includes(".dead-"))).toEqual([]);
		const survivor = JSON.parse(readFileSync(join(mutexPath, "owner.json"), "utf8"));
		expect(survivor.pid).toBe(202);
		await releaseLock(mutexB as NonNullable<typeof mutexB>);
	});

	it("restores live successor lock on post-rename mismatch for both plain and .reclaim paths", async () => {
		// Plain lock post-rename swap
		const plain = join(dir, "post-plain.lock");
		const plainA = await acquireLock(plain, { pid: 101, bootId: async () => BOOT_A });
		let plainB: Awaited<ReturnType<typeof acquireLock>> | undefined;
		await expect(
			acquireLock(plain, {
				pid: 303,
				bootId: async () => BOOT_A,
				kill: (pid) => {
					if (pid === 101) throw esrch();
				},
				rename: async (oldPath, newPath) => {
					if (oldPath === plain && newPath.includes(".stale-")) {
						await releaseLock(plainA);
						plainB = await acquireLock(plain, { pid: 202, bootId: async () => BOOT_A });
					}
					await rename(oldPath, newPath);
				},
				stderr: () => {},
			}),
		).rejects.toThrow(LOCKED_ERROR_MESSAGE);
		expect(plainB).toBeDefined();
		expect(JSON.parse(readFileSync(join(plain, "owner.json"), "utf8")).pid).toBe(202);
		await releaseLock(plainB as NonNullable<typeof plainB>);

		// Reclaim mutex post-rename swap
		const mutexLock = join(dir, "post-mutex.lock");
		const mutexPath = `${mutexLock}.reclaim`;
		writeLockDir(mutexLock, { pid: 999991, startedAt: STARTED, nonce: NONCE_A });
		const mutexA = await acquireLock(mutexPath, { pid: 101, bootId: async () => BOOT_A });
		let mutexB: Awaited<ReturnType<typeof acquireLock>> | undefined;
		await expect(
			acquireLock(mutexLock, {
				pid: 303,
				bootId: async () => BOOT_A,
				kill: (pid) => {
					if (pid === 101 || pid === 999991) throw esrch();
				},
				rename: async (oldPath, newPath) => {
					if (oldPath === mutexPath && newPath.includes(".dead-")) {
						await releaseLock(mutexA);
						mutexB = await acquireLock(mutexPath, { pid: 202, bootId: async () => BOOT_A });
					}
					await rename(oldPath, newPath);
				},
				stderr: () => {},
			}),
		).rejects.toThrow(LOCKED_ERROR_MESSAGE);
		expect(mutexB).toBeDefined();
		expect(JSON.parse(readFileSync(join(mutexPath, "owner.json"), "utf8")).pid).toBe(202);
		await releaseLock(mutexB as NonNullable<typeof mutexB>);
	});

	it("handles edge cases: symlinked/corrupt locks, vanishing lock, restore errors, EEXIST/EACCES", async () => {
		const lockPath = join(dir, "edge.lock");
		// Empty directory (no owner.json) fails closed.
		mkdirSync(lockPath);
		await expect(acquireLock(lockPath, { bootId: async () => "" })).rejects.toThrow(LOCKED_ERROR_MESSAGE);

		// Symlinked owner.json fails closed.
		const targetFile = join(dir, "real-owner.json");
		writeFileSync(targetFile, JSON.stringify({ pid: 999991, startedAt: STARTED, nonce: NONCE_A }));
		symlinkSync(targetFile, join(lockPath, "owner.json"));
		await expect(
			acquireLock(lockPath, {
				bootId: async () => "",
				kill: () => {
					throw esrch();
				},
			}),
		).rejects.toThrow(LOCKED_ERROR_MESSAGE);

		// Corrupt JSON in owner.json fails closed.
		const badJson = join(dir, "bad-json.lock");
		writeLockDir(badJson, "{broken");
		await expect(acquireLock(badJson, { bootId: async () => "" })).rejects.toThrow(LOCKED_ERROR_MESSAGE);

		// Corrupt JSON in .reclaim fails closed.
		const badMutex = join(dir, "bad-mutex.lock");
		writeLockDir(badMutex, { pid: 999991, startedAt: STARTED, nonce: NONCE_A });
		writeLockDir(`${badMutex}.reclaim`, "{broken");
		await expect(
			acquireLock(badMutex, {
				bootId: async () => "",
				kill: () => {
					throw esrch();
				},
			}),
		).rejects.toThrow(LOCKED_ERROR_MESSAGE);

		// Symlinked lock path fails closed.
		const symLock = join(dir, "sym.lock");
		symlinkSync(dir, symLock);
		await expect(acquireLock(symLock, { bootId: async () => "" })).rejects.toThrow(LOCKED_ERROR_MESSAGE);

		// Unexpected error during createLock propagates.
		const errLock = join(dir, "err.lock");
		await expect(
			acquireLock(errLock, {
				mkdir: async (path) => {
					if (path.includes(".new-")) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
					return undefined;
				},
			}),
		).rejects.toThrow("EACCES");

		// ENOTEMPTY on rename is treated as contention (not a crash).
		const raceCreate = join(dir, "race-create.lock");
		await expect(
			acquireLock(raceCreate, {
				rename: async () => {
					throw Object.assign(new Error("ENOTEMPTY"), { code: "ENOTEMPTY" });
				},
			}),
		).rejects.toThrow(LOCKED_ERROR_MESSAGE);

		// Release logs when restore fails after mismatch, and ignores rename error.
		const relPath = join(dir, "rel.lock");
		const held = await acquireLock(relPath, { pid: 101, bootId: async () => "" });
		const errors: string[] = [];
		let renameCount = 0;
		await releaseLock(held, {
			rename: async (oldPath, newPath) => {
				renameCount++;
				if (renameCount === 1) {
					await rename(oldPath, newPath);
					writeFileSync(join(newPath, "owner.json"), JSON.stringify({ pid: 999, startedAt: STARTED, nonce: NONCE_B }));
				} else {
					throw new Error("cannot restore");
				}
			},
			stderr: (text) => errors.push(text),
		});
		expect(errors.join("")).toContain("could not restore lock");

		// Release ignores rename error silently.
		const relPath2 = join(dir, "rel2.lock");
		const held2 = await acquireLock(relPath2, { pid: 101, bootId: async () => "" });
		await releaseLock(held2, {
			rename: async () => {
				throw new Error("gone");
			},
		});
		await releaseLock(held2);

		// Default kill & default stderr in defaultSyncLockOps.
		const livePath = join(dir, "live-default.lock");
		const liveHeld = await acquireLock(livePath, { bootId: async () => "" });
		await expect(acquireLock(livePath, { bootId: async () => "" })).rejects.toThrow(LOCKED_ERROR_MESSAGE);
		await releaseLock(liveHeld);

		const deadDefault = join(dir, "dead-default.lock");
		writeLockDir(deadDefault, { pid: 999991, startedAt: STARTED, nonce: NONCE_A });
		const origWrite = process.stderr.write.bind(process.stderr);
		const captured: string[] = [];
		process.stderr.write = ((chunk: string | Uint8Array) => {
			captured.push(String(chunk));
			return true;
		}) as typeof process.stderr.write;
		try {
			const reclaimed = await acquireLock(deadDefault, {
				bootId: async () => "",
				kill: () => {
					throw esrch();
				},
			});
			await releaseLock(reclaimed);
		} finally {
			process.stderr.write = origWrite;
		}
		expect(captured.join("")).toContain("reclaimed stale lock");

		// Non-ENOENT lstat error propagates.
		await expect(
			acquireLock(join(dir, "lstat-err.lock"), {
				lstat: async () => {
					throw Object.assign(new Error("EACCES"), { code: "EACCES" });
				},
			}),
		).rejects.toThrow("EACCES");

		// takeReclaimMutex: tombstone rename error, post-rename readFile error, and createLock contention after tombstone.
		const mutexErr = join(dir, "mutex-err.lock");
		writeLockDir(mutexErr, { pid: 999991, startedAt: STARTED, nonce: NONCE_A });
		writeLockDir(`${mutexErr}.reclaim`, { pid: 999992, startedAt: STARTED, nonce: NONCE_B });
		await expect(
			acquireLock(mutexErr, {
				bootId: async () => "",
				kill: () => {
					throw esrch();
				},
				rename: async (oldPath, newPath) => {
					if (newPath.includes(".dead-")) throw new Error("tombstone failed");
					await rename(oldPath, newPath);
				},
			}),
		).rejects.toThrow(LOCKED_ERROR_MESSAGE);

		await expect(
			acquireLock(mutexErr, {
				bootId: async () => "",
				kill: () => {
					throw esrch();
				},
				readFile: async (path, encoding) => {
					if (path.includes(".dead-")) throw new Error("read failed");
					return readFileSync(path, encoding);
				},
			}),
		).rejects.toThrow(LOCKED_ERROR_MESSAGE);

		let deadSeen = false;
		await expect(
			acquireLock(mutexErr, {
				bootId: async () => "",
				kill: () => {
					throw esrch();
				},
				rename: async (oldPath, newPath) => {
					if (newPath.includes(".dead-")) {
						deadSeen = true;
						await rename(oldPath, newPath);
						return;
					}
					if (deadSeen && newPath === `${mutexErr}.reclaim`) {
						throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
					}
					await rename(oldPath, newPath);
				},
			}),
		).rejects.toThrow(LOCKED_ERROR_MESSAGE);

		// reclaimStale: post-rename readFile error and rename error.
		const staleErr = join(dir, "stale-err.lock");
		writeLockDir(staleErr, { pid: 999991, startedAt: STARTED, nonce: NONCE_A });
		await expect(
			acquireLock(staleErr, {
				bootId: async () => "",
				kill: () => {
					throw esrch();
				},
				readFile: async (path, encoding) => {
					if (path.includes(".stale-")) throw new Error("read failed");
					return readFileSync(path, encoding);
				},
			}),
		).rejects.toThrow(LOCKED_ERROR_MESSAGE);

		await expect(
			acquireLock(staleErr, {
				bootId: async () => "",
				kill: () => {
					throw esrch();
				},
				rename: async (oldPath, newPath) => {
					if (newPath.includes(".stale-")) throw new Error("rename failed");
					await rename(oldPath, newPath);
				},
			}),
		).rejects.toThrow(LOCKED_ERROR_MESSAGE);

		// sweepLeftovers tolerates readdir error and rm error; createLock tolerates rm cleanup error; invalid parsed dead mutex fails closed.
		const badParsedMutex = join(dir, "bad-parsed-mutex.lock");
		writeLockDir(badParsedMutex, { pid: 999991, startedAt: STARTED, nonce: NONCE_A });
		writeLockDir(`${badParsedMutex}.reclaim`, { pid: -1, startedAt: STARTED, nonce: NONCE_B });
		await expect(
			acquireLock(badParsedMutex, {
				bootId: async () => "",
				kill: () => {
					throw esrch();
				},
			}),
		).rejects.toThrow(LOCKED_ERROR_MESSAGE);

		await expect(
			acquireLock(join(dir, "rm-fail-create.lock"), {
				rename: async () => {
					throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
				},
				rm: async () => {
					throw new Error("rm failed");
				},
			}),
		).rejects.toThrow(LOCKED_ERROR_MESSAGE);

		const sweepRmPath = join(dir, "sweep-rm-err.lock");
		writeLockDir(`${sweepRmPath}.new-999992-abcdef`, { pid: 999992, startedAt: STARTED });
		const sweepRmHeld = await acquireLock(sweepRmPath, {
			bootId: async () => "",
			kill: (pid) => {
				if (pid >= 999990) throw esrch();
			},
			rm: async () => {
				throw new Error("rm failed");
			},
		});
		await releaseLock(sweepRmHeld);

		const sweepPath = join(dir, "sweep-err.lock");
		const sweepHeld = await acquireLock(sweepPath, {
			bootId: async () => "",
			readdir: async () => {
				throw new Error("EACCES");
			},
		});
		await releaseLock(sweepHeld);
	});
});
