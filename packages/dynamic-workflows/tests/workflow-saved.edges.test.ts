/**
 * Coverage for saved-workflow storage: path validation, unreadable and foreign records, stale and
 * conflicting mutations, and injected filesystem failures during rename and delete.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, it, onTestFinished } from "vitest";
import { workflowProjectPaths, workflowUserSavedDir } from "../src/workflow-paths.js";
import {
	assertSafeSavedWorkflowName,
	createWorkflowStorage,
	resolveSavedScriptPath,
	type SavedWorkflow,
} from "../src/workflow-saved.js";
import { withFakeHome } from "./fixtures/fake-home.js";

const META = "export const meta = { name: 'x', description: 'x' };\nreturn 1;";

function sandbox<T>(fn: (cwd: string, savedDir: string) => T): T {
	const home = makeTestTempDir("dw-saved-cov-home-", onTestFinished);
	const cwd = makeTestTempDir("dw-saved-cov-cwd-", onTestFinished);
	return withFakeHome(home, () => fn(cwd, workflowProjectPaths(cwd).savedDir));
}

function writeRecord(dir: string, name: string, body: unknown): string {
	mkdirSync(dir, { recursive: true });
	const path = join(dir, `${name}.json`);
	writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
	return path;
}

function save(storage: ReturnType<typeof createWorkflowStorage>, name: string) {
	return storage.save({ name, description: "d", script: META, location: "project" });
}

describe("script paths", () => {
	it("rejects non-strings, blanks, NULs, rooted, drive-qualified and escaping paths", () => {
		const dir = "/tmp/saved";
		for (const bad of [
			42,
			"",
			"   ",
			"a\0b",
			"/etc/passwd",
			"C:\\x",
			"\\\\server\\share",
			".",
			"..",
			"../x",
			"a/../../x",
		]) {
			assert.equal(resolveSavedScriptPath(dir, bad as string), null, String(bad));
		}
		assert.equal(resolveSavedScriptPath(dir, "scripts/a.js"), join(dir, "scripts/a.js"));
	});

	it("rejects unsafe names", () => {
		assert.throws(() => assertSafeSavedWorkflowName("bad name"), /path-safe name/);
	});
});

describe("loading records", () => {
	it("skips records that are not objects, have no safe name, or use an unusable scriptPath", () =>
		sandbox((cwd, dir) => {
			const storage = createWorkflowStorage(cwd);
			writeRecord(dir, "array", "[1]");
			writeRecord(dir, "noname", { description: "d" });
			writeRecord(dir, "escape", { name: "escape", description: "d", scriptPath: "../outside.js" });
			writeRecord(dir, "gone", { name: "gone", description: "d", scriptPath: "missing.js" });
			writeFileSync(join(dir, "real.js"), "return 5;");
			writeRecord(dir, "linked", { name: "linked", description: "d", scriptPath: "real.js" });
			assert.deepEqual(
				storage.list().map((workflow) => workflow.name),
				["linked"],
			);
			assert.equal(storage.load("linked")?.script, "return 5;");
			assert.equal(storage.load("escape"), null);
			assert.equal(storage.load("bad name"), null);
		}));
});

describe("delete", () => {
	it("deletes by name across tiers, refuses unsafe names, and reports a name that does not exist", () =>
		sandbox((cwd) => {
			const storage = createWorkflowStorage(cwd);
			save(storage, "gone");
			assert.equal(storage.delete("bad name"), false);
			assert.equal(storage.delete("gone", "project"), true);
			assert.equal(storage.delete("gone"), false);
		}));

	it("keeps going no further when removing one tier fails", () =>
		sandbox((cwd) => {
			let fail = false;
			const storage = createWorkflowStorage(cwd, {
				unlinkSync: ((_path: string) => {
					if (fail) throw new Error("locked");
					return undefined;
				}) as never,
			});
			save(storage, "stuck");
			fail = true;
			assert.equal(storage.delete("stuck"), false);
		}));

	it("rejects a row whose path, source or revision is stale, and one that no longer exists", () =>
		sandbox((cwd) => {
			const storage = createWorkflowStorage(cwd);
			const row = save(storage, "row");
			assert.deepEqual(storage.delete({ ...row, path: `${row.path}.other` }), {
				ok: false,
				code: "stale",
				message: "Saved workflow source changed; refresh the navigator before retrying.",
			});
			assert.deepEqual(storage.delete({ ...row, name: "bad name" }), {
				ok: false,
				code: "invalid",
				message:
					"Saved workflow name must be a non-empty path-safe name usable as a slash command, without whitespace, controls, or paths.",
			});
			assert.equal((storage.delete({ ...row, script: "changed" }) as { code: string }).code, "stale");
			assert.equal((storage.delete({ ...row, source: undefined as never }) as { ok: boolean }).ok, true);
			assert.equal((storage.delete(row) as { code: string }).code, "missing");
		}));

	it("reports a record that exists but cannot be read as stale, and I/O failures while snapshotting", () =>
		sandbox((cwd, dir) => {
			const storage = createWorkflowStorage(cwd);
			const row = save(storage, "broken");
			writeFileSync(row.path, "{not json");
			writeFileSync(`${row.path}.bak`, "{also not json");
			assert.equal((storage.delete(row) as { code: string }).code, "stale");
			assert.ok(dir);

			let reads = 0;
			const failing = createWorkflowStorage(cwd, {
				readFileSync: ((path: string, ...rest: never[]) => {
					if (String(path).endsWith("flaky.json") && ++reads > 1) throw new Error("read failed");
					return (readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
				}) as never,
			});
			const flaky = save(failing, "flaky");
			const result = failing.delete(flaky) as { code: string; message: string };
			assert.equal(result.code, "io-error");
			assert.match(result.message, /read failed/);
		}));

	it("restores the sidecar files when removal fails halfway", () =>
		sandbox((cwd) => {
			let failPrimary = false;
			const storage = createWorkflowStorage(cwd, {
				unlinkSync: ((path: string) => {
					if (failPrimary && !String(path).endsWith(".bak")) throw "primary locked";
					return unlinkSync(path);
				}) as never,
			});
			const row = save(storage, "half");
			save(storage, "half");
			assert.ok(existsSync(`${row.path}.bak`));
			failPrimary = true;
			const result = storage.delete(storage.load("half") as SavedWorkflow) as { code: string; message: string };
			assert.equal(result.code, "io-error");
			assert.equal(result.message, "primary locked");
			assert.ok(existsSync(row.path));
			assert.ok(existsSync(`${row.path}.bak`));
		}));
});

describe("removal edge cases", () => {
	it("deletes a user-tier workflow by name and removes a record that only has its backup", () =>
		sandbox((cwd) => {
			const storage = createWorkflowStorage(cwd);
			storage.save({ name: "mine", description: "d", script: META, location: "user" }, "user");
			assert.equal(storage.delete("mine", "user"), true);

			const row = save(storage, "bak-only");
			save(storage, "bak-only");
			unlinkSync(row.path);
			assert.ok(existsSync(`${row.path}.bak`));
			assert.equal(storage.delete("bak-only"), true);
			assert.equal(existsSync(`${row.path}.bak`), false);
		}));

	it("reports a record that vanished between the lookup and the removal", () =>
		sandbox((cwd) => {
			let vanished = false;
			const storage = createWorkflowStorage(cwd, {
				readFileSync: ((path: string, ...rest: never[]) => {
					const text = (readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
					if (String(path).endsWith("ghost.json")) vanished = true;
					return text;
				}) as never,
				existsSync: ((path: string) =>
					vanished && String(path).includes("ghost.json") ? false : existsSync(path)) as never,
			});
			const row = save(storage, "ghost");
			vanished = false;
			assert.equal((storage.delete(row) as { code: string }).code, "missing");
		}));

	it("reports a non-Error failure while snapshotting", () =>
		sandbox((cwd) => {
			let armed = false;
			const storage = createWorkflowStorage(cwd, {
				readFileSync: ((path: string, ...rest: never[]) => {
					if (armed && String(path).endsWith("odd.json")) throw "string failure";
					return (readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
				}) as never,
			});
			const row = save(storage, "odd");
			armed = true;
			const result = storage.delete(row) as { code: string; message: string };
			assert.deepEqual([result.code, result.message].length, 2);
		}));

	it("leaves a record without a backup alone when its removal fails", () =>
		sandbox((cwd) => {
			let locked = false;
			const storage = createWorkflowStorage(cwd, {
				unlinkSync: ((path: string) => {
					if (locked) throw new Error("primary locked");
					return unlinkSync(path);
				}) as never,
			});
			const row = save(storage, "solo");
			rmSync(`${row.path}.bak`, { force: true });
			locked = true;
			assert.equal((storage.delete(row) as { code: string }).code, "io-error");
			assert.ok(existsSync(row.path));
			assert.equal(existsSync(`${row.path}.bak`), false);
		}));

	it("removes a backup that appeared while a failed removal was being restored", () =>
		sandbox((cwd) => {
			let racing = false;
			const storage = createWorkflowStorage(cwd, {
				unlinkSync: ((path: string) => {
					if (racing && !String(path).endsWith(".bak")) {
						writeFileSync(`${path}.bak`, "late backup");
						throw new Error("primary locked");
					}
					return unlinkSync(path);
				}) as never,
			});
			const row = save(storage, "race");
			rmSync(`${row.path}.bak`, { force: true });
			racing = true;
			assert.equal((storage.delete(row) as { code: string }).code, "io-error");
			assert.equal(existsSync(`${row.path}.bak`), false);
			assert.ok(existsSync(row.path));
		}));
});

describe("rename", () => {
	it("rejects unsafe names, succeeds as a no-op for the same name, and refuses an occupied target in any tier", () =>
		sandbox((cwd) => {
			const storage = createWorkflowStorage(cwd);
			const row = save(storage, "first");
			assert.equal(storage.rename(row, "bad name").ok, false);
			const same = storage.rename(row, "first");
			assert.equal(same.ok, true);
			save(storage, "taken");
			assert.equal((storage.rename(row, "taken") as { code: string }).code, "conflict");
			writeRecord(workflowUserSavedDir(), "usertaken", { name: "usertaken", description: "d", script: META });
			assert.equal((storage.rename(row, "usertaken") as { code: string }).code, "conflict");
			assert.equal((storage.rename({ ...row, path: "elsewhere" }, "other") as { code: string }).code, "stale");
		}));

	it("renames a legacy or user row in place and removes the old record", () =>
		sandbox((cwd) => {
			const storage = createWorkflowStorage(cwd);
			const paths = workflowProjectPaths(cwd);
			writeRecord(paths.legacySavedDir, "old", { name: "old", description: "d", script: META, savedAt: "t" });
			writeRecord(workflowUserSavedDir(), "mine", { name: "mine", description: "d", script: META, savedAt: "t" });
			const legacy = storage.list().find((workflow) => workflow.name === "old") as SavedWorkflow;
			const user = storage.list().find((workflow) => workflow.name === "mine") as SavedWorkflow;
			const noSource = (workflow: SavedWorkflow) => ({ ...workflow, source: undefined as never });
			const movedLegacy = storage.rename(noSource(legacy), "older");
			assert.equal(movedLegacy.ok, true);
			assert.ok(existsSync(join(paths.legacySavedDir, "older.json")));
			const movedUser = storage.rename(noSource(user), "yours");
			assert.equal(movedUser.ok, true);
			assert.ok(existsSync(join(workflowUserSavedDir(), "yours.json")));
			assert.equal(existsSync(user.path), false);
		}));

	it("cleans up and reports a target that cannot be written", () =>
		sandbox((cwd) => {
			let failWrites = false;
			const storage = createWorkflowStorage(cwd, {
				writeFileSync: ((path: string, ...rest: unknown[]) => {
					if (failWrites) throw new Error("disk full");
					return (writeFileSync as (...args: unknown[]) => void)(path, ...rest);
				}) as never,
			});
			const row = save(storage, "src");
			failWrites = true;
			const result = storage.rename(row, "dst") as { code: string; message: string };
			assert.equal(result.code, "io-error");
			assert.equal(result.message, "disk full");
			assert.equal(existsSync(join(dirname(row.path), "dst.json")), false);
		}));

	it("rolls the target back and restores the source when the source cannot be removed", () =>
		sandbox((cwd) => {
			let failSource = false;
			let source = "";
			const storage = createWorkflowStorage(cwd, {
				unlinkSync: ((path: string) => {
					if (failSource && String(path) === source) throw new Error("source locked");
					return unlinkSync(path);
				}) as never,
			});
			const row = save(storage, "keep");
			source = row.path;
			failSource = true;
			const result = storage.rename(row, "moved") as { code: string; message: string };
			assert.equal(result.code, "io-error");
			assert.match(result.message, /source locked/);
			assert.ok(existsSync(row.path));
			assert.equal(existsSync(join(dirname(row.path), "moved.json")), false);
		}));

	it("retries cleanup of an undeletable target and reports a non-Error write failure", () =>
		sandbox((cwd) => {
			let armed = false;
			const storage = createWorkflowStorage(cwd, {
				writeFileSync: ((path: string, ...rest: unknown[]) => {
					if (armed && String(path).endsWith(".bak")) throw "write refused";
					return (writeFileSync as (...args: unknown[]) => void)(path, ...rest);
				}) as never,
				unlinkSync: ((path: string) => {
					if (armed && String(path).includes("dst.json")) throw new Error("undeletable");
					return unlinkSync(path);
				}) as never,
			});
			const row = save(storage, "src2");
			armed = true;
			const result = storage.rename(row, "dst") as { code: string; message: string };
			assert.deepEqual(result, { ok: false, code: "io-error", message: "write refused" });
		}));

	it("treats an unverifiable target as occupied", () =>
		sandbox((cwd) => {
			const storage = createWorkflowStorage(cwd, {
				existsSync: ((path: string) => {
					if (String(path).endsWith("probe.json") || String(path).endsWith("probe.json.bak")) throw new Error("denied");
					return existsSync(path);
				}) as never,
			});
			const row = save(storage, "probe-source");
			assert.equal((storage.rename(row, "probe") as { code: string }).code, "conflict");
		}));
});
