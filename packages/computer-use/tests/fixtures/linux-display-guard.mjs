import fs from "node:fs/promises";

/** An X11 ownership check failed; the fixture must not send further input. */
export class X11FixtureSafetyError extends Error {
	/**
	 * @param {string} message Failure message.
	 * @param {ErrorOptions} [options] Error options, e.g. `cause`.
	 */
	constructor(message, options) {
		super(message, options);
		this.name = "X11FixtureSafetyError";
	}
}

/**
 * Reject a display unless it is the selected private Xvfb display and differs from the inherited display.
 * Xvfb must also confirm the selected number over its displayfd before this guard permits any input.
 * @param {string} display Display published by the fixture's Xvfb process.
 * @param {string} ownedDisplay Display selected for the fixture.
 * @param {string | undefined} inheritedDisplay Display inherited from the caller.
 * @returns {void} Completion of the safety check.
 * @throws {Error} If the display is inherited or is not the selected private display.
 */
export function guardDisplay(display, ownedDisplay, inheritedDisplay) {
	if (typeof display !== "string") throw new X11FixtureSafetyError("Display is missing.");
	const inheritedNumber = /(?:^|:|\/X)(\d+)(?:\.\d+)?$/.exec(inheritedDisplay ?? "")?.[1];
	if (inheritedNumber !== undefined && Number(inheritedNumber) === Number(display.slice(1))) {
		throw new X11FixtureSafetyError("Refusing inherited display.");
	}
	if (display !== ownedDisplay || !/^:[1-9]\d*$/.test(display)) {
		throw new X11FixtureSafetyError("Display is not the owned Xvfb display.");
	}
}

/**
 * Inodes of listening local X11 sockets for a display, in both forms: the filesystem socket under
 * `/tmp/.X11-unix` and the abstract `@` socket Xvfb binds alone when that directory is not writable
 * (a read-only WSLg tmpfs).
 * @param {string} display Display such as `:90`.
 * @param {typeof fs} [io=fs] Filesystem operations, replaceable by tests.
 * @returns {Promise<string[]>} Socket inodes, empty when nothing listens.
 * @throws {Error} If `/proc/net/unix` cannot be read.
 */
export async function x11ListenerInodes(display, io = fs) {
	const socketPath = `/tmp/.X11-unix/X${display.slice(1)}`;
	return (await io.readFile("/proc/net/unix", "utf8"))
		.split("\n")
		.map((line) => line.trim().split(/\s+/))
		.filter((parts) => parts[3] === "00010000" && parts[4] === "0001" && parts[5] === "01")
		.filter((parts) => parts[7] === socketPath || parts[7] === `@${socketPath}`)
		.map((parts) => parts[6]);
}

/**
 * Whether a display number is taken: a socket file exists or any listener (abstract included) is bound.
 * @param {number} number Display number.
 * @param {typeof fs} [io=fs] Filesystem operations, replaceable by tests.
 * @returns {Promise<boolean>} True when the display is occupied.
 * @throws {Error} If `/proc/net/unix` cannot be read.
 */
export async function displayInUse(number, io = fs) {
	const onDisk = await io.access(`/tmp/.X11-unix/X${number}`).then(
		() => true,
		() => false,
	);
	return onDisk || (await x11ListenerInodes(`:${number}`, io)).length > 0;
}

/**
 * Verify that all matching local X11 listeners belong to the live fixture process.
 * @param {import('node:child_process').ChildProcess} child Owned Xvfb process.
 * @param {string} display Current helper display.
 * @param {string} selectedDisplay Display confirmed by Xvfb displayfd.
 * @param {string | undefined} inheritedDisplay Caller display.
 * @param {typeof fs} [io=fs] Filesystem operations, replaceable by tests.
 * @returns {Promise<void>} Completion of the ownership check.
 * @throws {X11FixtureSafetyError} If ownership cannot be established.
 */
export async function assertDisplayServer(child, display, selectedDisplay, inheritedDisplay, io = fs) {
	guardDisplay(display, selectedDisplay, inheritedDisplay);
	if (
		child.pid === undefined ||
		!Number.isInteger(child.pid) ||
		child.pid <= 0 ||
		child.exitCode !== null ||
		child.signalCode !== null
	) {
		throw new X11FixtureSafetyError("Owned Xvfb is not alive.");
	}
	try {
		const stat = await io.readFile(`/proc/${child.pid}/stat`, "utf8");
		const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
		if (stat.lastIndexOf(")") < 0 || !state || state === "Z" || state === "X") {
			throw new X11FixtureSafetyError("Owned Xvfb is not alive.");
		}
		const sockets = await x11ListenerInodes(display, io);
		if (sockets.length === 0) throw new X11FixtureSafetyError("Xvfb listener is missing.");
		const fds = await io.readdir(`/proc/${child.pid}/fd`);
		// Xvfb opens and closes client fds between the listing and the read; a vanished fd is simply absent. The
		// listener inode must still be found among the fds that remain, so the ownership check stays strict.
		const targets = await Promise.all(
			fds.map((fd) =>
				io.readlink(`/proc/${child.pid}/fd/${fd}`).catch((/** @type {NodeJS.ErrnoException} */ error) => {
					if (error?.code === "ENOENT") return "";
					throw error;
				}),
			),
		);
		if (sockets.some((inode) => !targets.includes(`socket:[${inode}]`))) {
			throw new X11FixtureSafetyError("X11 listener is not owned by Xvfb.");
		}
		if (child.exitCode !== null || child.signalCode !== null) throw new X11FixtureSafetyError("Owned Xvfb exited.");
	} catch (error) {
		if (error instanceof X11FixtureSafetyError) throw error;
		throw new X11FixtureSafetyError("Cannot verify owned Xvfb listener.", { cause: error });
	}
}

/**
 * Guard each input batch on both sides and latch all future input after any failed check.
 * @param {() => Promise<void>} check Ownership probe.
 * @returns {<T>(action: () => Promise<T>) => Promise<T>} Guarded batch runner.
 * @throws {never} Construction cannot fail.
 */
export function createInputGuard(check) {
	let unsafe = false;
	return /** @type {<T>(action: () => Promise<T>) => Promise<T>} */ (
		async (action) => {
			if (unsafe) throw new X11FixtureSafetyError("X11 input is disabled after an ownership failure.");
			try {
				await check();
			} catch (error) {
				unsafe = true;
				throw error;
			}
			/** @type {Awaited<ReturnType<typeof action>> | undefined} */
			let result;
			let actionError;
			let actionFailed = false;
			try {
				result = await action();
			} catch (error) {
				actionFailed = true;
				actionError = error;
			}
			try {
				await check();
			} catch (error) {
				unsafe = true;
				throw new X11FixtureSafetyError("X11 input batch outcome is uncertain.", { cause: error });
			}
			if (actionFailed) throw actionError;
			return result;
		}
	);
}
