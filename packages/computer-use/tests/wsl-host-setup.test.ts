import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import realFs from "node:fs/promises";
import path from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, onTestFinished, test } from "vitest";
import {
	assertNoSymlinkPath,
	assertPlatformArchitecture,
	assertWslHostDiagnostics,
	detectWsl,
	inspectWslHostLock,
	isWslHostPath,
	PLATFORM_ARCHITECTURE_VERSION,
	REQUIRED_PLATFORM_INVARIANTS,
	readUserWslHostConfig,
	userWslConfigPath,
	validateWslHostDescriptor,
	verifyWslHelperExecutable,
	verifyWslHostAgentConfig,
	verifyWslHostBuildPrerequisites,
	WINDOWS_EFFECT_TIME_BLOCKLIST_CAPABILITY,
	WINDOWS_HELPER_PROTOCOL_VERSION,
	WINDOWS_LIVE_TARGET_CAPABILITY,
	WINDOWS_REQUEST_DEADLINE_CAPABILITY,
	WINDOWS_SESSION_DIAGNOSTICS_CAPABILITY,
	WSL_HOST_MINGW_GCC,
	WSL_HOST_WINDOWS_TARGET,
	type WslBuildPrereqOps,
	type WslContractFsOps,
	WslHelperContractError,
} from "../src/platform/helper-contract.mjs";

const PE_BYTES = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(62, 0x90)]);
const PE_DIGEST = createHash("sha256").update(PE_BYTES).digest("hex");
const HOST_BASE = "/mnt/c/TestHost";

function makeValidDiagnostics(overrides: Record<string, unknown> = {}) {
	return {
		protocolVersion: WINDOWS_HELPER_PROTOCOL_VERSION,
		architectureVersion: 1,
		invariants: [...REQUIRED_PLATFORM_INVARIANTS],
		pid: 1234,
		session_id: 1,
		window_station: "WinSta0",
		input_desktop: "Default",
		integrity_level: 8192,
		capabilities: [
			WINDOWS_LIVE_TARGET_CAPABILITY,
			WINDOWS_REQUEST_DEADLINE_CAPABILITY,
			WINDOWS_SESSION_DIAGNOSTICS_CAPABILITY,
			WINDOWS_EFFECT_TIME_BLOCKLIST_CAPABILITY,
		],
		...overrides,
	};
}

function makeMappedFs(root: string, overrides: WslContractFsOps = {}): Required<WslContractFsOps> {
	const realRoot = realpathSync(root);
	const toReal = (target: string): string => {
		if (target === HOST_BASE) return realRoot;
		if (target.startsWith(`${HOST_BASE}/`)) return path.join(realRoot, target.slice(HOST_BASE.length + 1));
		return target;
	};
	const toVirtual = (target: string): string => {
		if (target === realRoot) return HOST_BASE;
		if (target.startsWith(`${realRoot}/`)) return `${HOST_BASE}/${target.slice(realRoot.length + 1)}`;
		return target;
	};
	return {
		access: (target: string, mode?: number) => realFs.access(toReal(target), mode),
		lstat: (target: string) => realFs.lstat(toReal(target)),
		open: (target: string, flags: number, mode?: number) => realFs.open(toReal(target), flags, mode),
		realpath: async (target: string) => toVirtual(await realFs.realpath(toReal(target))),
		...overrides,
	};
}

