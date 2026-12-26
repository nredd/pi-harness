import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

/** Why each restore outcome other than `restored` fails a run. */
export const CLIPBOARD_FAILURES = Object.freeze({
	superseded: "something was copied after the probe: it was left alone, so the earlier clipboard is not restored",
	"restored-after-lost-copy": "the earlier clipboard is restored, but a copy made just before the probe is lost",
	unchanged: "the probe never reached the clipboard",
});

/** @typedef {"restored" | keyof typeof CLIPBOARD_FAILURES} RestoreOutcome */

/**
 * @param {string | undefined} line The guard's last line.
 * @returns {RestoreOutcome}
 * @throws {Error} On anything else, a missing line included.
 */
export function parseRestoreOutcome(line) {
	if (line === "restored" || (line !== undefined && Object.hasOwn(CLIPBOARD_FAILURES, line))) {
		return /** @type {RestoreOutcome} */ (line);
	}
	throw new Error(`pasteboard guard reported an unknown restore outcome: '${line}'`);
}

/**
 * Compile `pasteboard-guard.swift` into `directory`.
 * @param {string} directory
 * @returns {string} The binary.
 */
export function buildPasteboardGuard(directory) {
	const binary = path.join(directory, "pasteboard-guard");
	const source = fileURLToPath(new URL("./pasteboard-guard.swift", import.meta.url));
	execFileSync("swiftc", ["-o", binary, source], { stdio: "inherit" });
	return binary;
}

/**
 * Snapshot every pasteboard item and flavor before a test writes `probe` to it. The general pasteboard
 * needs `PI_COMPUTER_USE_LIVE=1`.
 * @param {string} binary From `buildPasteboardGuard`.
 * @param {string} probe The only text the test will write.
 * @param {object} [opts]
 * @param {string} [opts.name] A private pasteboard name for headless tests.
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @returns {Promise<{wrote: () => void, restore: () => Promise<RestoreOutcome>}>} Call `wrote` once the probe write
 * is confirmed. `restore` resolves to `restored` or a key of `CLIPBOARD_FAILURES`.
 * @throws {Error} When the guard cannot start, a flavor cannot be saved (nothing is written then; write nothing
 * yourself), or `restore` cannot put the snapshot back.
 */
export async function holdPasteboard(binary, probe, { name = "general", env = process.env } = {}) {
	if (name === "general" && env.PI_COMPUTER_USE_LIVE !== "1") {
		throw new Error("refusing to touch the clipboard from a test without PI_COMPUTER_USE_LIVE=1");
	}
	const child = spawn(binary, [name, "hold", probe], { stdio: ["pipe", "pipe", "inherit"] });
	const exited = new Promise((resolve) => child.once("close", resolve));
	// Rejects with the spawn error. Bun never ends the stdout of a child that did not start.
	const started = once(child, "spawn");
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	await started;
	const first = await lines.next();
	if (first.value?.startsWith("unreadable ")) {
		const flavor = first.value.slice("unreadable ".length);
		throw new Error(`clipboard left untouched, cannot save '${flavor}': copy something else and rerun`);
	}
	if (first.value !== "ready") {
		throw new Error(`pasteboard guard did not start (exit ${await exited})`);
	}
	return {
		wrote() {
			child.stdin.write("written\n");
		},
		async restore() {
			child.stdin.end();
			const code = await exited;
			const { value } = await lines.next();
			if (code !== 0) throw new Error(`pasteboard guard failed to restore: '${value}' (exit ${code})`);
			return parseRestoreOutcome(value);
		},
	};
}
