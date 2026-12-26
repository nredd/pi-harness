// The shared lifecycle lock under real `lockf(1)` contention, and client launch coordination against the fake helper.
// No Swift helper, `open` or desktop: `spawn` is faked for the client, and lock holders are real processes.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import fsPromises, { cp, link, mkdir, open, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, onTestFinished, test, vi } from "vitest";
import { macosHelperBuild } from "../src/platform/macos/helper-build.mjs";
import {
	HelperLockBusyError,
	resolveMacosHelperLockPath,
	withMacosHelperLock,
} from "../src/platform/macos/helper-lock.mjs";
import { createFakeChild, createFakeSpawn, shortSocketPath, startFakeHelper } from "./support/fake-helper.mjs";
import { holdWithLockf } from "./support/lockf.mjs";

const darwin = process.platform === "darwin";
/** Imported through a variable so the type check does not pull in the untyped installer. */
const SETUP_HELPER: string = "../scripts/setup-helper.mjs";
const current = macosHelperBuild(fileURLToPath(new URL("../", import.meta.url)));
const codeHash = "c".repeat(40);

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.doUnmock("node:net");
	vi.doUnmock("node:os");
	vi.doUnmock("node:child_process");
	vi.doUnmock("../src/platform/macos/helper-image.ts");
	vi.resetModules();
});

function temporaryDirectory(): string {
	return makeTestTempDir("cu-lifecycle-", onTestFinished);
}

/** Whether an independent `lockf` can take the lock right now. */
function lockfCanTake(lockPath: string): boolean {
	const { status } = spawnSync("/usr/bin/lockf", ["-k", "-s", "-t", "0", lockPath, "/usr/bin/true"]);
	assert.ok(status === 0 || status === 75, `lockf exited ${status}`);
	return status === 0;
}

test("one lock path per user, redirected for headless tests only", () => {
	const user = path.join("/srv/u", "Library", "Caches", "pi-computer-use", "lifecycle.lock");
	assert.equal(resolveMacosHelperLockPath({ env: {}, homeDir: "/srv/u" }), user);
	const testHome = { PI_COMPUTER_USE_TEST_HOME: "/scratch" };
	assert.equal(resolveMacosHelperLockPath({ env: testHome }), path.join("/scratch", "lifecycle.lock"));
	assert.equal(
		resolveMacosHelperLockPath({ env: { ...testHome, PI_COMPUTER_USE_LIVE: "1" }, homeDir: "/srv/u" }),
		user,
	);
});

