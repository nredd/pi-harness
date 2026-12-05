/**
 * Stand-in for `node_modules/vitest/vitest.mjs`. Reads `./fake-mode.json` from its cwd:
 * `{log, report?, stdout?, stderr?, exit?, hang?, readonlyTree?}`. Records argv, cwd, the isolation env and whether
 * HOME/TMPDIR exist to `log`, writes `report` (object, or raw string) to `--outputFile`, then exits.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const mode = JSON.parse(readFileSync("fake-mode.json", "utf8"));
const argv = process.argv.slice(2);
const {
	HOME,
	TMPDIR,
	CARGO_HOME,
	RUSTUP_HOME,
	JITI_FS_CACHE,
	CI,
	UPDATE_SNAPSHOT,
	VITEST_DEBUG_DUMP,
	VITE_NODE_DEBUG_DUMP,
} = process.env;
writeFileSync(
	mode.log,
	JSON.stringify({
		argv,
		cwd: process.cwd(),
		viaBun: process.env.FAKE_BUN === "1",
		env: {
			HOME,
			TMPDIR,
			CARGO_HOME,
			RUSTUP_HOME,
			JITI_FS_CACHE,
			CI,
			UPDATE_SNAPSHOT,
			VITEST_DEBUG_DUMP,
			VITE_NODE_DEBUG_DUMP,
		},
		existed: { home: existsSync(HOME ?? ""), tmp: existsSync(TMPDIR ?? "") },
	}),
);
if (mode.readonlyTree) {
	mkdirSync(`${TMPDIR}/ro`);
	writeFileSync(`${TMPDIR}/ro/f`, "");
	chmodSync(`${TMPDIR}/ro`, 0o500);
}
if (mode.report !== undefined) {
	const out = argv.find((a) => a.startsWith("--outputFile=")).slice("--outputFile=".length);
	writeFileSync(out, typeof mode.report === "string" ? mode.report : JSON.stringify(mode.report));
}
if (mode.stdout) process.stdout.write(mode.stdout);
if (mode.stderr) process.stderr.write(mode.stderr);
if (mode.hang) setInterval(() => {}, 1000);
else process.exit(mode.exit ?? 0);
