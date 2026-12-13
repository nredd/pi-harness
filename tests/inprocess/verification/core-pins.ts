/** Resolve the lockfile's pinned core artifacts to authenticated tarballs, offline. */
import { readdirSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type CoreLock,
	type CoreRelease,
	npmCacheDirs,
	readAuthenticatedTarball,
	type StockPin,
	selectReleaseDigest,
	selectStockPin,
} from "./core-artifacts.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * Authenticate the lockfile's fork artifact against its release record, or stock against the reviewed upstream pin.
 *
 * Raises:
 *   Error: `selectStockPin` or `selectReleaseDigest` rejects the pin, or cached bytes fail an expected digest.
 */
export function pinnedCoreTarball(name: string): { tarball: Buffer; resolved: string; integrity: string } {
	const lock: CoreLock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8"));
	const resolved = lock.packages[`node_modules/@earendil-works/${name}`]?.resolved;
	if (resolved?.startsWith("https://registry.npmjs.org/")) {
		const pin = JSON.parse(readFileSync(join(ROOT, "release", "upstream", "pi-1.9.0.json"), "utf8")) as StockPin;
		const selected = selectStockPin(lock, pin, name);
		return {
			...selected,
			tarball: readAuthenticatedTarball(selected.integrity, undefined, npmCacheDirs(process.env, userInfo().homedir)),
		};
	}
	const releases = readdirSync(join(ROOT, "release", "manifests"))
		.filter((file) => file.endsWith(".json"))
		.map((file) => JSON.parse(readFileSync(join(ROOT, "release", "manifests", file), "utf8")) as CoreRelease);
	const { resolved: artifact, integrity, sha256 } = selectReleaseDigest(lock, releases, name);
	return {
		tarball: readAuthenticatedTarball(integrity, sha256, npmCacheDirs(process.env, userInfo().homedir)),
		resolved: artifact,
		integrity,
	};
}