describe("lifecycle lock", () => {
	test("retries while the open reports a holder, then runs the callback once", async () => {
		const lockPath = path.join(temporaryDirectory(), "nested", "l.lock");
		let attempts = 0;
		const busyTwice: typeof open = async (...args) => {
			// Count the locking opens, not the exclusive create before each one.
			if (args[1] !== "wx" && ++attempts <= 2) throw Object.assign(new Error("busy"), { code: "EAGAIN" });
			return await open(...args);
		};
		assert.equal(await withMacosHelperLock(lockPath, async () => "ran", { waitMs: 5_000, open: busyTwice }), "ran");
		assert.equal(attempts, 3);
	});

	test("gives up after the wait without running the callback", async () => {
		const lockPath = path.join(temporaryDirectory(), "l.lock");
		const busy: typeof open = async () => {
			throw Object.assign(new Error("busy"), { code: "EAGAIN" });
		};
		const callback = vi.fn(async () => undefined);
		await assert.rejects(withMacosHelperLock(lockPath, callback, { waitMs: 60, open: busy }), (error) => {
			assert.ok(error instanceof HelperLockBusyError);
			assert.match(error.message, /stayed locked for 60 ms/);
			return true;
		});
		assert.equal(callback.mock.calls.length, 0);
	});

	test("an abort ends the wait, not the callback", async () => {
		const lockPath = path.join(temporaryDirectory(), "l.lock");
		const callback = vi.fn(async () => "ran");
		await assert.rejects(
			withMacosHelperLock(lockPath, callback, { waitMs: 1_000, signal: AbortSignal.abort() }),
			/Operation aborted\./,
		);
		assert.equal(callback.mock.calls.length, 0);
		const controller = new AbortController();
		const late = async () => {
			controller.abort();
			return "finished";
		};
		assert.equal(await withMacosHelperLock(lockPath, late, { waitMs: 1_000, signal: controller.signal }), "finished");
	});

	test("a lock file removed between its creation and the lock is created again", async () => {
		const lockPath = path.join(temporaryDirectory(), "l.lock");
		let locks = 0;
		const removing: typeof open = async (...args) => {
			if (args[1] !== "wx" && ++locks === 1) await rm(lockPath);
			return await open(...args);
		};
		assert.equal(await withMacosHelperLock(lockPath, async () => "ran", { waitMs: 5_000, open: removing }), "ran");
		assert.equal(locks, 2);
	});

	test.each(["unlinked", "replaced"])("a lock file %s under the holder is taken again", async (change) => {
		const lockPath = path.join(temporaryDirectory(), "l.lock");
		const inodes: bigint[] = [];
		const changing: typeof open = async (...args) => {
			const handle = await open(...args);
			if (args[1] === "wx") return handle;
			inodes.push((await handle.stat({ bigint: true })).ino);
			if (inodes.length === 1) {
				await rm(lockPath);
				if (change === "replaced") await writeFile(lockPath, "");
			}
			return handle;
		};
		await withMacosHelperLock(
			lockPath,
			async () => assert.equal((await stat(lockPath, { bigint: true })).ino, inodes.at(-1)),
			{ waitMs: 5_000, open: changing },
		);
		assert.equal(inodes.length, 2);
	});

	test("refuses a symbolic link and reports other open failures", async () => {
		const directory = temporaryDirectory();
		const lockPath = path.join(directory, "l.lock");
		await symlink(path.join(directory, "target"), lockPath);
		await assert.rejects(
			withMacosHelperLock(lockPath, async () => 1, { waitMs: 1_000 }),
			{ code: "ELOOP" },
		);
	});

	/** Report `uid` as the owner of the real home directory. */
	const homeOwnedBy = (uid: number) => {
		const real = fsPromises.stat.bind(fsPromises);
		vi.spyOn(fsPromises, "stat").mockImplementation((async (target: string) =>
			target === os.homedir() ? { uid } : real(target)) as unknown as typeof fsPromises.stat);
	};

	test("as root for another user's home, creates nothing and runs nothing", async () => {
		const home = temporaryDirectory();
		const lockPath = path.join(home, "Library", "Caches", "pi-computer-use", "l.lock");
		homeOwnedBy(501);
		vi.spyOn(process, "getuid").mockReturnValue(0);
		const callback = vi.fn(async () => undefined);
		await assert.rejects(withMacosHelperLock(lockPath, callback, {}), {
			name: "HelperLockRefusedError",
			message: /as root for another user's home.*without sudo/,
		});
		assert.equal(callback.mock.calls.length, 0);
		assert.equal(existsSync(path.join(home, "Library")), false);
	});

	test("refuses a planted hard link as the lock file and leaves what it names untouched", async () => {
		const directory = temporaryDirectory();
		const victim = path.join(directory, "victim");
		const lockPath = path.join(directory, "l.lock");
		await writeFile(victim, "keep", { mode: 0o600 });
		await link(victim, lockPath);
		const before = await stat(victim);
		const callback = vi.fn(async () => undefined);
		await assert.rejects(withMacosHelperLock(lockPath, callback, {}), {
			name: "HelperLockRefusedError",
			message: /not a plain lock file of this user.*Delete it/,
		});
		assert.equal(callback.mock.calls.length, 0);
		const after = await stat(victim);
		assert.deepEqual(
			[after.uid, after.gid, after.mode, after.size],
			[before.uid, before.gid, before.mode, before.size],
		);
	});

	test("refuses a directory in place of the lock file", async () => {
		const lockPath = path.join(temporaryDirectory(), "l.lock");
		await mkdir(lockPath);
		const callback = vi.fn(async () => undefined);
		await assert.rejects(withMacosHelperLock(lockPath, callback, {}), /EISDIR|not a plain lock file/);
		assert.equal(callback.mock.calls.length, 0);
	});

	test("creates a lock file that another user can open, not only its creator", async () => {
		const lockPath = path.join(temporaryDirectory(), "l.lock");
		await withMacosHelperLock(lockPath, async () => undefined, {});
		assert.equal((await stat(lockPath)).mode & 0o777, 0o644 & ~process.umask());
	});

	test("refuses a lock path that opens as something other than a regular file", async () => {
		const lockPath = path.join(temporaryDirectory(), "l.lock");
		const special: typeof open = async (...args) => {
			const handle = await open(...args);
			const real = handle.stat.bind(handle);
			handle.stat = (async (options) =>
				Object.assign(await real(options), { isFile: () => false })) as typeof handle.stat;
			return handle;
		};
		await assert.rejects(
			withMacosHelperLock(lockPath, async () => undefined, { open: special }),
			{
				name: "HelperLockRefusedError",
			},
		);
	});

	test("refuses a lock file that another user owns", async () => {
		const lockPath = path.join(temporaryDirectory(), "l.lock");
		await writeFile(lockPath, "");
		homeOwnedBy((await stat(lockPath)).uid + 1);
		await assert.rejects(
			withMacosHelperLock(lockPath, async () => undefined, {}),
			{ name: "HelperLockRefusedError" },
		);
	});

	test("never changes the metadata of an existing lock file or its directory", async () => {
		const directory = temporaryDirectory();
		const lockPath = path.join(directory, "l.lock");
		await writeFile(lockPath, "", { mode: 0o600 });
		const before = [await stat(directory), await stat(lockPath)];
		await withMacosHelperLock(lockPath, async () => undefined, {});
		const after = [await stat(directory), await stat(lockPath)];
		for (const [index, entry] of after.entries()) {
			assert.deepEqual([entry.uid, entry.gid, entry.mode], [before[index].uid, before[index].gid, before[index].mode]);
		}
	});

	describe.skipIf(!darwin)("against lockf(1)", () => {
		test("excludes lockf both ways and releases after the callback, returned or thrown", async () => {
			const lockPath = path.join(temporaryDirectory(), "l.lock");
			await withMacosHelperLock(lockPath, async () => assert.equal(lockfCanTake(lockPath), false), { waitMs: 1_000 });
			assert.equal(lockfCanTake(lockPath), true);
			await assert.rejects(
				withMacosHelperLock(
					lockPath,
					async () => {
						throw new Error("install failed");
					},
					{ waitMs: 1_000 },
				),
				/install failed/,
			);
			assert.equal(lockfCanTake(lockPath), true);

			const holder = await holdWithLockf(lockPath);
			let ran = false;
			const waiting = withMacosHelperLock(
				lockPath,
				async () => {
					ran = true;
				},
				{ waitMs: 10_000 },
			);
			await delay(250);
			assert.equal(ran, false);
			await holder.release();
			await waiting;
			assert.equal(ran, true);
		});

		test("a killed holder leaves no stale lock", async () => {
			const lockPath = path.join(temporaryDirectory(), "l.lock");
			const { child } = await holdWithLockf(lockPath);
			assert.ok(child.pid);
			const closed = once(child, "close");
			process.kill(-child.pid, "SIGKILL");
			await closed;
			statSync(lockPath);
			assert.equal(await withMacosHelperLock(lockPath, async () => "acquired", { waitMs: 1_000 }), "acquired");
		});

		test("a process started while the lock is held does not inherit it", async () => {
			const lockPath = path.join(temporaryDirectory(), "l.lock");
			const child = await withMacosHelperLock(lockPath, async () => spawn("/bin/sleep", ["30"], { stdio: "ignore" }), {
				waitMs: 1_000,
			});
			onTestFinished(() => {
				child.kill("SIGKILL");
			});
			assert.equal(lockfCanTake(lockPath), true);
		});
	});
});

