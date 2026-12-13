/**
 * Coverage for run persistence under contention and corruption: dead and unreadable lock owners, the
 * writer recovery chain, retention against live and revived runs, stale list caches and unremovable files.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, it, onTestFinished, vi } from "vitest";
import { WorkflowErrorCode } from "../src/errors.js";
import {
	createRunPersistence as createPartialRunPersistence,
	type PersistedRunState,
	type RunPersistence,
	terminalRunInterruptCause,
} from "../src/run-persistence.js";
import { workflowProjectPaths } from "../src/workflow-paths.js";
import { withFakeHome } from "./fixtures/fake-home.js";

/** The factory always builds every method; its declared type just marks some optional. */
function createRunPersistence(...args: Parameters<typeof createPartialRunPersistence>): Required<RunPersistence> {
	return createPartialRunPersistence(...args) as Required<RunPersistence>;
}

afterEach(() => {
	vi.restoreAllMocks();
});

function state(runId: string, status: PersistedRunState["status"] = "completed"): PersistedRunState {
	return {
		runId,
		workflowName: "wf",
		script: "export const meta = { name: 'w', description: 'w' }",
		status,
		phases: [],
		agents: [],
		logs: [],
		startedAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
	};
}

/** Run `fn` against a project whose workflow home is a managed temp directory. */
function sandbox<T>(fn: (cwd: string) => T): T {
	const home = makeTestTempDir("dw-rp-cov-home-", onTestFinished);
	const cwd = makeTestTempDir("dw-rp-cov-cwd-", onTestFinished);
	return withFakeHome(home, () => fn(cwd));
}

function deadPid(): number {
	const child = spawnSync(process.execPath, ["-e", ""]);
	assert.ok(child.pid);
	return child.pid;
}

describe("terminalRunInterruptCause", () => {
	it("keeps a supplied abort code and failure details, and defaults the rest", () => {
		assert.deepEqual(terminalRunInterruptCause("aborted", { code: WorkflowErrorCode.AGENT_TIMEOUT }), {
			error: "aborted",
			errorCode: WorkflowErrorCode.AGENT_TIMEOUT,
		});
		assert.deepEqual(terminalRunInterruptCause("failed", { message: "bad", code: WorkflowErrorCode.AGENT_TIMEOUT }), {
			error: "bad",
			errorCode: WorkflowErrorCode.AGENT_TIMEOUT,
		});
		assert.deepEqual(terminalRunInterruptCause("aborted"), {
			error: "aborted",
			errorCode: WorkflowErrorCode.WORKFLOW_ABORTED,
		});
		assert.deepEqual(terminalRunInterruptCause("failed"), {
			error: "run failed",
			errorCode: WorkflowErrorCode.UNKNOWN,
		});
	});
});

