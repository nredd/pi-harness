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

/** The probe's line inside a failure or a JSON tool log. */
const SEEN = new RegExp(`${CONTENTION}: [^"\\\\\\n]*`);

/** Helper errors another window can cause, though a computer-use regression can cause them too. */
const FOREGROUND_ERRORS =
	/occluded_target|foreground transition could not be verified|refused to raise the target after a focus attempt/i;

/**
 * @typedef {{ x: number; y: number; width: number; height: number }} HostBounds
 * @typedef {{ pid?: number; isFocused?: boolean; processName?: string; zOrder?: number; bounds?: HostBounds;
 *   isOnscreen?: boolean; notDrawn?: string | null }} HostRoot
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
 * A window of another process drawn above, and overlapping, the fixture that holds the foreground.
 * Only for explaining a failure: a transparent overlay would match on every act.
 * @param {HostRoot[]} roots Every listed Windows root.
 * @param {ReadonlySet<number>} ownPids Fixture processes this run started.
 * @returns {string | undefined} The covering window's pid and image, or `undefined`.
 */
export function foreignCover(roots, ownPids) {
	const held = roots.find((root) => root.isFocused);
	const under = held?.bounds;
	if (!under) return undefined;
	const cover = roots.find((root) => {
		const over = root.bounds;
		return (
			over !== undefined &&
			!ownPids.has(root.pid ?? -1) &&
			root.isOnscreen === true &&
			!root.notDrawn &&
			(root.zOrder ?? Infinity) < (held.zOrder ?? 0) &&
			over.x < under.x + under.width &&
			under.x < over.x + over.width &&
			over.y < under.y + under.height &&
			under.y < over.y + over.height
		);
	});
	return cover && `pid ${cover.pid} (${cover.processName}) covers it`;
}

/**
 * Ask a one-shot helper who holds the foreground.
 * @param {string} bridgeExe Staged bridge executable.
 * @param {ReadonlySet<number>} ownPids Fixture processes this run started.
 * @param {NodeJS.ProcessEnv} env Child environment.
 * @param {boolean} [failed] A call already failed: also report a window covering the fixture.
 * @returns {Promise<string | undefined>} The contention message, or `undefined` while the smoke holds it.
 * @throws {Error} When the roots cannot be listed.
 */
export async function foregroundContention(bridgeExe, ownPids, env, failed = false) {
	const reply = await runBridgeOnce(bridgeExe, { cmd: "listRoots", args: {} }, env);
	const roots = reply.result?.roots;
	if (!reply.ok || !Array.isArray(roots)) throw new Error("could not list Windows roots to check the foreground");
	const holder = foreignForeground(roots, ownPids) ?? (failed ? foreignCover(roots, ownPids) : undefined);
	return holder === undefined ? undefined : `${CONTENTION}: ${QUIET_DESKTOP} (${holder})`;
}

/**
 * Explain a smoke failure that another window can cause. Only a window the probe saw is
 * reported as fact.
 * @param {string} failureText The failure and the tool results of its phase.
 * @returns {string | undefined} The line to print before the failure.
 */
export function explainFailure(failureText) {
	// The probe's own line, which names the window it saw.
	const seen = SEEN.exec(failureText)?.[0];
	if (seen) return seen;
	if (FOREGROUND_ERRORS.test(failureText))
		return (
			"POSSIBLE CONTENTION: another window can cause this error, but none was seen. " +
			"Rerun on a quiet desktop; if it repeats, treat the error below as a real failure"
		);
	return undefined;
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
