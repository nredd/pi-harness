import { fork } from "node:child_process";
import { accessSync, closeSync, constants, fstatSync, mkdirSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeOwnedTempDir } from "../../lib/src/temp-dir.ts";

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

/** The one upstream executable a runner was given: exactly one absolute path. */
export function executableFromArgs(args) {
	const [executable] = args;
	if (!executable || !isAbsolute(executable) || args.length !== 1) {
		throw new Error("Provide exactly one absolute upstream executable path");
	}
	return executable;
}

/**
 * Run `command` from `fixtureFile` on the upstream executable under the containment shared by every
 * opt-in runner: synthetic home and scratch directories, a replaced environment, `PATH` limited to
 * system directories, a version pin, every optional resource disabled and a process-group
 * supervisor. NOT a sandbox: run it only inside the verified disposable boundary in README.md.
 * `inspect(invocationDir, failure)` sees the invocation directory before scratch removal, with
 * the invocation error (if any); the error is rethrown after `inspect` returns. `deadlineMs`
 * overrides the supervisor's default deadline.
 */
export async function invokeUpstream(executable, { fixtureFile, command, inspect, deadlineMs }) {
	accessSync(executable, constants.X_OK);
	const owned = makeOwnedTempDir("pi-upstream-smoke-");
	try {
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
		const run = (args, cwd, deadline) => new Promise((resolve, reject) => {
			const supervisor = fork(fileURLToPath(new URL("./supervise.mjs", import.meta.url)), [], {
				detached: true, cwd, env, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
			});
			let result;
			supervisor.once("message", message => { result = message; });
			supervisor.once("error", reject);
			supervisor.once("close", (status, signal) => {
				if (status === 0 && typeof result?.stdout === "string") resolve(result.stdout.trim());
				else reject(new Error(`Upstream invocation failed: ${signal ?? result?.error ?? status}`));
			});
			supervisor.send({ executable, args, deadlineMs: deadline });
		});
		const work = join(scratch, "work");
		const version = await run(["--version"], work);
		if (version !== "1.9.0") throw new Error(`Expected upstream version '1.9.0', got '${version}'`);
		const invocation = join(work, "invocation");
		mkdirSync(invocation);
		let failure;
		try {
			await run(["--offline", "--no-session", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve", "--extension", fixtureFile, "--print", command], invocation, deadlineMs);
		} catch (error) {
			failure = error;
		}
		await inspect(invocation, failure);
		if (failure) throw failure;
		return version;
	} finally {
		owned.remove();
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const version = await invokeUpstream(executableFromArgs(process.argv.slice(2)), {
			fixtureFile: fixture,
			command: "/upstream-smoke",
			inspect: (invocation, failure) => {
				if (!failure && !validMarker(join(invocation, "invoked"))) {
					throw new Error("Fixture command produced an invalid marker");
				}
			},
		});
		console.log(`Upstream extension smoke passed (${version})`);
	} catch (error) {
		console.error(`Upstream smoke failed: ${error.message}`);
		process.exitCode = 1;
	}
}
