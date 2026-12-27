// Host-side reads shared by the WSL2 -> Windows smoke session and its stock-Pi extension:
// one-shot helper requests, whether the smoke still holds the foreground, and stopping only the
// processes this run started.
import { spawn } from "node:child_process";
import path from "node:path";

/** Marks a failure caused by another window, not by computer-use. */
export const CONTENTION = "CONTENTION";

/** The explanation every contention failure carries. */
export const QUIET_DESKTOP =
	"the smoke could not keep the foreground; another window covered its fixture or took focus. " +
	"It needs a quiet desktop: leave the Windows session alone and rerun";

/** Errors the helper reports when another window covers the fixture or keeps the foreground. */
const FOREGROUND_ERRORS = /occluded_target|foreground transition could not be verified|while a blocked app holds/i;

/**
 * @typedef {{ pid?: number; isFocused?: boolean; processName?: string }} HostRoot
 * @typedef {{ ok?: boolean; result?: Record<string, unknown> }} BridgeReply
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
 * Why the foreground is not the smoke's: names only the holder's pid and image, never a title.
 * @param {HostRoot[]} roots Every listed Windows root.
 * @param {ReadonlySet<number>} ownPids Fixture processes this run started.
 * @returns {string | undefined} The holder, or `undefined` while a fixture of this run holds it.
 */
export function foreignForeground(roots, ownPids) {
	const holder = roots.find((root) => root.isFocused);
	if (holder?.pid !== undefined && ownPids.has(holder.pid)) return undefined;
	return holder ? `pid ${holder.pid} (${holder.processName}) holds it` : "no listed window holds it";
}

/**
 * Ask a one-shot helper who holds the foreground.
 * @param {string} bridgeExe Staged bridge executable.
 * @param {ReadonlySet<number>} ownPids Fixture processes this run started.
 * @param {NodeJS.ProcessEnv} env Child environment.
 * @returns {Promise<string | undefined>} The contention message, or `undefined` while the smoke holds it.
 * @throws {Error} When the roots cannot be listed.
 */
export async function foregroundContention(bridgeExe, ownPids, env) {
	const reply = await runBridgeOnce(bridgeExe, { cmd: "listRoots", args: {} }, env);
	const roots = reply.result?.roots;
	if (!reply.ok || !Array.isArray(roots)) throw new Error("could not list Windows roots to check the foreground");
	const holder = foreignForeground(roots, ownPids);
	return holder === undefined ? undefined : `${CONTENTION}: ${QUIET_DESKTOP} (${holder})`;
}

/**
 * Explain a smoke failure that another window can cause.
 * @param {string} failureText The failure and the tool results of its phase.
 * @returns {string | undefined} The contention message to print before the failure.
 */
export function explainFailure(failureText) {
	return failureText.includes(CONTENTION) || FOREGROUND_ERRORS.test(failureText)
		? `${CONTENTION}: ${QUIET_DESKTOP}`
		: undefined;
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
