// Host-side reads shared by the WSL2 -> Windows smoke session and its stock-Pi extension:
// helper requests, whether the smoke still holds the foreground, and stopping only the
// processes this run started.
import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";

/**
 * @typedef {{ pid: number; isFocused: boolean; processName: string }} HostRoot
 * @typedef {{ ok?: boolean; result?: { roots?: unknown }; error?: { code?: unknown; message?: unknown } }} BridgeReply
 */

/**
 * One helper process answering requests in turn, so a later `act` can name an earlier look.
 *
 * @param {string} bridgeExe Staged bridge executable.
 * @param {NodeJS.ProcessEnv} env Child environment.
 * @returns {{ request: (request: Record<string, unknown>) => Promise<BridgeReply>; close: () => void }} The client.
 */
export function openBridge(bridgeExe, env) {
	const child = spawn(bridgeExe, [], { cwd: path.dirname(bridgeExe), env, stdio: ["pipe", "pipe", "pipe"] });
	const reader = createInterface({ input: child.stdout });
	const lines = reader[Symbol.asyncIterator]();
	let err = "";
	let sent = 0;
	child.stderr?.on("data", (chunk) => {
		err += String(chunk);
	});
	// The pending request reports a failed start. Bun leaves stdout open after one.
	child.on("error", (error) => {
		err += error.message;
		reader.close();
	});
	child.stdin.on("error", (error) => {
		err += error.message;
	});
	return {
		request: async (request) => {
			sent += 1;
			child.stdin.write(`${JSON.stringify({ protocolVersion: 7, id: `probe-${sent}`, ...request })}\n`);
			const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
			try {
				const line = await lines.next();
				if (line.done) throw new Error(`windows-bridge gave no reply (timed out or exited): ${err}`);
				return JSON.parse(line.value);
			} finally {
				clearTimeout(timer);
			}
		},
		close: () => {
			child.stdin.end();
		},
	};
}

/**
 * @param {string} bridgeExe Staged bridge executable.
 * @param {Record<string, unknown>} request Wire request.
 * @param {NodeJS.ProcessEnv} env Child environment.
 * @returns {Promise<BridgeReply>} The parsed reply line.
 */
export async function runBridgeOnce(bridgeExe, request, env) {
	const bridge = openBridge(bridgeExe, env);
	try {
		return await bridge.request(request);
	} finally {
		bridge.close();
	}
}

/**
 * @param {BridgeReply} reply A `listRoots` reply.
 * @returns {HostRoot[]} Its roots, checked.
 * @throws {Error} Naming the helper's error code, or the first value that is not as expected.
 */
export function parseRoots(reply) {
	if (reply?.ok !== true)
		throw new Error(`listRoots failed with code '${reply?.error?.code}': '${reply?.error?.message}'`);
	const roots = reply.result?.roots;
	if (!Array.isArray(roots))
		throw new Error(`listRoots returned roots '${String(JSON.stringify(roots)).slice(0, 200)}', not an array`);
	return roots.map((root, index) => {
		for (const [key, valid] of /** @type {const} */ ([
			["pid", Number.isInteger(root?.pid)],
			["isFocused", typeof root?.isFocused === "boolean"],
			["processName", typeof root?.processName === "string"],
		]))
			if (!valid) throw new Error(`listRoots root ${index} has ${key} '${root?.[key]}'`);
		return root;
	});
}

/**
 * @param {string | undefined} text JSON list of the fixture pids this run started.
 * @returns {Set<number>} The pids.
 * @throws {Error} When it is not a JSON list of integers; a parse failure is its `cause`.
 */
export function parseOwnPids(text) {
	const invalid = `PI_CU_SMOKE_OWN_PIDS is '${text}', not a JSON list of integers`;
	let pids;
	try {
		pids = JSON.parse(text ?? "null");
	} catch (cause) {
		throw new Error(invalid, { cause });
	}
	if (!Array.isArray(pids) || !pids.every((pid) => Number.isInteger(pid))) throw new Error(invalid);
	return new Set(pids);
}

/**
 * Why an act must not run, sampled before it: another process holds the foreground, or that could
 * not be checked. Names the holder by pid and image, never a title.
 * @param {string} bridgeExe Staged bridge executable.
 * @param {string | undefined} ownPids `PI_CU_SMOKE_OWN_PIDS`.
 * @param {NodeJS.ProcessEnv} env Child environment.
 * @returns {Promise<string | undefined>} The reason, or `undefined` while no other listed process holds it.
 */
export async function foregroundRefusal(bridgeExe, ownPids, env) {
	try {
		const own = parseOwnPids(ownPids);
		const roots = parseRoots(await runBridgeOnce(bridgeExe, { cmd: "listRoots", args: {} }, env));
		const holder = roots.find((root) => root.isFocused);
		if (!holder || own.has(holder.pid)) return undefined;
		return (
			"CONTENTION: the smoke could not keep the foreground. It needs a quiet desktop: leave the Windows " +
			`session alone and rerun (pid ${holder.pid} (${holder.processName}) holds it)`
		);
	} catch (error) {
		return `foreground check failed: ${error instanceof Error ? error.message : error}`;
	}
}

/**
 * PowerShell that stops, and prints the pid of, every helper or fixture running from this run's
 * own staging directory, then prints `left <pid>` for any that survive. The directory is unique
 * to the run, so other sessions' helpers never match and a reused pid cannot.
 * @param {string} windowsStageDir Windows path of the staging directory.
 * @returns {string} The script.
 */
export function stopOwnScript(windowsStageDir) {
	const prefix = `${windowsStageDir.replace(/\\+$/, "")}\\`.replaceAll("'", "''");
	return [
		`$dir = '${prefix}'`,
		"function Own { Get-Process -Name windows-bridge, wsl_windows_synthetic_app, disposable_windows_fixture -ErrorAction SilentlyContinue | " +
			"Where-Object { $_.Path -and $_.Path.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase) } }",
		"Own | ForEach-Object { $_.Id; Stop-Process -InputObject $_ -Force -ErrorAction SilentlyContinue; " +
			"$null = $_.WaitForExit(5000) }",
		'Own | ForEach-Object { "left $($_.Id)" }',
	].join("; ");
}