describe("run leases", () => {
	function writeLock(rp: ReturnType<typeof createRunPersistence>, cwd: string, runId: string, pid: number): string {
		const lock = join(rp.getRunsDir(), `${runId}.lock`);
		mkdirSync(rp.getRunsDir(), { recursive: true });
		writeFileSync(
			lock,
			JSON.stringify({ runId, runPath: join(rp.getRunsDir(), `${runId}.json`), pid, startedAt: "x", token: "t" }),
		);
		assert.ok(cwd);
		return lock;
	}

	it("treats a lock with a non-positive pid as stale", () =>
		sandbox((cwd) => {
			const rp = createRunPersistence(cwd);
			writeLock(rp, cwd, "r1", -5);
			assert.ok(rp.acquireRunLease("r1"));
		}));

	it("treats a lock owned by a process we may not signal as held", () =>
		sandbox((cwd) => {
			const rp = createRunPersistence(cwd);
			writeLock(rp, cwd, "r2", 424242);
			vi.spyOn(process, "kill").mockImplementation(() => {
				throw Object.assign(new Error("denied"), { code: "EPERM" });
			});
			assert.equal(rp.acquireRunLease("r2"), null);
		}));

	it("gives up when a stale lock cannot be removed", () =>
		sandbox((cwd) => {
			let lock = "";
			const rp = createRunPersistence(cwd, {
				unlinkSync: ((path: string) => {
					if (path === lock) throw new Error("busy");
				}) as never,
			});
			lock = writeLock(rp, cwd, "r3", deadPid());
			assert.equal(rp.acquireRunLease("r3"), null);
		}));

	it("refuses a lease while a stale legacy lock cannot be removed", () =>
		sandbox((cwd) => {
			const legacy = join(workflowProjectPaths(cwd).legacyRunsDir, "r5.lock");
			mkdirSync(join(legacy, ".."), { recursive: true });
			writeFileSync(legacy, JSON.stringify({ runId: "r5", runPath: "p", pid: deadPid(), startedAt: "x", token: "t" }));
			const rp = createRunPersistence(cwd, {
				unlinkSync: ((path: string) => {
					if (path === legacy) throw new Error("busy");
				}) as never,
			});
			assert.equal(rp.acquireRunLease("r5"), null);
		}));

	it("stops after two attempts when the stale lock keeps coming back", () =>
		sandbox((cwd) => {
			let lock = "";
			const rp = createRunPersistence(cwd, { unlinkSync: ((path: string) => void path) as never });
			lock = writeLock(rp, cwd, "r4", deadPid());
			assert.ok(lock);
			assert.equal(rp.acquireRunLease("r4"), null);
		}));
});

describe("writer mutex", () => {
	it("leaves a mutex that another writer took over while ours ran", () =>
		sandbox((cwd) => {
			const writeLock = join(workflowProjectPaths(cwd).runsDir, "rw.json.write-lock");
			let armed = false;
			const rp = createRunPersistence(cwd, {
				existsSync: ((path: string) => {
					if (armed && path.endsWith("rw.json")) {
						armed = false;
						writeFileSync(writeLock, JSON.stringify({ pid: process.pid, token: "someone-else" }));
					}
					return existsSync(path);
				}) as never,
			});
			rp.save(state("rw"));
			armed = true;
			rp.exportResult("rw", { ok: true });
			assert.equal(JSON.parse(readFileSync(writeLock, "utf8")).token, "someone-else");
		}));

	it("refuses an endless chain of dead reaper guards", () =>
		sandbox((cwd) => {
			const rp = createRunPersistence(cwd);
			rp.save(state("chain"));
			const dir = rp.getRunsDir();
			const base = join(dir, "chain.json.write-lock");
			const pid = deadPid();
			let target = base;
			for (let depth = 0; depth < 10; depth++) {
				const token = `dead-${depth}`;
				writeFileSync(target, JSON.stringify({ pid, token }));
				const key = createHash("sha256").update(`${target}\0${token}`).digest("hex");
				target = `${base}.reap-${key}`;
			}
			assert.throws(() => rp.exportResult("chain", {}), /recovery chain is too deep/);
		}));
});

describe("list cache", () => {
	it("serves a run found in both directories once, from fresh reads and from the file cache, and prunes vanished files", () =>
		sandbox((cwd) => {
			vi.useFakeTimers({ toFake: ["Date"] });
			const paths = workflowProjectPaths(cwd);
			const rp = createRunPersistence(cwd);
			rp.save(state("dup"));
			mkdirSync(paths.legacyRunsDir, { recursive: true });
			copyFileSync(join(paths.runsDir, "dup.json"), join(paths.legacyRunsDir, "dup.json"));
			assert.equal(rp.list().length, 1);
			vi.setSystemTime(Date.now() + 10_000);
			assert.equal(rp.list().length, 1);
			rmSync(join(paths.runsDir, "dup.json"));
			rmSync(join(paths.runsDir, "dup.json.bak"), { force: true });
			vi.setSystemTime(Date.now() + 10_000);
			assert.equal(rp.list().length, 1);
			rmSync(join(paths.legacyRunsDir, "dup.json"));
			vi.setSystemTime(Date.now() + 10_000);
			assert.equal(rp.list().length, 0);
		}));
});

