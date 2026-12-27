import { accessSync, existsSync, constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";

const HELPER_APP_NAME = "pi-computer-use.app";
const SYSTEM_HELPER_APP_PATH = path.join("/Applications", HELPER_APP_NAME);

/**
 * Resolve one stable helper location for both installation and runtime use.
 * Existing writable system installs stay in place; all other installs are
 * per-user so standard macOS accounts never require administrator access.
 */
export function resolveMacosHelperAppPath(options = {}) {
	const env = options.env ?? process.env;
	if (env.PI_COMPUTER_USE_TEST_HOME && env.PI_COMPUTER_USE_LIVE !== "1") {
		return path.join(env.PI_COMPUTER_USE_TEST_HOME, "fake-helper.app");
	}
	const explicitPath = env.PI_COMPUTER_USE_HELPER_APP_PATH?.trim();
	if (explicitPath) return path.resolve(explicitPath);

	const homeDir = options.homeDir ?? os.homedir();
	const systemHelperAppPath = options.systemHelperAppPath ?? SYSTEM_HELPER_APP_PATH;
	const fileExists = options.fileExists ?? existsSync;
	const directoryIsWritable =
		options.directoryIsWritable ??
		((directoryPath) => {
			try {
				accessSync(directoryPath, fsConstants.W_OK);
				return true;
			} catch {
				return false;
			}
		});

	if (fileExists(systemHelperAppPath) && directoryIsWritable(path.dirname(systemHelperAppPath))) {
		return systemHelperAppPath;
	}
	return path.join(homeDir, "Applications", HELPER_APP_NAME);
}

/**
 * The managed helper's socket, `defaultSocketPath` in `bridge.swift`.
 * @param {string} homeDir The user's home directory.
 * @returns {string} Socket path.
 */
export function macosHelperSocketPath(homeDir) {
	return path.join(homeDir, "Library", "Caches", "pi-computer-use", "bridge.sock");
}
