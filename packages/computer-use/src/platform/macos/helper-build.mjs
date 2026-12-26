import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Shape of a build identity: package version, `+`, SHA-256 of the production Swift sources. */
export const MACOS_HELPER_BUILD_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\+[0-9a-f]{64}$/;

/**
 * The production Swift sources: every `*.swift` in `native/macos/src`, which `files` in `package.json` packs.
 * This one list is what gets compiled, hashed into the helper identity and measured.
 * @param {string} root Package root.
 * @returns {string[]} Root-relative paths in name order.
 * @throws {Error} When the directory is missing, unreadable or holds no Swift source.
 */
export function macosHelperSourcePaths(root) {
	const directory = path.join("native", "macos", "src");
	const missing = `Native helper source not found at ${path.join(root, directory)}`;
	let names;
	try {
		names = readdirSync(path.join(root, directory));
	} catch (error) {
		throw new Error(missing, { cause: error });
	}
	// Dot files are editor locks and AppleDouble leftovers, which npm does not pack either.
	const sources = names.filter((name) => name.endsWith(".swift") && !name.startsWith(".")).sort();
	if (sources.length === 0) throw new Error(missing);
	return sources.map((name) => path.join(directory, name));
}

/**
 * Identity of the compiled production Swift sources, independent of architecture and checkout path.
 * @param {string} root Package root containing the manifest and the production sources.
 * @returns {string} Package version and source hash.
 */
export function macosHelperBuild(root) {
	const { version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
	const hash = createHash("sha256");
	for (const source of macosHelperSourcePaths(root)) {
		const contents = Buffer.from(readFileSync(path.join(root, source), "utf8").replaceAll("\r\n", "\n"));
		hash.update(`${path.basename(source)}:${contents.length}:`).update(contents);
	}
	return `${version}+${hash.digest("hex")}`;
}

/**
 * Compile the identity into the running binary, not a replaceable file beside it.
 * @param {string} root Package root.
 * @param {string} directory Scratch directory for the generated Swift file.
 */
export function writeMacosBuildStamp(root, directory) {
	const stamp = path.join(directory, "HelperBuildStamp.swift");
	writeFileSync(stamp, `let helperBuildIdentity = ${JSON.stringify(macosHelperBuild(root))}\n`);
	return stamp;
}
