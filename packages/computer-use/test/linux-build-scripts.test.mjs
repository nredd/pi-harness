import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { onTestFinished, test } from "vitest";
import {
	finishCheckCleanup,
	SIGNAL_READINESS_POLL_MS as POLL_INTERVAL_MS,
	PARENT_READINESS_TIMEOUT_MS as READINESS_TIMEOUT_MS,
	stopCheckChild,
	within,
	writeSignalReadinessObserver,
} from "../tests/fixtures/check-async.mjs";

test("Linux build/setup scripts and process lifetime", async () => {
	const SETUP_COMPLETION_TIMEOUT_MS = 30_000;
	const PROCESS_SETTLE_TIMEOUT_MS = 5000;
	const WRAPPER_BACKSTOP_HEADROOM_MS = 5000;
	const FIXTURE_LIFETIME_MS = 60_000;
	const OUTER_SETUP_BACKSTOP_MS = 2000;
	const TERM_GRACE_ROUNDING_ALLOWANCE_MS = 1;

	const scriptsDir = fileURLToPath(new URL("../scripts", import.meta.url));
	const rootDir = path.resolve(scriptsDir, "..");
	const [buildSource, setupSource, packageSource, helperSource, waylandSource, nativeSource] = await Promise.all([
		fs.readFile(path.join(scriptsDir, "build-native.mjs"), "utf8"),
		fs.readFile(path.join(scriptsDir, "setup-helper.mjs"), "utf8"),
		fs.readFile(path.join(rootDir, "package.json"), "utf8"),
		fs.readFile(path.join(rootDir, "src", "platform", "linux", "helper.ts"), "utf8"),
		fs.readFile(path.join(rootDir, "native", "linux", "bridge-rs", "src", "wayland.rs"), "utf8"),
		fs.readFile(path.join(rootDir, "native", "linux", "bridge-rs", "src", "main.rs"), "utf8"),
	]);
	const pkg = JSON.parse(packageSource);
	assert.match(buildSource, /explicitPlatform === "linux"/);
	assert.match(buildSource, /prebuilt", "linux", arch, "linux-bridge"/);
	assert.match(buildSource, /x86_64-unknown-linux-gnu/);
	assert.match(buildSource, /aarch64-unknown-linux-gnu/);
	assert.match(setupSource, /PI_COMPUTER_USE_LINUX_HELPER_PATH/);
	assert.match(setupSource, /prebuilt", "linux", arch, "linux-bridge"/);
	assert.match(
		setupSource,
		/allowLinuxBuildFallback = args\.has\("--allow-build"\) \|\| env\.PI_COMPUTER_USE_ALLOW_BUILD === "1"/,
	);
	assert.match(helperSource, /\.pi", "agent", "helpers", "pi-computer-use", "linux-bridge"/);
	assert.match(waylandSource, /pub async fn probe/);
	assert.doesNotMatch(waylandSource, /start_remote_desktop|ActivePortalSession|NotifyPointer/);
	assert.doesNotMatch(nativeSource, /x11_window\.unwrap_or\(root\.pid/);
	assert.match(nativeSource, /"readText": \{"requested":read_text,"executed":false\}/);
	// Linux ships the locked crate source (exact files, never the directory) and no prebuilt.
	assert.match(setupSource, /"cargo",\s*\[\s*"build",\s*"--locked",\s*"--release"/);
	assert.match(setupSource, /"--target-dir",\s*linuxBuildTargetDir/);
	assert.ok(!pkg.files.includes("native/linux/bridge-rs"));
	assert.ok(!pkg.files.includes("prebuilt/linux"));
	const crateDir = path.join(rootDir, "native", "linux", "bridge-rs");
	const crateFiles = [];
	for (const entry of await fs.readdir(crateDir, {
		recursive: true,
		withFileTypes: true,
	})) {
		const relative = path.relative(crateDir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/");
		if (entry.isFile() && !/^(target|tests)\//.test(relative) && relative !== ".gitignore")
			crateFiles.push(`native/linux/bridge-rs/${relative}`);
	}
	assert.deepEqual(
		pkg.files.filter((file) => file.startsWith("native/linux/")).sort(),
		crateFiles.sort(),
		"package.json `files` must list exactly the crate sources (no target/ or tests/)",
	);
	assert.ok(!pkg.files.some((file) => file.startsWith("docs/")));

	// Rust and TypeScript must agree on the wire protocol and shared architecture contract.
	const [protocolRs, architectureContract, linuxDoc] = await Promise.all([
		fs.readFile(path.join(crateDir, "src", "protocol.rs"), "utf8"),
		fs.readFile(path.join(rootDir, "src", "platform", "helper-contract.mjs"), "utf8"),
		fs.readFile(path.join(rootDir, "README.md"), "utf8"),
	]);
	assert.equal(
		protocolRs.match(/PROTOCOL_VERSION: u32 = (\d+)/)?.[1],
		helperSource.match(/LINUX_HELPER_PROTOCOL_VERSION = (\d+)/)?.[1],
		"Rust and TS protocol versions drifted",
	);
	assert.equal(
		nativeSource.match(/"architectureVersion": (\d+)/)?.[1],
		architectureContract.match(/PLATFORM_ARCHITECTURE_VERSION = (\d+)/)?.[1],
		"architecture versions drifted",
	);
	const rustInvariants = [
		...(nativeSource.match(/"invariants": \[([^\]]*)\]/)?.[1] ?? "").matchAll(/"([a-z-]+)"/g),
	].map((match) => match[1]);
	const tsInvariants = [
		...(
			architectureContract.match(/REQUIRED_PLATFORM_INVARIANTS = (?:Object\.freeze\()?\[([^\]]*)\]/)?.[1] ?? ""
		).matchAll(/"([a-z-]+)"/g),
	].map((match) => match[1]);
	assert.ok(tsInvariants.length > 0);
	assert.deepEqual(rustInvariants, tsInvariants, "Rust and TS architecture invariants drifted");
	// Anchored to the `diagnostics` reply: its `features` list directly follows `invariants`, comments allowed between.
	const rustFeatures = [
		...(
			nativeSource.match(/"invariants": \[[^\]]*\],\s*(?:\/\/[^\n]*\n\s*)*"features": \[([^\]]*)\]/)?.[1] ?? ""
		).matchAll(/"([a-z0-9-]+)"/g),
	].map((match) => match[1]);
	assert.ok(rustFeatures.length > 0, "no `features` list found after `invariants` in the Rust `diagnostics` reply");
	const tsFeatures = [
		...(helperSource.match(/LINUX_REQUIRED_HELPER_FEATURES = \[([^\]]*)\]/)?.[1] ?? "").matchAll(/"([a-z0-9-]+)"/g),
	].map((match) => match[1]);
	assert.deepEqual(tsFeatures, ["snapshot-deadline", "release-journal", "pixel-wheel-v1"]);
	assert.deepEqual(
		rustFeatures,
		tsFeatures,
		"the Linux helper's reported features drifted from the client's required ones",
	);
	assert.match(linuxDoc, /PI_COMPUTER_USE_ALLOW_BUILD=1/, "the Linux guide must document the opt-in source build");
	assert.match(linuxDoc, /cargo/);
	assert.equal(pkg.scripts["build:linux"], "node scripts/build-native.mjs --platform linux");

	const root = makeTestTempDir("pi-computer-use-linux-scripts-", onTestFinished);
	const tempDir = path.join(root, "fixture");
	const helperDest = path.join(tempDir, "linux-bridge");
	let setupChild;
	try {
		const fixtureScriptsDir = path.join(tempDir, "scripts");
		const fixtureHelperPathDir = path.join(tempDir, "src", "platform", "macos");
		await Promise.all([
			fs.mkdir(fixtureScriptsDir, { recursive: true }),
			fs.mkdir(fixtureHelperPathDir, { recursive: true }),
		]);
		await Promise.all([
			...["setup-helper.mjs", "build-native.mjs"].map((name) =>
				fs.copyFile(path.join(scriptsDir, name), path.join(fixtureScriptsDir, name)),
			),
			...["helper-path.mjs", "helper-build.mjs"].map((name) =>
				fs.copyFile(path.join(rootDir, "src", "platform", "macos", name), path.join(fixtureHelperPathDir, name)),
			),
		]);
		let fixtureEntry = path.join(fixtureScriptsDir, "setup-helper.mjs");
		const linkedTempDir = path.join(root, "fixture-link");
		if (process.platform !== "win32") {
			await fs.symlink(tempDir, linkedTempDir);
			fixtureEntry = path.join(linkedTempDir, "scripts", "setup-helper.mjs");
		}
		const result = await within(
			new Promise(
				/** @returns {void} Spawns and captures initial setup. @throws {Error} Invalid spawn arguments reject this promise. */
				(resolve, reject) => {
					const child = spawn(process.execPath, [fixtureEntry, "--platform", "linux"], {
						env: {
							...process.env,
							PI_COMPUTER_USE_LINUX_HELPER_PATH: helperDest,
						},
						stdio: ["ignore", "pipe", "pipe"],
					});
					setupChild = child;
					let output = "";
					child.stdout.on(
						"data",
						/** @returns {void} Captures initial setup stdout. @throws {never} No errors for stream buffers. */
						(chunk) => {
							output += chunk;
						},
					);
					child.stderr.on(
						"data",
						/** @returns {void} Captures initial setup stderr. @throws {never} No errors for stream buffers. */
						(chunk) => {
							output += chunk;
						},
					);
					child.once("error", reject);
					child.once(
						"close",
						/** @returns {void} Resolves the setup outcome. @throws {never} No errors. */
						(code) => resolve({ code, output }),
					);
				},
			),
			"initial Linux setup CLI to close without a prebuilt",
			SETUP_COMPLETION_TIMEOUT_MS,
		);
		assert.equal(result.code, 1);
		assert.match(result.output, /No Linux prebuilt helper found for (x64|arm64)/);
		assert.equal(
			await fs.stat(helperDest).then(
				() => true,
				() => false,
			),
			false,
		);
	} finally {
		setupChild?.kill("SIGKILL");
	}

	// ---- runCancellable reaps its whole process group, even descendants that ignore SIGTERM (POSIX) ----
	if (process.platform !== "win32") {
		// Prove escalation with an injected group before spawning any real descendants. The negative
		// control can remove SIGKILL without orphaning a process or waiting on inherited stdout pipes.
		const { reapProcessGroup: fakeReap } = await import(pathToFileURL(path.join(scriptsDir, "setup-helper.mjs")).href);
		const signals = [];
		let fakeAlive = true;
		await fakeReap(424242, (_pid, signal) => {
			if (signal === 0) {
				if (!fakeAlive) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
				return;
			}
			signals.push(signal);
			if (signal === "SIGKILL") fakeAlive = false;
		});
		assert.deepEqual(signals, ["SIGTERM", "SIGKILL"], "compiler cleanup must escalate to group SIGKILL");
		assert.equal(fakeAlive, false);

		// A successful SIGKILL syscall is not proof that the group became empty. Keep every final
		// probe positive to prove cleanup rejects rather than marking the group reaped.
		const persistentSignals = [];
		await assert.rejects(
			fakeReap(424243, (_pid, signal) => {
				if (signal !== 0) persistentSignals.push(signal);
				return true;
			}),
			/remained non-empty after SIGKILL cleanup/,
		);
		assert.deepEqual(persistentSignals, ["SIGTERM", "SIGKILL"]);
		const groupDir = makeTestTempDir("pi-computer-use-cancel-", onTestFinished);
		const setupUrl = pathToFileURL(path.join(scriptsDir, "setup-helper.mjs")).href;

		const { GROUP_TERM_GRACE_MS, GROUP_KILL_WAIT_MS, reapProcessGroup, runCancellable } = await import(setupUrl);
		const reapBudgetMs = GROUP_TERM_GRACE_MS + GROUP_KILL_WAIT_MS;
		assert.ok(
			reapBudgetMs < OUTER_SETUP_BACKSTOP_MS,
			`reap budget ${reapBudgetMs}ms no longer fits the ${OUTER_SETUP_BACKSTOP_MS}ms outer backstop`,
		);
		const backstopMs = reapBudgetMs + WRAPPER_BACKSTOP_HEADROOM_MS;
		/**
		 * Probe fixture liveness without delivering a signal.
		 * @param {number} pid Owned PID, or negative PGID for a group probe.
		 * @returns {boolean} Whether the process/group exists or is permission-protected.
		 * @throws {never} Probe errors are classified into the Boolean result.
		 */
		const alive = (pid) => {
			try {
				process.kill(pid, 0);
				return true;
			} catch (error) {
				return error.code === "EPERM";
			}
		};
		/**
		 * Await observable fixture death within the named settle budget.
		 * @param {number} pid Owned fixture PID.
		 * @returns {Promise<boolean>} Whether the fixture is gone after bounded polling.
		 * @throws {never} Probe errors are classified by `alive`.
		 */
		const settled = async (pid) => {
			for (const deadline = Date.now() + PROCESS_SETTLE_TIMEOUT_MS; alive(pid) && Date.now() < deadline; )
				await new Promise(
					/** @returns {NodeJS.Timeout} Schedules a bounded fixture-exit probe. @throws {never} No errors. */
					(resolve) => setTimeout(resolve, POLL_INTERVAL_MS),
				);
			return !alive(pid);
		};
		/**
		 * Read a process-owned readiness marker with preload diagnostic headroom.
		 * @param {string} file Private PID marker written after signal registration.
		 * @returns {Promise<number>} Positive PID acknowledged by the fixture.
		 * @throws {Error} If no valid marker is readable before the parent deadline.
		 */
		const waitForReady = async (file) => {
			for (const deadline = Date.now() + READINESS_TIMEOUT_MS; Date.now() < deadline; ) {
				const pid = Number(await fs.readFile(file, "utf8").catch(() => ""));
				if (Number.isInteger(pid) && pid > 0) return pid;
				await new Promise(
					/** @returns {NodeJS.Timeout} Schedules a bounded readiness probe. @throws {never} No errors. */
					(resolve) => setTimeout(resolve, POLL_INTERVAL_MS),
				);
			}
			throw new Error(`Timed out waiting for fixture signal readiness: ${file}`);
		};
		const fixture = path.join(groupDir, "fixture.mjs");
		const wrapper = path.join(groupDir, "wrapper.mjs");
		// Every marker is written by the process it identifies AFTER its TERM disposition is installed.
		// The leader cannot exit first until the test acknowledges BOTH markers via the release file.
		await fs.writeFile(
			fixture,
			`import fs from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
const [role, base, behavior] = process.argv.slice(2);
process.on("SIGTERM", role === "desc" && behavior !== "responsive"
  ? /** @returns {void} Ignores TERM for escalation. @throws {never} No errors. */ () => {}
  : /** @returns {never} Exits the responsive fixture. @throws {never} Terminates the process. */ () => process.exit(0));
if (role === "leader" && behavior !== "reaped") spawn(process.execPath, [fileURLToPath(import.meta.url), "desc", base, behavior], { stdio: "ignore" });
fs.writeFileSync(base + "." + role, String(process.pid));
const deadline = Date.now() + ${FIXTURE_LIFETIME_MS};
setInterval(/** @returns {void} Polls release and enforces fixture lifetime. @throws {Error} On filesystem probe failure. */ () => {
  if (role === "leader" && (behavior === "exits-first" || behavior === "failed-quiescence" || behavior === "failed-quiescence-error") && fs.existsSync(base + ".release")) process.exit(behavior === "failed-quiescence-error" ? 7 : 0);
  if (Date.now() > deadline) process.exit(99);
}, ${POLL_INTERVAL_MS});
`,
		);
		await fs.writeFile(
			wrapper,
			`import fs from "node:fs";
import { runCancellable } from ${JSON.stringify(setupUrl)};
const [fixture, base, behavior] = process.argv.slice(2);
const trace = [];
let suppressFirstKill = behavior === "failed-quiescence" || behavior === "failed-quiescence-error";
/**
 * Trace an actual signal attempt, timestamping only after successful delivery.
 * @param {number} pid Owned process/group target.
 * @param {NodeJS.Signals|0} signal Signal or null-signal probe.
 * @returns {boolean} Actual syscall result.
 * @throws {Error} Preserves syscall failures after recording their codes.
 */
const kill = (pid, signal) => {
  if (pid < 0 && signal === "SIGKILL" && suppressFirstKill) {
    suppressFirstKill = false;
    trace.push({ pid, signal, suppressed: true, at: performance.now() });
    return true;
  }
  let result;
  try { result = process.kill(pid, signal); }
  catch (error) { trace.push({ pid, signal, error: error.code }); throw error; }
  const at = performance.now(); // Successful syscall first, with no trace I/O before delivery.
  trace.push({ pid, signal, at });
  return result;
};
const running = runCancellable(process.execPath, [fixture, "leader", base, behavior], { kill });
// Register AFTER runCancellable's exit hook so a late exit-hook signal is captured too.
process.on("exit", /** @returns {void} Flushes delivered signals after cleanup. @throws {Error} On trace-write failure. */ () => fs.writeFileSync(base + ".trace", JSON.stringify(trace)));
await running;
`,
		);
		/**
		 * Enforce delivered TERM/KILL ordering and the exported grace contract.
		 * @param {string} name Fixture scenario label.
		 * @param {Array<{pid: number, signal: string|number, at?: number, error?: string}>} trace Recorded syscall outcomes.
		 * @param {number} leader Owned process-group leader PID.
		 * @returns {void} Successful validation.
		 * @throws {Error} If signals, successful delivery or grace timing violate the contract.
		 */
		const assertEscalated = (name, trace, leader) => {
			const signals = trace.filter(
				/** @returns {boolean} Excludes group probes. @throws {never} No errors for trace records. */
				(event) => event.signal !== 0,
			);
			assert.deepEqual(
				signals.map(
					/** @returns {Array<number|string>} Projects delivered signals. @throws {never} No errors for trace records. */
					(event) => [event.pid, event.signal],
				),
				[
					[-leader, "SIGTERM"],
					[-leader, "SIGKILL"],
				],
				`${name}: expected TERM then KILL escalation`,
			);
			for (const event of signals) assert.equal(event.error, undefined, `${name}: signal syscall failed`);
			// Date.now() in the reaper has millisecond precision; allow only its rounding, not scheduler guesses.
			assert.ok(
				signals[1].at - signals[0].at >= GROUP_TERM_GRACE_MS - TERM_GRACE_ROUNDING_ALLOWANCE_MS,
				`${name}: SIGKILL preceded the TERM grace: ${JSON.stringify(signals)}`,
			);
		};
		const children = [];
		let fixtureFailure;
		try {
			await within(
				assert.rejects(runCancellable("pi-cu-definitely-missing-tool", []), (error) => {
					assert.match(
						error.message,
						/'pi-cu-definitely-missing-tool' was not found on PATH\. Install the Rust toolchain/,
					);
					assert.doesNotMatch(error.message, /prebuilt\/linux/);
					return true;
				}),
				"missing build tool to reject with its install hint",
				SETUP_COMPLETION_TIMEOUT_MS,
			);
			// EPERM from a probe is inconclusive: no group signal is safe without confirmed ownership.
			// This injected syscall case exercises that policy without a privileged credential transition.
			const calls = [];
			await assert.rejects(
				reapProcessGroup(424242, (pid, signal) => {
					calls.push([pid, signal]);
					throw Object.assign(new Error("EPERM"), { code: "EPERM" });
				}),
				(error) => error.code === "EPERM",
				"permission-denied group probes must surface cleanup uncertainty",
			);
			assert.deepEqual(calls, [[-424242, 0]], "permission-denied probes must not signal a potentially foreign group");
			const unexpectedCalls = [];
			await assert.rejects(
				reapProcessGroup(424243, (pid, signal) => {
					unexpectedCalls.push([pid, signal]);
					throw Object.assign(new Error("EIO"), { code: "EIO" });
				}),
				(error) => error.code === "EIO",
				"unexpected group probe errors must surface cleanup uncertainty",
			);
			assert.deepEqual(
				unexpectedCalls,
				[[-424243, 0]],
				"unexpected probes must not signal a potentially foreign group",
			);

			for (const [name, behavior] of [
				["term-leader-waits", "waits"],
				["leader-exits-first", "exits-first"],
				["failed-quiescence", "failed-quiescence"],
				["failed-quiescence-preserves-command-error", "failed-quiescence-error"],
				["reaped-guard", "reaped"],
				["negative-control", "responsive"],
			]) {
				const base = path.join(groupDir, name);
				const observer = `${base}.observer.mjs`;
				const wrapperReady = `${base}.wrapper`;
				await writeSignalReadinessObserver(observer, wrapperReady);
				const child = spawn(process.execPath, ["--import", observer, wrapper, fixture, base, behavior], {
					stdio: ["ignore", "pipe", "pipe"],
				});
				let output = "";
				child.stdout.on("data", (chunk) => {
					output += chunk;
				});
				child.stderr.on("data", (chunk) => {
					output += chunk;
				});
				const closed = new Promise(
					/** @returns {void} Subscribes before wrapper cancellation. @throws {never} Spawn errors reject this promise. */
					(resolve, reject) => {
						child.once("error", reject);
						child.once(
							"close",
							/** @returns {void} Resolves the cancellation outcome. @throws {never} No errors. */
							(code, signal) => resolve({ code, signal }),
						);
					},
				);
				children.push({ child, closed, name });
				let leader;
				let descendant;
				try {
					leader = await waitForReady(`${base}.leader`);
					descendant = behavior === "reaped" ? undefined : await waitForReady(`${base}.desc`);
					assert.equal(
						await waitForReady(wrapperReady),
						child.pid,
						`${name}: wrapper handlers must be live before cancellation`,
					);
				} catch (error) {
					throw new Error(`${name}: ${error.message}\n${output}`, {
						cause: error,
					});
				}
				assert.ok(alive(leader), `${name}: ready leader must be alive`);
				if (descendant) assert.ok(alive(descendant), `${name}: ready descendant must be alive`);
				/**
				 * Trigger the acknowledged fixture boundary and await its close event.
				 * @returns {Promise<object>} Wrapper exit status.
				 * @throws {Error} On release-file, signal-delivery or child-process failure.
				 */
				const completion = (async () => {
					if (behavior === "exits-first" || behavior === "failed-quiescence" || behavior === "failed-quiescence-error")
						await fs.writeFile(`${base}.release`, "go");
					else assert.ok(child.kill("SIGTERM"), `${name}: wrapper must receive TERM`);
					return await closed;
				})();
				const result = await within(
					completion,
					`${name}: wrapper to close inside its ${backstopMs}ms reap backstop`,
					backstopMs,
				);
				assert.equal(
					result.code,
					behavior === "exits-first"
						? 0
						: behavior === "failed-quiescence" || behavior === "failed-quiescence-error"
							? 1
							: 143,
					`${name}: ${JSON.stringify(result)} ${output}`,
				);
				const trace = JSON.parse(await fs.readFile(`${base}.trace`, "utf8"));
				if (behavior === "waits" || behavior === "exits-first") assertEscalated(name, trace, leader);
				else if (behavior === "failed-quiescence" || behavior === "failed-quiescence-error") {
					const signals = trace.filter((event) => event.signal !== 0);
					assert.deepEqual(
						signals.map((event) => [event.pid, event.signal]),
						[
							[-leader, "SIGTERM"],
							[-leader, "SIGKILL"],
							[-leader, "SIGKILL"],
						],
						"failed cleanup must retain the exit-hook KILL fallback",
					);
					assert.equal(signals[1].suppressed, true, "the regression must keep the final probe positive");
					assert.match(output, /remained non-empty after SIGKILL cleanup/);
					if (behavior === "failed-quiescence-error") assert.match(output, /Command failed \(7\):/);
				} else {
					assert.deepEqual(
						trace
							.filter(
								/** @returns {boolean} Excludes group probes. @throws {never} No errors for trace records. */
								(event) => event.signal !== 0,
							)
							.map(
								/** @returns {Array<number|string>} Projects the no-KILL signal oracle. @throws {never} No errors for trace records. */
								(event) => [event.pid, event.signal],
							),
						[[-leader, "SIGTERM"]],
						`${name}: empty/reaped group must never receive KILL`,
					);
					// A deliberately TERM-responsive descendant MUST fail the same escalation oracle.
					if (behavior === "responsive")
						assert.throws(
							/** @returns {void} Applies the escalation oracle. @throws {Error} The responsive negative control must fail escalation. */
							() => assertEscalated(name, trace, leader),
							/expected TERM then KILL escalation/,
						);
				}
				if (descendant) {
					assert.equal(await settled(descendant), true, `${name}: descendant ${descendant} survived the wrapper`);
				}
				assert.equal(await settled(leader), true, `${name}: leader ${leader} survived`);
				assert.equal(alive(-leader), false, `${name}: process group ${leader} still has members`);
			}
		} catch (error) {
			fixtureFailure = error;
			throw error;
		} finally {
			await finishCheckCleanup(
				"Linux build-script fixture cleanup",
				[
					...children.map(
						({ child, closed, name }) =>
							/** @returns {Promise<void>} Stops only a still-owned wrapper, which reaps its own live group. @throws {Error} On bounded cleanup failure. */
							() =>
								stopCheckChild(child, closed, `failed ${name} fixture`),
					),
				],
				fixtureFailure,
			);
		}
	}
	console.log("Linux build/setup script checks passed");
});