describe("helper-contract pure & fs checks", () => {
	test("assertPlatformArchitecture validates version and invariants", () => {
		assertPlatformArchitecture("Windows", {
			architectureVersion: 1,
			invariants: [...REQUIRED_PLATFORM_INVARIANTS],
		});
		assert.throws(() => assertPlatformArchitecture("Windows", undefined), /expected 1, got unknown/);
		assert.throws(
			() => assertPlatformArchitecture("Windows", { architectureVersion: 2, invariants: [] }),
			/expected 1, got 2/,
		);
		assert.throws(
			() =>
				assertPlatformArchitecture("Windows", {
					architectureVersion: 1,
					invariants: "bad",
				}),
			/does not satisfy the shared computer-use contract/,
		);
	});

	test("helper-contract matches native Windows bridge constants and capabilities", async () => {
		const bridgeRoot = path.resolve(import.meta.dirname, "..", "native", "windows", "bridge-rs", "src");
		const [protocolRs, mainRs] = await Promise.all([
			realFs.readFile(path.join(bridgeRoot, "protocol.rs"), "utf8"),
			realFs.readFile(path.join(bridgeRoot, "main.rs"), "utf8"),
		]);
		assert.equal(Number(protocolRs.match(/PROTOCOL_VERSION:\s*u32\s*=\s*(\d+)/)?.[1]), WINDOWS_HELPER_PROTOCOL_VERSION);
		assert.equal(Number(mainRs.match(/"architectureVersion":\s*(\d+)/)?.[1]), PLATFORM_ARCHITECTURE_VERSION);
		const rustInvariants = [...(mainRs.match(/"invariants":\s*\[([^\]]*)\]/)?.[1] ?? "").matchAll(/"([a-z-]+)"/g)].map(
			(m) => m[1],
		);
		assert.deepEqual(rustInvariants, [...REQUIRED_PLATFORM_INVARIANTS]);
		assert.ok(mainRs.includes(WINDOWS_LIVE_TARGET_CAPABILITY));
		assert.ok(mainRs.includes(WINDOWS_REQUEST_DEADLINE_CAPABILITY));
		assert.ok(mainRs.includes(WINDOWS_SESSION_DIAGNOSTICS_CAPABILITY));
		assert.ok(mainRs.includes(WINDOWS_EFFECT_TIME_BLOCKLIST_CAPABILITY));
	});

	test("detectWsl checks env, binfmt entries, and /proc/version", () => {
		assert.equal(typeof detectWsl(), "boolean");
		assert.equal(typeof detectWsl({}), "boolean");
		assert.equal(typeof detectWsl({}, { existsSync: () => false }), "boolean");
		assert.equal(detectWsl({ WSL_DISTRO_NAME: "Ubuntu" }), true);
		assert.equal(detectWsl({ WSL_INTEROP: "/run/WSL/1_interop" }), true);
		assert.equal(detectWsl({}, { existsSync: (p) => p.endsWith("WSLInterop-late") }), true);
		assert.equal(detectWsl({}, { existsSync: () => false, readFileSync: () => "Linux 6.6-microsoft-WSL2" }), true);
		assert.equal(detectWsl({}, { existsSync: () => false, readFileSync: () => "Linux 6.8.0-generic" }), false);
		assert.equal(
			detectWsl(
				{},
				{
					existsSync: () => false,
					readFileSync: () => {
						throw new Error("ENOENT");
					},
				},
			),
			false,
		);
	});

	test("userWslConfigPath handles explicit PI_CODING_AGENT_DIR variants and missing env", () => {
		assert.equal(
			userWslConfigPath({ HOME: "/tmp/test-home", PI_CODING_AGENT_DIR: "~" }),
			"/tmp/test-home/extensions/pi-computer-use.json",
		);
		assert.equal(userWslConfigPath({ PI_CODING_AGENT_DIR: "~/custom" }), undefined);
		assert.equal(userWslConfigPath({}), undefined);
	});

	test("validateWslHostDescriptor rejects invalid inputs", () => {
		const valid = validateWslHostDescriptor({
			enabled: true,
			helper: `${HOST_BASE}/helpers/abcd/windows-bridge.exe`,
			sha256: "A".repeat(64),
			lock: `${HOST_BASE}/shared-input-lease`,
		});
		assert.equal(valid.sha256, "a".repeat(64));

		for (const bad of [
			null,
			[],
			"str",
			{},
			{ enabled: true },
			{ enabled: true, a: 1, b: 2, c: 3 },
			{ enabled: false, helper: "/mnt/c/a.exe", sha256: "a".repeat(64), lock: "/mnt/c/l" },
		]) {
			assert.throws(() => validateWslHostDescriptor(bad), WslHelperContractError);
		}
		assert.throws(
			() =>
				validateWslHostDescriptor({ enabled: true, helper: "/tmp/a.exe", sha256: "a".repeat(64), lock: "/mnt/c/l" }),
			/helper path/,
		);
		assert.throws(
			() =>
				validateWslHostDescriptor({
					enabled: true,
					helper: "/mnt/c/not-an-exe.bin",
					sha256: "a".repeat(64),
					lock: "/mnt/c/l",
				}),
			/helper path/,
		);
		assert.throws(
			() => validateWslHostDescriptor({ enabled: true, helper: "/mnt/c/a.exe", sha256: "xyz", lock: "/mnt/c/l" }),
			/helper digest/,
		);
		assert.throws(
			() =>
				validateWslHostDescriptor({
					enabled: true,
					helper: "/mnt/c/a.exe",
					sha256: "a".repeat(64),
					lock: "/tmp/l",
				}),
			/lock path/,
		);
		assert.throws(
			() =>
				validateWslHostDescriptor({
					enabled: true,
					helper: "/mnt/c/a.exe",
					sha256: "a".repeat(64),
					lock: "/mnt/c/a.exe",
				}),
			/lock path/,
		);
		assert.throws(
			() =>
				validateWslHostDescriptor({
					enabled: true,
					helper: "/mnt/c/l/a.exe",
					sha256: "a".repeat(64),
					lock: "/mnt/c/l",
				}),
			/lock path/,
		);
		assert.equal(isWslHostPath("/mnt/c/valid/path"), true);
		assert.equal(isWslHostPath("/mnt/c/../bad"), false);
	});

	test("verifyWslHelperExecutable validates PE header, size, and chunk loop", async () => {
		const dir = realpathSync(makeTestTempDir("verify-exe-", onTestFinished));
		const good = path.join(dir, "good.exe");
		writeFileSync(good, PE_BYTES);
		chmodSync(good, 0o700);
		assert.equal(await verifyWslHelperExecutable(good), PE_DIGEST);
		assert.equal(
			await verifyWslHelperExecutable(good, { expectedSha256: PE_DIGEST, requirePeHeader: true }),
			PE_DIGEST,
		);

		const badPe = path.join(dir, "bad.exe");
		writeFileSync(badPe, "NOTPE");
		chmodSync(badPe, 0o700);
		await assert.rejects(verifyWslHelperExecutable(badPe, { requirePeHeader: true }), /Windows PE/);

		const tiny = path.join(dir, "tiny.exe");
		writeFileSync(tiny, "M");
		chmodSync(tiny, 0o700);
		await assert.rejects(verifyWslHelperExecutable(tiny, { requirePeHeader: true }), /Windows PE/);

		const empty = path.join(dir, "empty.exe");
		writeFileSync(empty, "");
		chmodSync(empty, 0o700);
		await assert.rejects(verifyWslHelperExecutable(empty, { requirePeHeader: true }), /Windows PE/);

		const oversizedFs: WslContractFsOps = {
			open: async () =>
				({
					stat: async () => ({ isFile: () => true, size: 10 }),
					read: async (buf: Buffer) => {
						buf.fill(0x4d);
						return { bytesRead: buf.length, buffer: buf };
					},
					close: async () => {},
				}) as never,
		};
		await assert.rejects(
			verifyWslHelperExecutable(good, { requireCanonical: false, requireExecutable: false, fsOps: oversizedFs }),
			/exceeded 64MiB/,
		);
	});

	test("assertNoSymlinkPath and inspectWslHostLock handle symlinks, missing parents, and errors", async () => {
		const dir = realpathSync(makeTestTempDir("lock-check-", onTestFinished));
		const realSub = path.join(dir, "real");
		mkdirSync(realSub);
		const linkSub = path.join(dir, "link");
		symlinkSync(realSub, linkSub);

		await assert.rejects(assertNoSymlinkPath(path.join(linkSub, "child"), "Target"), /must not use symlinks/);
		await assert.rejects(
			assertNoSymlinkPath(path.join(dir, "x"), "Target", {
				lstat: async () => {
					throw Object.assign(new Error("io"), { code: "EIO" });
				},
			}),
			/cannot be inspected/,
		);
		await assert.rejects(
			assertNoSymlinkPath(realSub, "Target", {
				realpath: async () => "/other/location",
			}),
			/must not traverse symlinks/,
		);

		await assert.rejects(inspectWslHostLock("/tmp/lock"), /invalid WSL host lock path/);
		await assert.rejects(inspectWslHostLock("/mnt/z/__pi_cu_missing__/lease"), /invalid|parent directory/);
		const mapped = makeMappedFs(dir);
		await assert.rejects(inspectWslHostLock(`${HOST_BASE}/missing/lock`, mapped), /parent directory does not exist/);
		const fileParent = path.join(dir, "file-parent");
		writeFileSync(fileParent, "x");
		await assert.rejects(
			inspectWslHostLock(`${HOST_BASE}/file-parent/lock`, mapped),
			/parent must be a real directory/,
		);
		await assert.rejects(
			inspectWslHostLock(`${HOST_BASE}/lock`, {
				...mapped,
				realpath: async () => "/elsewhere",
			}),
			/parent must not traverse symlinks/,
		);

		const lockLink = path.join(dir, "lease-link");
		symlinkSync(realSub, lockLink);
		await assert.rejects(inspectWslHostLock(`${HOST_BASE}/lease-link`, mapped), /must not use symlinks/);
		const lockFile = path.join(dir, "lease-file");
		writeFileSync(lockFile, "x");
		await assert.rejects(inspectWslHostLock(`${HOST_BASE}/lease-file`, mapped), /not a directory/);

		assert.deepEqual(await inspectWslHostLock(`${HOST_BASE}/missing-lease`, mapped), { retainedLease: false });
		assert.deepEqual(await inspectWslHostLock(`${HOST_BASE}/real`, mapped), { retainedLease: true });

		await assert.rejects(
			inspectWslHostLock(`${HOST_BASE}/real`, {
				...mapped,
				lstat: async (p: string) => {
					if (p.endsWith("/real")) throw Object.assign(new Error("perm"), { code: "EACCES" });
					return mapped.lstat(p);
				},
				realpath: async () => HOST_BASE,
			}),
			/cannot be inspected/,
		);
		await assert.rejects(
			inspectWslHostLock(`${HOST_BASE}/real`, {
				...mapped,
				realpath: async (p: string) => (p.endsWith("/real") ? "/other" : HOST_BASE),
			}),
			/must not traverse symlinks/,
		);
	});

	test("assertWslHostDiagnostics enforces requireEffectTimeBlocklist", () => {
		const valid = makeValidDiagnostics();
		assert.deepEqual(assertWslHostDiagnostics(valid, { requireEffectTimeBlocklist: true }), {
			hasEffectTimeBlocklist: true,
		});
		const noBlocklist = makeValidDiagnostics({
			capabilities: [
				WINDOWS_LIVE_TARGET_CAPABILITY,
				WINDOWS_REQUEST_DEADLINE_CAPABILITY,
				WINDOWS_SESSION_DIAGNOSTICS_CAPABILITY,
			],
		});
		assert.deepEqual(assertWslHostDiagnostics(noBlocklist), { hasEffectTimeBlocklist: false });
		assert.throws(
			() => assertWslHostDiagnostics(noBlocklist, { requireEffectTimeBlocklist: true }),
			/effect-time-blocklist-v1/,
		);
		assert.throws(() => assertWslHostDiagnostics(null), /protocol mismatch/);
	});
});

