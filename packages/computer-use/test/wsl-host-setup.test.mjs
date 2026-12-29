import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import realFs from "node:fs/promises";
import realOs from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, onTestFinished, test, vi } from "vitest";
import { defaultDeps, main, runCancellable } from "../scripts/setup-helper.mjs";
import {
	REQUIRED_PLATFORM_INVARIANTS,
	WINDOWS_EFFECT_TIME_BLOCKLIST_CAPABILITY,
	WINDOWS_HELPER_PROTOCOL_VERSION,
	WINDOWS_LIVE_TARGET_CAPABILITY,
	WINDOWS_REQUEST_DEADLINE_CAPABILITY,
	WINDOWS_SESSION_DIAGNOSTICS_CAPABILITY,
	WSL_HOST_MINGW_GCC,
	WSL_HOST_WINDOWS_TARGET,
} from "../src/platform/helper-contract.mjs";

const PE_BYTES = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(62, 0x90)]);
const PE_DIGEST = createHash("sha256").update(PE_BYTES).digest("hex");
const HOST_BASE = "/mnt/c/TestHost";

function makeValidDiagnostics(overrides = {}) {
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

function makeMappedFs(root, overrides = {}) {
	const realRoot = realpathSync(root);
	const toReal = (target) => {
		if (target === HOST_BASE) return realRoot;
		if (target.startsWith(`${HOST_BASE}/`)) return path.join(realRoot, target.slice(HOST_BASE.length + 1));
		return target;
	};
	const toVirtual = (target) => {
		if (target === realRoot) return HOST_BASE;
		if (target.startsWith(`${realRoot}/`)) return `${HOST_BASE}/${target.slice(realRoot.length + 1)}`;
		return target;
	};
	return {
		...realFs,
		access: (target, mode) => realFs.access(toReal(target), mode),
		lstat: (target) => realFs.lstat(toReal(target)),
		open: (target, flags, mode) => realFs.open(toReal(target), flags, mode),
		realpath: async (target) => toVirtual(await realFs.realpath(toReal(target))),
		mkdir: (target, options) => realFs.mkdir(toReal(target), options),
		copyFile: (src, dst) => realFs.copyFile(toReal(src), toReal(dst)),
		chmod: (target, mode) => realFs.chmod(toReal(target), mode),
		rename: (src, dst) => realFs.rename(toReal(src), toReal(dst)),
		rm: (target, options) => realFs.rm(toReal(target), options),
		readFile: (target, options) => realFs.readFile(toReal(target), options),
		writeFile: (target, data, options) => realFs.writeFile(toReal(target), data, options),
		...overrides,
		toReal,
	};
}

function makeWslHost(options = {}) {
	const tmp = realpathSync(makeTestTempDir("wsl-host-setup-", onTestFinished));
	const rootDir = path.join(tmp, "pkg");
	const hostRoot = path.join(tmp, "win-host");
	const homeDir = path.join(tmp, "home");
	const cacheDir = path.join(tmp, "cache");
	mkdirSync(path.join(rootDir, "native", "windows", "bridge-rs"), { recursive: true });
	writeFileSync(
		path.join(rootDir, "native", "windows", "bridge-rs", "Cargo.toml"),
		'[package]\nname = "windows-bridge"\n',
	);
	mkdirSync(hostRoot, { recursive: true });
	mkdirSync(homeDir, { recursive: true });
	mkdirSync(cacheDir, { recursive: true });

	const mappedRoot = options.symlinkedRoot ? path.join(tmp, "host-link") : hostRoot;
	if (options.symlinkedRoot) symlinkSync(hostRoot, mappedRoot, "dir");
	const mapped = makeMappedFs(mappedRoot, options.fsOverrides);
	const rec = {
		log: [],
		warn: [],
		error: [],
		exit: [],
		cargo: [],
		spawn: [],
	};

	const fsWithMingw = {
		...mapped,
		access: async (target, mode) => {
			if (target === WSL_HOST_MINGW_GCC) {
				if (options.noMingw) throw Object.assign(new Error("missing"), { code: "ENOENT" });
				return;
			}
			return await mapped.access(target, mode);
		},
	};

	const builtPath = path.join(
		cacheDir,
		"pi-computer-use",
		"windows-bridge-target",
		WSL_HOST_WINDOWS_TARGET,
		"release",
		"windows-bridge.exe",
	);

	const spawn = (command, args, spawnOpts) => {
		rec.spawn.push([command, args, spawnOpts]);
		const child = new EventEmitter();
		child.stdin = new PassThrough();
		child.stdout = options.probeMode === "string_chunk" ? new EventEmitter() : new PassThrough();
		child.stderr = new PassThrough();
		child.kill = () => true;

		if (options.probeMode === "spawn_error") {
			setImmediate(() => child.emit("error", new Error("ENOEXEC")));
			return child;
		}
		if (options.probeMode === "timeout") {
			return child;
		}

		child.stdin.on("data", (chunk) => {
			const req = JSON.parse(chunk.toString("utf8").trim());
			const mode = options.probeMode ?? "ok";
			if (mode === "oversized") {
				child.stdout.write(Buffer.alloc(1024 * 1024 + 10, 0x78));
				return;
			}
			if (mode === "trailing") {
				child.stdout.write(
					`${JSON.stringify({ protocolVersion: WINDOWS_HELPER_PROTOCOL_VERSION, id: req.id, ok: true, result: makeValidDiagnostics() })}\nextra`,
				);
				return;
			}
			if (mode === "bad_utf8") {
				child.stdout.write(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("\n")]));
				return;
			}
			if (mode === "bad_json") {
				child.stdout.write("{bad\n");
				return;
			}
			if (mode === "bad_envelope") {
				child.stdout.write(
					`${JSON.stringify({ protocolVersion: WINDOWS_HELPER_PROTOCOL_VERSION, id: "other", ok: true, result: {} })}\n`,
				);
				return;
			}
			if (mode === "error_field_envelope") {
				child.stdout.write(
					`${JSON.stringify({ protocolVersion: WINDOWS_HELPER_PROTOCOL_VERSION, id: req.id, ok: true, result: makeValidDiagnostics(), error: { code: "bad" } })}\n`,
				);
				return;
			}
			if (mode === "scalar_envelope") {
				child.stdout.write("null\n");
				return;
			}
			if (mode === "array_envelope") {
				child.stdout.write("[]\n");
				return;
			}
			if (mode === "wrong_proto_envelope") {
				child.stdout.write(`${JSON.stringify({ protocolVersion: 6, id: req.id, ok: true, result: {} })}\n`);
				return;
			}
			if (mode === "not_ok_envelope") {
				child.stdout.write(
					`${JSON.stringify({ protocolVersion: WINDOWS_HELPER_PROTOCOL_VERSION, id: req.id, ok: false, result: {} })}\n`,
				);
				return;
			}
			if (mode === "array_result_envelope") {
				child.stdout.write(
					`${JSON.stringify({ protocolVersion: WINDOWS_HELPER_PROTOCOL_VERSION, id: req.id, ok: true, result: [] })}\n`,
				);
				return;
			}
			if (mode === "exit_nonzero") {
				child.stderr.write("session 0 denied\n");
				child.stderr.write("x".repeat(4200));
				child.stderr.write("y");
				child.emit("close", 1);
				return;
			}
			if (mode === "exit_silent") {
				child.stdin.emit("error", new Error("EPIPE"));
				child.emit("close", null);
				child.emit("close", 0);
				child.emit("error", new Error("late error after close"));
				return;
			}
			const result =
				mode === "missing_blocklist"
					? makeValidDiagnostics({
							capabilities: [
								WINDOWS_LIVE_TARGET_CAPABILITY,
								WINDOWS_REQUEST_DEADLINE_CAPABILITY,
								WINDOWS_SESSION_DIAGNOSTICS_CAPABILITY,
							],
						})
					: makeValidDiagnostics();
			const wire = `${JSON.stringify({ protocolVersion: WINDOWS_HELPER_PROTOCOL_VERSION, id: req.id, ok: true, result })}\n`;
			if (mode === "string_chunk") {
				child.stdout.emit("data", wire);
			} else if (mode === "split") {
				child.stdout.write(wire.slice(0, 10));
				setImmediate(() => child.stdout.write(wire.slice(10)));
			} else {
				child.stdout.write(wire);
			}
		});
		return child;
	};

	const deps = {
		...defaultDeps(),
		platform: "linux",
		hostArch: "x64",
		env: Object.hasOwn(options, "env") ? options.env : { WSL_DISTRO_NAME: "Ubuntu", XDG_CACHE_HOME: cacheDir },
		pid: 9001,
		rootDir,
		fs: fsWithMingw,
		os: { homedir: () => homeDir, tmpdir: () => tmp, constants: realOs.constants },
		execFile: async (cmd, args) => {
			if (cmd === "rustup" && args[0] === "which") {
				if (options.rustupCargo !== undefined) {
					return { stdout: options.rustupCargo, stderr: "" };
				}
				throw Object.assign(new Error(`missing ${cmd} ${args.join(" ")}`), { code: "ENOENT" });
			}
			if (cmd === "rustup" && args[0] === "target") {
				if (options.noTarget) {
					return { stdout: "x86_64-unknown-linux-gnu\n", stderr: "" };
				}
				return { stdout: `${WSL_HOST_WINDOWS_TARGET}\n`, stderr: "" };
			}
			if (path.basename(cmd) === "cargo") {
				if (options.noCargo) {
					throw Object.assign(new Error(`missing ${cmd} ${args.join(" ")}`), { code: "ENOENT" });
				}
				return { stdout: "cargo 1.97.1\n", stderr: "" };
			}
			throw Object.assign(new Error(`missing ${cmd} ${args.join(" ")}`), { code: "ENOENT" });
		},
		spawn,
		runCancellable: async (command, args, opts) => {
			rec.cargo.push([command, args, opts]);
			if (options.cargoFails) throw new Error("cargo build failed");
			mkdirSync(path.dirname(builtPath), { recursive: true });
			writeFileSync(builtPath, options.builtBytes ?? PE_BYTES);
		},
		now: () => 1_700_000_000_000,
		wslProbeTimeoutMs: options.wslProbeTimeoutMs,
		console: {
			log: (msg) => rec.log.push(msg),
			warn: (msg) => rec.warn.push(msg),
			error: (msg) => rec.error.push(msg),
		},
		exit: (code) => {
			rec.exit.push(code);
		},
	};
	return { tmp, rootDir, hostRoot, homeDir, cacheDir, builtPath, mapped, rec, deps };
}