/**
 * A fresh `helper.ts` over a temporary home and installed executable. The fake helper starts stopped (nothing
 * listens) and `open` only records, so each test decides when the launched daemon binds.
 */
async function launchRig(opening: () => ReturnType<typeof createFakeChild> | { exitCode: number }) {
	const home = temporaryDirectory();
	const app = path.join(home, "fixture.app");
	const executable = path.join(app, "Contents", "MacOS", "bridge");
	mkdirSync(path.dirname(executable), { recursive: true });
	writeFileSync(executable, "not executed\n", { mode: 0o755 });
	const stats = statSync(executable, { bigint: true });
	const socketPath = shortSocketPath();
	const fake = await startFakeHelper({
		socketPath,
		diagnostics: {
			protocolVersion: 8,
			buildIdentity: current,
			executablePath: executable,
			executableId: `${BigInt.asUintN(64, stats.dev)}:${BigInt.asUintN(64, stats.ino)}`,
			codeHash,
		},
	});
	await fake.stop();
	onTestFinished(() => fake.stop());
	vi.stubEnv("PI_CU_SOCKET_PATH", undefined);
	vi.stubEnv("PI_COMPUTER_USE_HELPER_APP_PATH", app);
	// Every spawn is faked below; this selects the fixture app and the temporary home's lock.
	vi.stubEnv("PI_COMPUTER_USE_LIVE", "1");
	vi.doMock("node:os", async (original) => {
		const real = await original<typeof import("node:os")>();
		return { ...real, default: { ...real, homedir: () => home }, homedir: () => home };
	});
	vi.doMock("node:net", async (original) => {
		const real = await original<typeof import("node:net")>();
		return { ...real, default: { ...real, createConnection: () => real.createConnection(socketPath) } };
	});
	const fakeSpawn = createFakeSpawn({ open: opening });
	vi.doMock("node:child_process", async (original) => ({ ...(await original<object>()), spawn: fakeSpawn }));
	vi.doMock("../src/platform/macos/helper-image.ts", () => ({ installedCodeHash: async () => codeHash }));
	const { MacosHelperClient } = await import("../src/platform/macos/helper.ts");
	return {
		client: new MacosHelperClient(),
		fake,
		home,
		app,
		opens: () => fakeSpawn.calls.length,
		lockPath: path.join(home, "Library", "Caches", "pi-computer-use", "lifecycle.lock"),
	};
}

