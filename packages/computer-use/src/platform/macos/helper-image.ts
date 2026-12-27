/**
 * Content identity of the installed helper executable, without timestamps.
 *
 * A running image keeps the code directory hash (CDHash) the kernel recorded when it was executed, even when its file
 * is overwritten in place and `dev:ino` stays the same. The helper reports that hash as `codeHash`; this reads the
 * file's.
 *
 * References:
 * - https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements
 * - https://keith.github.io/xcode-man-pages/codesign.1.html
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

/** Deadline of each `codesign` run; past it the process is killed and the identity is unknown. */
const CODESIGN_TIMEOUT_MS = 5_000;
const CODE_HASH_LINE = /^CDHash=([0-9a-f]{40})$/m;
const ARCHITECTURES = new Set(["arm64", "x86_64"]);

/** Last verified `(architecture, file content)` pair, so an unchanged file spawns no further `codesign`. */
let verified: { key: string; codeHash: string } | undefined;

async function contentKey(executablePath: string, arch: string): Promise<string> {
	const contents = await readFile(executablePath);
	return `${arch}:${createHash("sha256").update(contents).digest("hex")}`;
}

async function codesign(args: string[]): Promise<string> {
	const { stderr } = await promisify(execFile)("/usr/bin/codesign", args, {
		encoding: "utf8",
		timeout: CODESIGN_TIMEOUT_MS,
		killSignal: "SIGKILL",
	});
	return stderr;
}

/**
 * CDHash of the `arch` slice of the executable at `executablePath`, after `codesign` checked its code pages against
 * that hash: a file patched without re-signing keeps its old CDHash and is refused here.
 *
 * Parameters:
 * @param executablePath Installed helper executable.
 * @param arch Architecture the running helper reports.
 *
 * Returns:
 * 40 lowercase hex characters.
 *
 * Raises:
 * @throws {Error} When the identity cannot be established: unknown architecture, unreadable, unsigned or modified
 * file, a failed or stalled `codesign`, or a file that changed during the check.
 */
export async function installedCodeHash(executablePath: string, arch: unknown): Promise<string> {
	if (typeof arch !== "string" || !ARCHITECTURES.has(arch)) {
		throw new Error(`the helper reports no usable architecture: '${String(arch)}'`);
	}
	const key = await contentKey(executablePath, arch);
	if (verified?.key === key) return verified.codeHash;
	const slice = ["--architecture", arch, executablePath];
	// `--ignore-resources`: setup validates the bundle's resources; here only the executable's own pages matter.
	await codesign(["--verify", "--strict", "--ignore-resources", ...slice]);
	const codeHash = CODE_HASH_LINE.exec(await codesign(["--display", "--verbose=3", ...slice]))?.[1];
	if (!codeHash) throw new Error("codesign reported no CDHash");
	if ((await contentKey(executablePath, arch)) !== key) throw new Error("the file changed while it was checked");
	verified = { key, codeHash };
	return codeHash;
}