describe("verifyWslHostAgentConfig", () => {
	test("handles missing, linked, invalid, skipped, warned, and passed agent/descriptor configs", async () => {
		const tmp = realpathSync(makeTestTempDir("verify-agent-", onTestFinished));
		const winRoot = path.join(tmp, "win");
		mkdirSync(winRoot);
		const linkRoot = path.join(tmp, "win-link");
		symlinkSync(winRoot, linkRoot, "dir");
		const mapped = makeMappedFs(linkRoot);
		const helperReal = path.join(winRoot, "helpers", PE_DIGEST.slice(0, 16), "windows-bridge.exe");
		mkdirSync(path.dirname(helperReal), { recursive: true });
		writeFileSync(helperReal, PE_BYTES);
		chmodSync(helperReal, 0o700);
		const validDesc = {
			enabled: true,
			helper: `${HOST_BASE}/helpers/${PE_DIGEST.slice(0, 16)}/windows-bridge.exe`,
			sha256: PE_DIGEST,
			lock: `${HOST_BASE}/shared-input-lease`,
		};

		assert.equal((await verifyWslHostAgentConfig({})).status, "fail");
		assert.equal((await verifyWslHostAgentConfig({ descriptorPath: path.join(tmp, "missing.json") })).status, "fail");

		const descFile = path.join(tmp, "desc.json");
		writeFileSync(descFile, JSON.stringify(validDesc));
		assert.equal((await verifyWslHostAgentConfig({ descriptorPath: descFile })).status, "fail");
		const descLink = path.join(tmp, "desc-link.json");
		symlinkSync(descFile, descLink);
		assert.equal((await verifyWslHostAgentConfig({ descriptorPath: descLink, fsOps: mapped })).status, "fail");
		const passDesc = await verifyWslHostAgentConfig({ descriptorPath: descFile, fsOps: mapped });
		assert.equal(passDesc.status, "pass");
		assert.equal(passDesc.verified, 1);

		const agentDir = path.join(tmp, "agent");
		mkdirSync(agentDir);
		assert.equal((await verifyWslHostAgentConfig({ agentDir, fsOps: mapped })).status, "skip");

		const extDir = path.join(agentDir, "extensions");
		writeFileSync(extDir, "not a dir");
		assert.equal((await verifyWslHostAgentConfig({ agentDir, fsOps: mapped })).status, "fail");
		await realFs.rm(extDir);

		const realExt = path.join(tmp, "real-ext");
		mkdirSync(realExt);
		symlinkSync(realExt, extDir);
		assert.equal((await verifyWslHostAgentConfig({ agentDir, fsOps: mapped })).status, "fail");
		await realFs.rm(extDir);

		mkdirSync(extDir);
		assert.equal((await verifyWslHostAgentConfig({ agentDir, fsOps: mapped })).status, "skip");
		const cfgPath = path.join(extDir, "pi-computer-use.json");
		symlinkSync(descFile, cfgPath);
		assert.equal((await verifyWslHostAgentConfig({ agentDir, fsOps: mapped })).status, "fail");
		await realFs.rm(cfgPath);

		writeFileSync(cfgPath, "{bad");
		assert.equal((await verifyWslHostAgentConfig({ agentDir, fsOps: mapped })).status, "fail");
		writeFileSync(cfgPath, "[]");
		assert.equal((await verifyWslHostAgentConfig({ agentDir, fsOps: mapped })).status, "fail");
		writeFileSync(cfgPath, "null");
		assert.equal((await verifyWslHostAgentConfig({ agentDir, fsOps: mapped })).status, "fail");
		assert.equal(readUserWslHostConfig({ PI_CODING_AGENT_DIR: agentDir }), undefined);
		writeFileSync(cfgPath, "123");
		assert.equal((await verifyWslHostAgentConfig({ agentDir, fsOps: mapped })).status, "fail");
		assert.equal(readUserWslHostConfig({ PI_CODING_AGENT_DIR: agentDir }), undefined);
		writeFileSync(cfgPath, " ".repeat(1024 * 1024 + 10));
		assert.equal((await verifyWslHostAgentConfig({ agentDir, fsOps: mapped })).status, "fail");
		writeFileSync(cfgPath, JSON.stringify({ browser_use: true }));
		assert.equal((await verifyWslHostAgentConfig({ agentDir, fsOps: mapped })).status, "skip");
		writeFileSync(cfgPath, JSON.stringify({ wsl_host: "bad" }));
		assert.equal((await verifyWslHostAgentConfig({ agentDir, fsOps: mapped })).status, "fail");
		writeFileSync(cfgPath, JSON.stringify({ wsl_host: { enabled: false } }));
		assert.equal((await verifyWslHostAgentConfig({ agentDir, fsOps: mapped })).status, "skip");

		writeFileSync(cfgPath, JSON.stringify({ wsl_host: validDesc }));
		assert.equal((await verifyWslHostAgentConfig({ agentDir, fsOps: mapped })).status, "pass");

		mkdirSync(path.join(winRoot, "shared-input-lease"));
		const warned = await verifyWslHostAgentConfig({ agentDir, fsOps: mapped });
		assert.equal(warned.status, "warn");
		assert.equal(warned.reason, "retained WSL input lease present");
		await realFs.rmdir(path.join(winRoot, "shared-input-lease"));

		await realFs.rm(helperReal);
		const missingHelper = await verifyWslHostAgentConfig({ agentDir, fsOps: mapped });
		assert.equal(missingHelper.status, "fail");
		assert.match(missingHelper.reason, /missing, linked, or not executable/);

		assert.equal(
			(
				await verifyWslHostAgentConfig({
					agentDir,
					fsOps: {
						...mapped,
						lstat: async (p: string) => {
							if (p === extDir) throw Object.assign(new Error("io"), { code: "EIO" });
							return mapped.lstat(p);
						},
					},
				})
			).status,
			"fail",
		);
		assert.equal(
			(
				await verifyWslHostAgentConfig({
					agentDir,
					fsOps: {
						...mapped,
						lstat: async (p: string) => {
							if (p === cfgPath) throw Object.assign(new Error("io"), { code: "EIO" });
							return mapped.lstat(p);
						},
					},
				})
			).status,
			"fail",
		);
		writeFileSync(helperReal, PE_BYTES);
		chmodSync(helperReal, 0o700);
		assert.equal(
			(
				await verifyWslHostAgentConfig({
					descriptorPath: descFile,
					fsOps: {
						...mapped,
						open: async (p: string, flags: number, mode?: number) => {
							if (p.endsWith("desc.json")) return mapped.open(p, flags, mode);
							return {
								stat: async () => ({ isFile: () => true, size: 10 }),
								read: async (buf: Buffer) => {
									buf.fill(0x20);
									return { bytesRead: buf.length, buffer: buf };
								},
								close: async () => {},
							} as never;
						},
					},
				})
			).status,
			"fail",
		);
		assert.equal(
			(
				await verifyWslHostAgentConfig({
					descriptorPath: descFile,
					fsOps: {
						...mapped,
						open: async (p: string, flags: number, mode?: number) => {
							if (p.endsWith("desc.json")) return mapped.open(p, flags, mode);
							throw new Error("boom");
						},
					},
				})
			).status,
			"fail",
		);
		assert.equal(
			(
				await verifyWslHostAgentConfig({
					descriptorPath: descFile,
					fsOps: {
						...mapped,
						open: async () =>
							({
								stat: async () => ({ isFile: () => true, size: 10 }),
								read: async (buf: Buffer) => {
									buf.fill(0x20);
									return { bytesRead: buf.length, buffer: buf };
								},
								close: async () => {},
							}) as never,
					},
				})
			).status,
			"fail",
		);
		assert.equal(
			(
				await verifyWslHostAgentConfig({
					descriptorPath: descFile,
					fsOps: {
						...mapped,
						open: async () => {
							throw new Error("desc-open-fail");
						},
					},
				})
			).status,
			"fail",
		);
	});
});