describe.skipIf(!darwin)("client launch under the lifecycle lock", () => {
	test("waits for another process's lock before launching", async () => {
		const rig = await launchRig(() => ({ exitCode: 0 }));
		const holder = await holdWithLockf(rig.lockPath);
		const started = rig.client.ensureDaemon();
		await delay(300);
		assert.equal(rig.opens(), 0);
		await holder.release();
		await vi.waitFor(() => assert.equal(rig.opens(), 1));
		await rig.fake.start();
		assert.equal(await started, true);
		assert.equal(rig.opens(), 1);
	});

	test("does not launch when the holder brought the helper up meanwhile", async () => {
		const rig = await launchRig(() => ({ exitCode: 0 }));
		const holder = await holdWithLockf(rig.lockPath);
		const started = rig.client.ensureDaemon();
		await delay(200);
		await rig.fake.start();
		await holder.release();
		assert.equal(await started, true);
		assert.equal(rig.opens(), 0);
	});

	test("holds the lock after `open` exits, until the socket answers", async () => {
		const rig = await launchRig(() => ({ exitCode: 0 }));
		const started = rig.client.ensureDaemon();
		await vi.waitFor(() => assert.equal(rig.opens(), 1));
		await delay(250);
		assert.equal(lockfCanTake(rig.lockPath), false);
		await rig.fake.start();
		assert.equal(await started, true);
		assert.equal(lockfCanTake(rig.lockPath), true);
	});

	test("an abort after `open` still holds the lock until the launch is ready", async () => {
		const rig = await launchRig(() => createFakeChild({ hang: true }));
		const controller = new AbortController();
		const abandoned = rig.client.ensureDaemon(controller.signal);
		await vi.waitFor(() => assert.equal(rig.opens(), 1));
		controller.abort();
		await assert.rejects(abandoned, /Operation aborted\./);
		await delay(250);
		assert.equal(lockfCanTake(rig.lockPath), false);
		await rig.fake.start();
		await vi.waitFor(() => assert.equal(lockfCanTake(rig.lockPath), true));
		assert.equal(rig.opens(), 1);
	});

	test("an abort while waiting for the lock never launches", async () => {
		const rig = await launchRig(() => ({ exitCode: 0 }));
		const holder = await holdWithLockf(rig.lockPath);
		const controller = new AbortController();
		const abandoned = rig.client.ensureDaemon(controller.signal);
		await delay(200);
		controller.abort();
		await assert.rejects(abandoned, /Operation aborted\./);
		await holder.release();
		await delay(200);
		assert.equal(rig.opens(), 0);
		assert.equal(lockfCanTake(rig.lockPath), true);
	});

	test("a launch that never becomes ready releases the lock", async () => {
		const rig = await launchRig(() => ({ exitCode: 1 }));
		assert.equal(await rig.client.ensureDaemon(), false);
		assert.equal(rig.opens(), 1);
		assert.equal(lockfCanTake(rig.lockPath), true);
	}, 30_000);

	test("an install waits out the readiness window, and a launch waits out an install", async () => {
		const rig = await launchRig(() => ({ exitCode: 0 }));
		// The real installer, over the same home, app and lock; every process it would start is faked.
		const { defaultDeps, main } = await import(SETUP_HELPER);
		const root = temporaryDirectory();
		const bundle = path.join(root, "prebuilt", "macos", "universal", "pi-computer-use.app");
		mkdirSync(path.join(bundle, "Contents", "MacOS"), { recursive: true });
		writeFileSync(path.join(bundle, "Contents", "MacOS", "bridge"), "new\n", { mode: 0o755 });
		writeFileSync(path.join(bundle, "Contents", "Info.plist"), "<plist/>");
		const steps: string[] = [];
		let finishDitto = () => {};
		const dittoGate = new Promise<void>((resolve) => {
			finishDitto = resolve;
		});
		const real = defaultDeps();
		const deps = {
			...real,
			platform: "darwin",
			env: { PI_COMPUTER_USE_HELPER_APP_PATH: rig.app },
			rootDir: root,
			os: { ...real.os, homedir: () => rig.home },
			execFile: async (command: string) => {
				steps.push(command);
				throw Object.assign(new Error("no match"), { code: 1 });
			},
			spawn: (command: string, args: string[]) => {
				const child = createFakeChild({ hang: true });
				steps.push(command);
				void (async () => {
					// The caller attaches its listeners after `spawn` returns.
					await delay(0);
					if (command === "/usr/bin/ditto") {
						await dittoGate;
						await cp(args[0] as string, args[1] as string, { recursive: true });
					}
					child.exit(0);
				})();
				return child;
			},
			console: { log: () => {}, warn: () => {}, error: (message: string) => steps.push(message) },
			exit: (code: number) => steps.push(`exit ${code}`),
		};

		const launching = rig.client.ensureDaemon();
		await vi.waitFor(() => assert.equal(rig.opens(), 1));
		const installing = main([], deps);
		await delay(300);
		assert.equal(steps.length, 0, `setup neither probes nor stops a helper that is still starting: ${steps}`);
		await rig.fake.start();
		assert.equal(await launching, true);
		await vi.waitFor(() => assert.ok(steps.includes("/usr/bin/ditto"), steps.join(", ")));

		// Now the reverse: the install holds the lock and the daemon is gone.
		await rig.fake.stop();
		const { MacosHelperClient } = await import("../src/platform/macos/helper.ts");
		const second = new MacosHelperClient().ensureDaemon();
		await delay(300);
		assert.equal(rig.opens(), 1, "nothing is launched from a half-replaced bundle");
		finishDitto();
		await installing;
		await vi.waitFor(() => assert.equal(rig.opens(), 2));
		await rig.fake.start();
		assert.equal(await second, true);
		assert.equal(steps.filter((step) => step.startsWith("exit")).length, 0, `setup succeeded: ${steps.join(", ")}`);
	});
});