describe("retention", () => {
	it("keeps an over-cap terminal run whose lock is held by a live process", () =>
		sandbox((cwd) => {
			const rp = createRunPersistence(cwd, undefined, { maxTerminalRunsOnDisk: 1 });
			const first = state("old");
			rp.save(first);
			writeFileSync(
				join(rp.getRunsDir(), "old.lock"),
				JSON.stringify({ runId: "old", runPath: "p", pid: process.pid, startedAt: "x", token: "t" }),
			);
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(Date.now() + 5000);
			rp.save(state("new"));
			assert.ok(rp.load("old"));
			assert.ok(rp.load("new"));
		}));

	it("retires an over-cap run that only exists in the legacy directory", () =>
		sandbox((cwd) => {
			const paths = workflowProjectPaths(cwd);
			const rp = createRunPersistence(cwd, undefined, { maxTerminalRunsOnDisk: 1 });
			rp.save(state("legacy-old"));
			mkdirSync(paths.legacyRunsDir, { recursive: true });
			for (const suffix of ["", ".bak"]) {
				const from = join(paths.runsDir, `legacy-old.json${suffix}`);
				if (existsSync(from)) renameSync(from, join(paths.legacyRunsDir, `legacy-old.json${suffix}`));
			}
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(Date.now() + 5000);
			rp.save(state("fresh"));
			assert.equal(existsSync(join(paths.legacyRunsDir, "legacy-old.json")), false);
			assert.ok(rp.load("fresh"));
		}));

	it("keeps a run that was revived between the scan and the delete", () =>
		sandbox((cwd) => {
			let racing = false;
			let ownerWrites = 0;
			const rp = createRunPersistence(
				cwd,
				{
					writeFileSync: ((path: string, ...rest: unknown[]) => {
						if (path.endsWith(".owner") && ++ownerWrites === 2) racing = true;
						return (writeFileSync as (...args: unknown[]) => void)(path, ...rest);
					}) as never,
					readFileSync: ((path: string, ...rest: unknown[]) => {
						const text = (readFileSync as (...args: unknown[]) => string)(path, ...rest);
						if (!racing || !path.endsWith(".json")) return text;
						const record = JSON.parse(text);
						// Heads keep the status in their index; legacy records carry it directly.
						if (record.index) record.index.status = "running";
						else record.status = "running";
						return JSON.stringify(record);
					}) as never,
				},
				{ maxTerminalRunsOnDisk: 1 },
			);
			rp.save(state("a"));
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(Date.now() + 5000);
			ownerWrites = 0;
			rp.save(state("b"));
			assert.equal(racing, true);
			assert.ok(existsSync(join(rp.getRunsDir(), "a.json")));
		}));
});

describe("delete and recovery", () => {
	it("removes writer scratch files and rethrows an unremovable sidecar", () =>
		sandbox((cwd) => {
			const rp = createRunPersistence(cwd);
			rp.save(state("del"));
			const dir = rp.getRunsDir();
			for (const name of ["del.json.write-lock.a.owner", "del.json.write-lock.b.reap-c"]) {
				writeFileSync(join(dir, name), "{}");
			}
			writeFileSync(join(dir, "del.json.write-lock.plain"), "{}");
			assert.equal(rp.delete("del"), true);
			assert.equal(existsSync(join(dir, "del.json.write-lock.a.owner")), false);
			assert.equal(existsSync(join(dir, "del.json.write-lock.b.reap-c")), false);
			assert.equal(existsSync(join(dir, "del.json.write-lock.plain")), true);

			rp.save(state("stuck"));
			rmSync(join(dir, "stuck.json.bak"), { force: true });
			mkdirSync(join(dir, "stuck.json.bak"), { recursive: true });
			assert.throws(() => rp.delete("stuck"));
		}));

	it("reports nothing to recover, preview or update for an unknown run", () =>
		sandbox((cwd) => {
			const rp = createRunPersistence(cwd);
			assert.equal(rp.recoverInterrupted("nope"), false);
			assert.equal(rp.loadPreview("nope"), null);
			assert.equal(rp.updateMetadata("nope", {}), false);
		}));
});
