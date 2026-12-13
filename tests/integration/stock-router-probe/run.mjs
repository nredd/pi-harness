// Run the stock router probe (#1720) against an explicitly provisioned upstream `pi` and print the
// verdicts. Same containment rules as `../upstream-smoke/run.mjs`: this is NOT a sandbox, so run it
// only inside the verified disposable boundary described in README.md, with a synthetic home.
// Usage: node run.mjs /absolute/path/to/pi
import { fork } from "node:child_process";
import { accessSync, constants, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeOwnedTempDir } from "../../lib/src/temp-dir.ts";
import { counts, render } from "./report.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const supervisor = join(here, "..", "upstream-smoke", "supervise.mjs");
const fixture = join(here, "fixture.mjs");

/** Parse the probe's report, or return undefined when it is absent or truncated. */
export function readReport(path) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
}

/** Print verdicts, counts and the raw record, the only evidence that leaves a disposable host. */
export function print(report, log = console.log) {
	log(render(report));
	log(`counts ${JSON.stringify(counts(report))}`);
	log(`raw ${JSON.stringify(report)}`);
}

async function main(executable) {
	accessSync(executable, constants.X_OK);
	const owned = makeOwnedTempDir("pi-router-probe-");
	try {
		const scratch = realpathSync(owned.dir);
		for (const name of ["home", "agent", "sessions", "tmp", "work", "cache", "config", "data"])
			mkdirSync(join(scratch, name));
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
		const run = (args, cwd) =>
			new Promise((resolve, reject) => {
				const child = fork(supervisor, [], {
					detached: true,
					cwd,
					env,
					execArgv: [],
					stdio: ["ignore", "ignore", "ignore", "ipc"],
				});
				let result;
				child.once("message", (message) => {
					result = message;
				});
				child.once("error", reject);
				child.once("close", (status, signal) => {
					if (status === 0 && typeof result?.stdout === "string") resolve(result.stdout.trim());
					else reject(new Error(`Upstream invocation failed: ${signal ?? result?.error ?? status}`));
				});
				child.send({ executable, args });
			});
		const work = join(scratch, "work");
		const version = await run(["--version"], work);
		if (version !== "1.9.0") throw new Error(`Expected upstream version '1.9.0', got '${version}'`);
		const invocation = join(work, "invocation");
		mkdirSync(invocation);
		let failure;
		try {
			await run(
				[
					"--offline",
					"--no-session",
					"--no-extensions",
					"--no-mcp",
					"--no-skills",
					"--no-prompt-templates",
					"--no-themes",
					"--no-context-files",
					"--no-approve",
					"--extension",
					fixture,
					"--print",
					"/router-probe",
				],
				invocation,
			);
		} catch (error) {
			failure = error;
		}
		const report = readReport(join(invocation, "router-probe.json"));
		if (report) print(report);
		if (failure || !report) throw failure ?? new Error("The probe wrote no report");
		console.log(`Router probe finished (${version})`);
	} finally {
		owned.remove();
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const [executable, ...rest] = process.argv.slice(2);
		if (!executable || !isAbsolute(executable) || rest.length)
			throw new Error("Provide exactly one absolute upstream executable path");
		await main(executable);
	} catch (error) {
		console.error(`Router probe failed: ${error.message}`);
		process.exitCode = 1;
	}
}
