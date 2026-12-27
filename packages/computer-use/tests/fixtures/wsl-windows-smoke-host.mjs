// Host-side reads shared by the WSL2 -> Windows smoke session and its stock-Pi extension:
// one-shot helper requests, whether the smoke still holds the foreground, and stopping only the
// processes this run started.
import { spawn } from "node:child_process";
import path from "node:path";

/**
 * @typedef {{ pid: number; isFocused: boolean; processName: string }} HostRoot
 * @typedef {{ ok?: boolean; result?: { roots?: unknown }; error?: { code?: unknown; message?: unknown } }} BridgeReply
 */

/**
 * @param {string} bridgeExe Staged bridge executable.
 * @param {Record<string, unknown>} request Wire request.
 * @param {NodeJS.ProcessEnv} env Child environment.
 * @returns {Promise<BridgeReply>} The parsed reply line.
 */
export function runBridgeOnce(bridgeExe, request, env) {
	return new Promise((resolve, reject) => {
		const child = spawn(bridgeExe, [], { cwd: path.dirname(bridgeExe), env, stdio: ["pipe", "pipe", "pipe"] });
		let out = "";
		let err = "";
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`windows-bridge probe timed out: ${err}`));
		}, 10_000);
		child.stdout.on("data", (chunk) => {
			out += String(chunk);
			const nl = out.indexOf("\n");
			if (nl >= 0) {
				clearTimeout(timer);
				const line = out.slice(0, nl);
				child.stdin.end();
				try {
					resolve(JSON.parse(line));
				} catch (error) {
					reject(error);
				}
			}
		});
		child.stderr?.on("data", (chunk) => {
			err += String(chunk);
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			if (!out.includes("\n")) reject(new Error(`windows-bridge exited (${code}): ${err}`));
		});
		child.stdin.write(`${JSON.stringify({ protocolVersion: 7, id: "probe-1", ...request })}\n`);
	});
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
		"function Own { Get-Process -Name windows-bridge, wsl_windows_synthetic_app -ErrorAction SilentlyContinue | " +
			"Where-Object { $_.Path -and $_.Path.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase) } }",
		"Own | ForEach-Object { $_.Id; Stop-Process -InputObject $_ -Force -ErrorAction SilentlyContinue; " +
			"$null = $_.WaitForExit(5000) }",
		'Own | ForEach-Object { "left $($_.Id)" }',
	].join("; ");
}
