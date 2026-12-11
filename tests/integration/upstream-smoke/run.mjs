import { spawnSync } from "node:child_process";
import { accessSync, closeSync, constants, fstatSync, mkdirSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeOwnedTempDir } from "../../lib/src/temp-dir.ts";

const executable = process.argv[2];
const fixture = fileURLToPath(new URL("./fixture.mjs", import.meta.url));
function validMarker(path) {
	const expected = Buffer.from("upstream-smoke\n");
	const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	try {
		if (!fstatSync(fd).isFile()) return false;
		const bytes = Buffer.alloc(expected.length + 1);
		return readSync(fd, bytes) === expected.length && bytes.subarray(0, expected.length).equals(expected);
	} finally {
		closeSync(fd);
	}
}

let owned;
try {
	if (!executable || !isAbsolute(executable) || process.argv.length !== 3) {
		throw new Error("Provide exactly one absolute upstream executable path");
	}
	accessSync(executable, constants.X_OK);
	owned = makeOwnedTempDir("pi-upstream-smoke-");
	const scratch = realpathSync(owned.dir);
	for (const name of ["home", "agent", "sessions", "tmp", "work", "cache", "config", "data"]) {
		mkdirSync(join(scratch, name));
	}
	const env = {
		HOME: join(scratch, "home"),
		PI_CODING_AGENT_DIR: join(scratch, "agent"),
		PI_SESSION_DIR: join(scratch, "sessions"),
		TMPDIR: join(scratch, "tmp"),
		XDG_CACHE_HOME: join(scratch, "cache"),
		XDG_CONFIG_HOME: join(scratch, "config"),
		XDG_DATA_HOME: join(scratch, "data"),
		PI_OFFLINE: "1",
		PATH: "/usr/bin:/bin",
	};
	const run = (args) => {
		const result = spawnSync(executable, args, {
			cwd: join(scratch, "work", args[0] === "--version" ? "" : "invocation"), env, encoding: "utf8", timeout: 30000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"],
		});
		if (result.error || result.status !== 0) {
			throw new Error(`Upstream invocation failed: ${result.error?.message ?? `exit ${result.status}`}`);
		}
		return result.stdout.trim();
	};
	const version = run(["--version"]);
	if (version !== "1.9.0") throw new Error(`Expected upstream version '1.9.0', got '${version}'`);
	mkdirSync(join(scratch, "work", "invocation"));
	run(["--offline", "--no-session", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve", "--extension", fixture, "--print", "/upstream-smoke"]);
	if (!validMarker(join(scratch, "work", "invocation", "invoked"))) {
		throw new Error("Fixture command produced an invalid marker");
	}
	console.log("Upstream extension smoke passed (1.9.0)");
} catch (error) {
	console.error(`Upstream smoke failed: ${error.message}`);
	process.exitCode = 1;
} finally {
	owned?.remove();
}
