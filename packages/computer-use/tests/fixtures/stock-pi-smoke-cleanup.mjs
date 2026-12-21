// Session cleanup and failure diagnostics for the stock-Pi smoke. Scope of the "no survivors" claim: the
// children the session spawned and any process executing the helper binary. It does NOT cover the
// AT-SPI `dbus-daemon` and `at-spi2-registryd` that the bus launcher starts, nor processes they spawn; the
// enclosing `dbus-run-session` reaps those.
import fs from "node:fs/promises";

/** What the cleanup case may honestly claim. */
export const CLEANUP_SCOPE =
	"no surviving spawned children and helper-binary processes; AT-SPI dbus-daemon and registryd are out of scope";

/**
 * @param {number} ms Delay.
 * @returns {Promise<void>} Settles after `ms`.
 */
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/**
 * @param {number | undefined} pid Process id.
 * @returns {Promise<boolean>} Whether `/proc/<pid>` exists.
 */
const alive = (pid) =>
	fs.access(`/proc/${pid}`).then(
		() => true,
		() => false,
	);

/**
 * Wait for a child to exit within a bound.
 * @param {import('node:child_process').ChildProcess} child Spawned child.
 * @param {number} ms Bound in milliseconds.
 * @returns {Promise<boolean>} True when it exited in time.
 * @throws {never} Timers cannot fail.
 */
async function exitedWithin(child, ms) {
	if (child.exitCode !== null || child.signalCode !== null) return true;
	/** @type {NodeJS.Timeout | undefined} */
	let timer;
	const limit = new Promise((resolve) => {
		timer = setTimeout(resolve, ms, false);
	});
	const exit = new Promise((resolve) => child.once("exit", () => resolve(true)));
	return await Promise.race([exit, limit]).finally(() => clearTimeout(timer));
}

/**
 * List processes (other than this one) executing the helper binary (`argv[0]` equals the path).
 * @param {string | undefined} helper Helper binary path.
 * @returns {Promise<number[]>} Matching pids.
 * @throws {never} Unreadable entries are skipped.
 */
async function helperPids(helper) {
	if (!helper) return [];
	/** @type {number[]} */
	const pids = [];
	for (const entry of await fs.readdir("/proc")) {
		if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
		// Match argv[0] exactly: only a process executing the helper binary, never one that merely names its path.
		const cmdline = await fs.readFile(`/proc/${entry}/cmdline`, "utf8").catch(() => "");
		if (cmdline.split("\0", 1)[0] === helper) pids.push(Number(entry));
	}
	return pids;
}

/**
 * Stop everything the session owns: SIGTERM, a grace period, SIGKILL for any survivor, then verify.
 * @param {import('node:child_process').ChildProcess[]} owned Spawned children, in start order.
 * @param {string | undefined} helper Helper binary path to sweep for.
 * @param {number} [graceMs=5000] Grace between SIGTERM and SIGKILL, and after SIGKILL before verifying.
 * @returns {Promise<{ survivors: number[], killed: number[] }>} Pids still alive after SIGKILL, and pids that needed it.
 * @throws {never} Signalling a vanished process is ignored.
 */
export async function reapOwned(owned, helper, graceMs = 5000) {
	const running = () => owned.filter((child) => child.exitCode === null && child.signalCode === null);
	for (const child of [...running()].reverse()) child.kill("SIGTERM");
	const settled = await Promise.all(
		running().map(async (child) => /** @type {const} */ ([child, await exitedWithin(child, graceMs)])),
	);
	/** @type {number[]} */
	const killed = [];
	for (const [child, ok] of settled) {
		if (ok) continue;
		if (child.pid !== undefined) killed.push(child.pid);
		child.kill("SIGKILL");
	}
	await Promise.all(running().map((child) => exitedWithin(child, graceMs)));
	for (const pid of await helperPids(helper)) {
		killed.push(pid);
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	}
	if (killed.length) await delay(Math.min(graceMs, 500));
	/** @type {number[]} */
	const survivors = [];
	for (const child of owned)
		if (child.exitCode === null && child.pid !== undefined && (await alive(child.pid))) survivors.push(child.pid);
	survivors.push(...(await helperPids(helper)));
	return { survivors, killed };
}

/**
 * Describe the session state for a failed run: owned children, X11 listeners, and the tail of the tool log.
 * @param {object} state Session state.
 * @param {import('node:child_process').ChildProcess[]} state.owned Spawned children.
 * @param {string | undefined} state.display Owned display, if one was published.
 * @param {string | undefined} state.logPath Tool log (JSONL), if it exists.
 * @param {string} [state.piOutput] Captured stock Pi stdout.
 * @param {number} [tail=20] Log records to keep.
 * @returns {Promise<string>} A multi-line report, safe to print.
 * @throws {never} Unreadable sources are reported as such.
 */
export async function diagnosticDump({ owned, display, logPath, piOutput = "" }, tail = 20) {
	const lines = ["--- smoke diagnostics ---"];
	lines.push(
		`display: ${display ?? "none published"}; inherited DISPLAY: ${process.env.DISPLAY ?? "none"}; WAYLAND_DISPLAY: ${process.env.WAYLAND_DISPLAY ? "set" : "unset"}`,
	);
	for (const child of owned) {
		lines.push(
			`child pid=${child.pid} cmd=${child.spawnfile} exit=${child.exitCode} signal=${child.signalCode} alive=${await alive(child.pid)}`,
		);
	}
	const unix = await fs.readFile("/proc/net/unix", "utf8").catch(() => "");
	const x11 = unix.split("\n").filter((line) => line.includes(".X11-unix/X"));
	lines.push(`X11 listeners:${x11.length ? `\n${x11.join("\n")}` : " none"}`);
	const log = logPath ? await fs.readFile(logPath, "utf8").catch((error) => `unreadable: ${error.message}`) : "";
	const records = log.trim().split("\n").filter(Boolean).slice(-tail);
	lines.push(`tool log (last ${records.length}):`, ...records.map((record) => record.slice(0, 600)));
	lines.push(`stock Pi stdout tail:\n${piOutput.slice(-2000)}`, "--- end diagnostics ---");
	return lines.join("\n");
}