describe("setup-helper.mjs --platform wsl-windows & stdoutToStderr", () => {
	test("provisions through a fixture root beneath a symlink", async () => {
		const host = makeWslHost({ symlinkedRoot: true });
		await main(["--platform", "wsl-windows", "--dest", HOST_BASE, "--skip-probe"], host.deps);
		assert.deepEqual(host.rec.exit, []);
		assert.equal(host.rec.log[0], `${HOST_BASE}/helpers/${PE_DIGEST.slice(0, 16)}/windows-bridge.exe`);
	});

	test("runCancellable forwards stdout to stderr when stdoutToStderr is true", async () => {
		const chunks = [];
		await runCancellable(process.execPath, ["-e", 'process.stdout.write("cargo progress")'], {
			stdoutToStderr: true,
			stderrWrite: (chunk) => {
				chunks.push(String(chunk));
				return true;
			},
		});
		assert.equal(chunks.join(""), "cargo progress");
		const written = [];
		const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
			written.push(String(chunk));
			return true;
		});
		try {
			await runCancellable(process.execPath, ["-e", 'process.stdout.write("ok")'], {
				stdoutToStderr: true,
			});
		} finally {
			spy.mockRestore();
		}
		assert.equal(written.join(""), "ok");
		const envChunks = [];
		await runCancellable(process.execPath, ["-e", 'process.stdout.write(process.env.TEST_MARKER ?? "")'], {
			stdoutToStderr: true,
			stderrWrite: (chunk) => {
				envChunks.push(String(chunk));
				return true;
			},
			env: { ...process.env, TEST_MARKER: "passed-env" },
		});
		assert.equal(envChunks.join(""), "passed-env");
	});

	test("provisions idempotently, resolves rustup toolchain when present, writes atomic descriptor, and verifies via --verify", async () => {
		const rustupPathHost = makeWslHost({
			env: { WSL_DISTRO_NAME: "Ubuntu", XDG_CACHE_HOME: "/nonexistent-cache", PATH: "/usr/bin" },
			rustupCargo: "/opt/rustup/toolchains/stable/bin/cargo\n",
		});
		rustupPathHost.deps.env.XDG_CACHE_HOME = rustupPathHost.cacheDir;
		await main(["--platform", "wsl-windows", "--dest", HOST_BASE, "--skip-probe"], rustupPathHost.deps);
		assert.equal(rustupPathHost.rec.cargo[0][0], "/opt/rustup/toolchains/stable/bin/cargo");
		assert.equal(rustupPathHost.rec.cargo[0][2].env.PATH, `/opt/rustup/toolchains/stable/bin${path.delimiter}/usr/bin`);

		const rustupNoPathHost = makeWslHost({
			env: { WSL_DISTRO_NAME: "Ubuntu" },
			rustupCargo: "/opt/rustup/toolchains/stable/bin/cargo\n",
		});
		rustupNoPathHost.deps.env.XDG_CACHE_HOME = rustupNoPathHost.cacheDir;
		await main(["--platform", "wsl-windows", "--dest", HOST_BASE, "--skip-probe"], rustupNoPathHost.deps);
		assert.equal(rustupNoPathHost.rec.cargo[0][0], "/opt/rustup/toolchains/stable/bin/cargo");
		assert.equal(rustupNoPathHost.rec.cargo[0][2].env.PATH, "/opt/rustup/toolchains/stable/bin");

		const emptyRustupHost = makeWslHost({ rustupCargo: "   \n" });
		await main(["--platform", "wsl-windows", "--dest", HOST_BASE, "--skip-probe"], emptyRustupHost.deps);
		assert.equal(emptyRustupHost.rec.cargo[0][0], "cargo");
		assert.equal(emptyRustupHost.rec.cargo[0][2].env, undefined);

		const defaultTimeoutHost = makeWslHost({ probeMode: "string_chunk" });
		await main(["--platform", "wsl-windows", "--dest", HOST_BASE], defaultTimeoutHost.deps);
		assert.deepEqual(defaultTimeoutHost.rec.exit, []);
		const host = makeWslHost({ probeMode: "split" });
		const outFile = path.join(host.tmp, "wsl-host.json");
		await main(["--platform", "wsl-windows", "--dest", HOST_BASE, "--output", outFile, "--json"], host.deps);
		assert.deepEqual(host.rec.exit, []);
		const payload = JSON.parse(host.rec.log[0]);
		assert.equal(payload.sha256, PE_DIGEST);
		assert.equal(payload.helper, `${HOST_BASE}/helpers/${PE_DIGEST.slice(0, 16)}/windows-bridge.exe`);
		assert.equal(payload.lock, `${HOST_BASE}/shared-input-lease`);
		assert.equal((await realFs.stat(outFile)).mode & 0o777, 0o600);
		assert.deepEqual(JSON.parse(readFileSync(outFile, "utf8")), payload);

		// Second run accepts a relative --output path without triggering a false symlink traversal error.
		host.rec.log.length = 0;
		const relOut = path.relative(process.cwd(), path.join(host.tmp, "rel-wsl-host.json"));
		await main(["--platform", "wsl-windows", "--dest", HOST_BASE, "--output", relOut], host.deps);
		assert.equal(host.rec.log[0], payload.helper);
		assert.deepEqual(JSON.parse(readFileSync(path.resolve(relOut), "utf8")), payload);

		// --verify --descriptor --json and text output
		host.rec.log.length = 0;
		await main(["--platform", "wsl-windows", "--verify", "--descriptor", outFile, "--json"], host.deps);
		assert.equal(JSON.parse(host.rec.log[0]).ok, true);
		assert.equal(JSON.parse(host.rec.log[0]).status, "pass");

		host.rec.log.length = 0;
		await main(["--platform", "wsl-windows", "--verify", "--descriptor", outFile], host.deps);
		assert.equal(host.rec.log[0], "PASS  verified");

		host.rec.log.length = 0;
		await main(["--platform", "wsl-windows", "--verify", "--agent-dir", host.tmp, "--json"], host.deps);
		assert.equal(JSON.parse(host.rec.log[0]).status, "skip");

		// --verify failure exits 1 while keeping JSON valid on stdout
		await realFs.rm(outFile);
		host.rec.log.length = 0;
		await main(["--platform", "wsl-windows", "--verify", "--descriptor", outFile, "--json"], host.deps);
		assert.equal(JSON.parse(host.rec.log[0]).ok, false);
		assert.deepEqual(host.rec.exit, [1]);
	});

	test("refuses postinstall, runtime, bad flags, CI, non-WSL, missing prereqs, and bad staging", async () => {
		const postHost = makeWslHost();
		await main(["--platform", "wsl-windows", "--postinstall"], postHost.deps);
		assert.deepEqual(postHost.rec.exit, [0]);
		assert.match(postHost.rec.warn[0], /does not run during postinstall/);

		const runtimeHost = makeWslHost();
		await main(["--platform", "wsl-windows", "--runtime"], runtimeHost.deps);
		assert.deepEqual(runtimeHost.rec.exit, [1]);
		assert.match(runtimeHost.rec.error[0], /does not run with --runtime/);

		for (const badVerifyArgs of [
			["--platform", "wsl-windows", "--verify"],
			["--platform", "wsl-windows", "--verify", "--agent-dir", "--json"],
			["--platform", "wsl-windows", "--verify", "--descriptor"],
		]) {
			const badVerifyHost = makeWslHost();
			await main(badVerifyArgs, badVerifyHost.deps);
			assert.deepEqual(badVerifyHost.rec.exit, [1]);
			assert.ok(badVerifyHost.rec.error.length > 0);
		}

		const ciHost = makeWslHost({ env: { CI: "1", WSL_DISTRO_NAME: "Ubuntu" } });
		await main(["--platform", "wsl-windows", "--dest", HOST_BASE], ciHost.deps);
		assert.match(ciHost.rec.error[0], /never CI/);

		const badArgsHost = makeWslHost();
		for (const argv of [
			["--platform", "wsl-windows", "--dest", "/tmp/bad"],
			["--platform", "wsl-windows", "--dest", HOST_BASE, "--lock"],
			["--platform", "wsl-windows", "--dest", HOST_BASE, "--lock", "--output"],
			["--platform", "wsl-windows", "--dest", HOST_BASE, "--lock", "/tmp/bad"],
			["--platform", "wsl-windows", "--dest", HOST_BASE, "--lock", HOST_BASE],
			["--platform", "wsl-windows", "--dest", HOST_BASE, "--lock", `${HOST_BASE}/helpers`],
			["--platform", "wsl-windows", "--dest", HOST_BASE, "--lock", `${HOST_BASE}/helpers/sub`],
			["--platform", "wsl-windows", "--dest", `${HOST_BASE}/sub`, "--lock", HOST_BASE],
			["--platform", "wsl-windows", "--dest", HOST_BASE, "--output"],
			["--platform", "wsl-windows", "--dest", HOST_BASE, "--output", "--skip-probe"],
		]) {
			badArgsHost.rec.error.length = 0;
			await main(argv, badArgsHost.deps);
			assert.ok(badArgsHost.rec.error.length > 0);
		}

		const noMingwHost = makeWslHost({ noMingw: true });
		await main(["--platform", "wsl-windows", "--dest", HOST_BASE], noMingwHost.deps);
		assert.match(noMingwHost.rec.error[0], /mingw cross-compiler/);
		assert.match(noMingwHost.rec.error[0], /gcc-mingw-w64-x86-64/);
		assert.equal(noMingwHost.rec.cargo.length, 0);

		const noCargoHost = makeWslHost({ noCargo: true });
		await main(["--platform", "wsl-windows", "--dest", HOST_BASE], noCargoHost.deps);
		assert.match(noCargoHost.rec.error[0], /cargo/);
		assert.match(noCargoHost.rec.error[0], /https:\/\/rustup\.rs/);
		assert.equal(noCargoHost.rec.cargo.length, 0);

		const noTargetHost = makeWslHost({
			rustupCargo: "/opt/rustup/toolchains/stable/bin/cargo\n",
			noTarget: true,
		});
		await main(["--platform", "wsl-windows", "--dest", HOST_BASE], noTargetHost.deps);
		assert.match(noTargetHost.rec.error[0], /rustup target add x86_64-pc-windows-gnu/);
		assert.equal(noTargetHost.rec.cargo.length, 0);

		const noManifestHost = makeWslHost();
		await realFs.rm(path.join(noManifestHost.rootDir, "native", "windows", "bridge-rs", "Cargo.toml"));
		await main(["--platform", "wsl-windows", "--dest", HOST_BASE], noManifestHost.deps);
		assert.match(noManifestHost.rec.error[0], /Cargo\.toml/);

		const cargoFailHost = makeWslHost({ cargoFails: true });
		await main(["--platform", "wsl-windows", "--dest", HOST_BASE], cargoFailHost.deps);
		assert.match(cargoFailHost.rec.error[0], /cargo build failed/);
	});

	test("refuses bad probe responses, probe timeouts, and cleans temp files on rename errors", async () => {
		for (const probeMode of [
			"missing_blocklist",
			"oversized",
			"trailing",
			"bad_utf8",
			"bad_json",
			"bad_envelope",
			"error_field_envelope",
			"scalar_envelope",
			"array_envelope",
			"wrong_proto_envelope",
			"not_ok_envelope",
			"array_result_envelope",
			"exit_nonzero",
			"exit_silent",
			"spawn_error",
		]) {
			const host = makeWslHost({ probeMode });
			await main(["--platform", "wsl-windows", "--dest", HOST_BASE], host.deps);
			assert.deepEqual(host.rec.exit, [1], `probeMode=${probeMode} should fail`);
			assert.ok(host.rec.error.length > 0);
		}

		const timeoutHost = makeWslHost({ probeMode: "timeout", wslProbeTimeoutMs: 25 });
		await main(["--platform", "wsl-windows", "--dest", HOST_BASE], timeoutHost.deps);
		assert.match(timeoutHost.rec.error[0], /timed out/);

		const realpathHost = makeWslHost();
		const origRealpath = realpathHost.mapped.realpath;
		realpathHost.deps.fs = {
			...realpathHost.deps.fs,
			realpath: async (p) => (p === HOST_BASE && realpathHost.rec.cargo.length > 0 ? "/other" : origRealpath(p)),
		};
		await main(["--platform", "wsl-windows", "--dest", HOST_BASE], realpathHost.deps);
		assert.match(realpathHost.rec.error[0], /must not traverse symlinks/);

		const missingLockParentHost = makeWslHost();
		await main(
			["--platform", "wsl-windows", "--dest", HOST_BASE, "--lock", `${HOST_BASE}/missing-parent/lease`],
			missingLockParentHost.deps,
		);
		assert.match(missingLockParentHost.rec.error[0], /parent directory does not exist/);

		const helperDirRealpathHost = makeWslHost();
		const origHelperRealpath = helperDirRealpathHost.mapped.realpath;
		helperDirRealpathHost.deps.fs = {
			...helperDirRealpathHost.deps.fs,
			realpath: async (p) => (p.includes("/helpers/") ? "/other" : origHelperRealpath(p)),
		};
		await main(["--platform", "wsl-windows", "--dest", HOST_BASE], helperDirRealpathHost.deps);
		assert.match(helperDirRealpathHost.rec.error[0], /must not traverse symlinks/);

		const stagedSymlinkHost = makeWslHost();
		const helperDir = path.join(stagedSymlinkHost.hostRoot, "helpers", PE_DIGEST.slice(0, 16));
		mkdirSync(helperDir, { recursive: true });
		symlinkSync("/bin/true", path.join(helperDir, "windows-bridge.exe"));
		await main(["--platform", "wsl-windows", "--dest", HOST_BASE], stagedSymlinkHost.deps);
		assert.match(stagedSymlinkHost.rec.error[0], /without symlinks/);

		const lstatErrHost = makeWslHost({
			fsOverrides: {
				lstat: async (p) => {
					if (p.endsWith("windows-bridge.exe")) throw Object.assign(new Error("io"), { code: "EIO" });
					return realFs.lstat(lstatErrHost.mapped.toReal(p));
				},
			},
		});
		await main(["--platform", "wsl-windows", "--dest", HOST_BASE], lstatErrHost.deps);
		assert.match(lstatErrHost.rec.error[0], /io/);

		const renameHelperErrHost = makeWslHost({
			fsOverrides: {
				rename: async () => {
					throw Object.assign(new Error("busy"), { code: "EPERM" });
				},
				rm: async () => {
					throw new Error("rm-fail");
				},
			},
		});
		await main(["--platform", "wsl-windows", "--dest", HOST_BASE], renameHelperErrHost.deps);
		assert.match(renameHelperErrHost.rec.error[0], /busy/);

		const renameOutErrHost = makeWslHost({
			fsOverrides: {
				rename: async (src, dst) => {
					if (dst.endsWith("out.json")) throw Object.assign(new Error("out busy"), { code: "EPERM" });
					return realFs.rename(renameOutErrHost.mapped.toReal(src), renameOutErrHost.mapped.toReal(dst));
				},
				rm: async () => {
					throw new Error("rm-out-fail");
				},
			},
		});
		const outFile = path.join(renameOutErrHost.tmp, "out.json");
		await main(
			["--platform", "wsl-windows", "--dest", HOST_BASE, "--output", outFile, "--skip-probe"],
			renameOutErrHost.deps,
		);
		assert.match(renameOutErrHost.rec.error[0], /out busy/);
	});
});