describe("verifyWslHostBuildPrerequisites", () => {
	function makePrereqOps(
		overrides: {
			hasMingw?: boolean;
			rustupWhich?: string | Error;
			cargoVersionOk?: boolean;
			targets?: string | Error;
		} = {},
	): WslBuildPrereqOps {
		return {
			access: async (target: string) => {
				if (target === WSL_HOST_MINGW_GCC && overrides.hasMingw !== false) return;
				throw Object.assign(new Error(`missing ${target}`), { code: "ENOENT" });
			},
			execFile: async (cmd: string, args: string[]) => {
				if (cmd === "rustup" && args[0] === "which") {
					if (overrides.rustupWhich instanceof Error) throw overrides.rustupWhich;
					if (typeof overrides.rustupWhich === "string") return { stdout: overrides.rustupWhich, stderr: "" };
					return { stdout: "/opt/rustup/toolchains/stable/bin/cargo\n", stderr: "" };
				}
				if (cmd === "rustup" && args[0] === "target") {
					if (overrides.targets instanceof Error) throw overrides.targets;
					if (typeof overrides.targets === "string") return { stdout: overrides.targets, stderr: "" };
					return { stdout: `x86_64-unknown-linux-gnu\n${WSL_HOST_WINDOWS_TARGET}\n`, stderr: "" };
				}
				if (path.basename(cmd) === "cargo") {
					if (overrides.cargoVersionOk === false) {
						throw Object.assign(new Error("cargo missing"), { code: "ENOENT" });
					}
					return { stdout: "cargo 1.97.1\n", stderr: "" };
				}
				throw Object.assign(new Error(`unexpected ${cmd}`), { code: "ENOENT" });
			},
		};
	}

	test("resolves rustup cargo and PATH, handles empty rustup output, and allows PATH cargo when rustup is absent", async () => {
		const withPath = await verifyWslHostBuildPrerequisites({
			env: { PATH: "/usr/bin" },
			ops: makePrereqOps(),
		});
		assert.equal(withPath.cargoCommand, "/opt/rustup/toolchains/stable/bin/cargo");
		assert.equal(withPath.cargoEnv?.PATH, `/opt/rustup/toolchains/stable/bin${path.delimiter}/usr/bin`);

		const withoutPath = await verifyWslHostBuildPrerequisites({
			env: {},
			ops: makePrereqOps(),
		});
		assert.equal(withoutPath.cargoCommand, "/opt/rustup/toolchains/stable/bin/cargo");
		assert.equal(withoutPath.cargoEnv?.PATH, "/opt/rustup/toolchains/stable/bin");

		const emptyRustup = await verifyWslHostBuildPrerequisites({
			ops: makePrereqOps({ rustupWhich: "   \n" }),
		});
		assert.equal(emptyRustup.cargoCommand, "cargo");
		assert.equal(emptyRustup.cargoEnv, undefined);

		const noRustup = await verifyWslHostBuildPrerequisites({
			env: { PATH: "/usr/bin" },
			ops: makePrereqOps({
				rustupWhich: Object.assign(new Error("missing rustup"), { code: "ENOENT" }),
			}),
		});
		assert.equal(noRustup.cargoCommand, "cargo");
		assert.equal(noRustup.cargoEnv, undefined);
	});

	test("fails early with actionable hints for missing mingw, cargo, rustup target, and combined gaps", async () => {
		await assert.rejects(
			verifyWslHostBuildPrerequisites({
				env: {},
				ops: makePrereqOps({ hasMingw: false }),
			}),
			(error: unknown) =>
				error instanceof WslHelperContractError &&
				error.message.includes(WSL_HOST_MINGW_GCC) &&
				error.message.includes("gcc-mingw-w64-x86-64"),
		);

		await assert.rejects(
			verifyWslHostBuildPrerequisites({
				env: {},
				ops: makePrereqOps({
					rustupWhich: Object.assign(new Error("missing rustup"), { code: "ENOENT" }),
					cargoVersionOk: false,
				}),
			}),
			(error: unknown) =>
				error instanceof WslHelperContractError &&
				error.message.includes("cargo") &&
				error.message.includes("https://rustup.rs") &&
				error.message.includes(`rustup target add ${WSL_HOST_WINDOWS_TARGET}`),
		);

		await assert.rejects(
			verifyWslHostBuildPrerequisites({
				env: {},
				ops: makePrereqOps({
					rustupWhich: Object.assign(new Error("no default toolchain"), { code: 1 }),
					cargoVersionOk: false,
				}),
			}),
			(error: unknown) =>
				error instanceof WslHelperContractError &&
				error.message.includes("cargo") &&
				error.message.includes(`rustup target add ${WSL_HOST_WINDOWS_TARGET}`),
		);

		await assert.rejects(
			verifyWslHostBuildPrerequisites({
				env: {},
				ops: makePrereqOps({ targets: "x86_64-unknown-linux-gnu\n" }),
			}),
			(error: unknown) =>
				error instanceof WslHelperContractError &&
				error.message.includes(WSL_HOST_WINDOWS_TARGET) &&
				error.message.includes(`rustup target add ${WSL_HOST_WINDOWS_TARGET}`),
		);

		await assert.rejects(
			verifyWslHostBuildPrerequisites({
				env: {},
				ops: makePrereqOps({ targets: Object.assign(new Error("target list failed"), { code: 1 }) }),
			}),
			(error: unknown) =>
				error instanceof WslHelperContractError &&
				error.message.includes(`rustup target add ${WSL_HOST_WINDOWS_TARGET}`),
		);

		await assert.rejects(
			verifyWslHostBuildPrerequisites({
				env: {},
				ops: makePrereqOps({
					hasMingw: false,
					rustupWhich: Object.assign(new Error("missing rustup"), { code: "ENOENT" }),
					cargoVersionOk: false,
				}),
			}),
			(error: unknown) =>
				error instanceof WslHelperContractError &&
				error.message.includes("gcc-mingw-w64-x86-64") &&
				error.message.includes("cargo") &&
				error.message.includes(`rustup target add ${WSL_HOST_WINDOWS_TARGET}`),
		);
	});
});
