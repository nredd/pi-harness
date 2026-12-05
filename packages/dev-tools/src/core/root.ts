/** Walk-up root discovery shared by the tool groups. */

import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * Walk up from `cwd` (symlinks resolved), returning the first non-undefined `probe(dir)`.
 * The walk stops after a `.git` boundary directory so a stray file in a parent of the repository
 * cannot capture it, and at the filesystem root. An unresolvable `cwd` finds nothing.
 */
export function walkUp<T>(cwd: string, probe: (dir: string) => T | undefined): T | undefined {
	let dir: string;
	try {
		dir = realpathSync(resolve(cwd));
	} catch {
		return undefined;
	}
	for (;;) {
		const found = probe(dir);
		if (found !== undefined || existsSync(join(dir, ".git"))) return found;
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}
