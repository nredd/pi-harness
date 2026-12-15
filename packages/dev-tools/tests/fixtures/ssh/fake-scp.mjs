#!/usr/bin/env node
import { copyFileSync, existsSync } from "node:fs";

// Remove the synthetic host names. Both paths stay in the local test directory.
const [src, dst] = process.argv.slice(process.argv.indexOf("--") + 1).map((p) => p.replace(/^[^:]*:/, ""));
if (!existsSync(src)) {
	console.error(`scp: ${src}: No such file or directory`);
	process.exitCode = 1;
} else {
	copyFileSync(src, dst);
}
