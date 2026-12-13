// One-off session proof, run inside the isolation wrapper as the unprivileged user. First it
// re-runs the sentinel probe from this exact namespace, user and wrapper, and exits before any
// stock execution unless every planted capability is denied. Then it starts the stock runtime
// with a synthetic provider and tool (`session-fixture.mjs`), and checks the version, the
// tool marker and the saved session. Usage: node session-proof.mjs <absolute pi> <fixture.json>
import { fork, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeOwnedTempDir } from "../../lib/src/temp-dir.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const toolName = "upstream_smoke_tool";

/** Identity of this process: user, namespaces and privilege state, for the run log. */
export function identity() {
	const read = path => { try { return readlinkSync(path); } catch { return "unavailable"; } };
	let status = "";
	try { status = readFileSync("/proc/self/status", "utf8"); } catch { /* non-Linux */ }
	const field = name => new RegExp(`^${name}:\\s*(.*)$`, "m").exec(status)?.[1] ?? "unavailable";
	return {
		uid: process.getuid?.(), ids: field("Uid"), noNewPrivs: field("NoNewPrivs"), capEff: field("CapEff"),
		ns: Object.fromEntries(["mnt", "net", "pid", "ipc"].map(name => [name, read(`/proc/self/ns/${name}`)])),
	};
}

/** Throw unless `invoked` holds exactly the tool marker for `nonce`. */
export function verifyMarker(path, nonce) {
	const expected = Buffer.from(`upstream-smoke-tool:${nonce}\n`);
	const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	try {
		const bytes = Buffer.alloc(expected.length + 1);
		if (!fstatSync(fd).isFile() || readSync(fd, bytes) !== expected.length || !bytes.subarray(0, expected.length).equals(expected)) {
			throw new Error("Tool marker is invalid");
		}
	} finally {
		closeSync(fd);
	}
}

/** Session files (`*.jsonl`) anywhere under `root`, without following symlinks. */
function sessionFiles(root) {
	return readdirSync(root, { withFileTypes: true, recursive: true })
		.filter(entry => entry.isFile() && entry.name.endsWith(".jsonl"))
		.map(entry => join(entry.parentPath, entry.name));
}

/** Throw unless a saved session records the tool's result for `nonce`; return the file count. */
export function verifySession(root, nonce) {
	const files = sessionFiles(root);
	const recorded = files.some(file => readFileSync(file, "utf8").split("\n").some(line => {
		if (!line.includes("toolResult")) return false;
		try {
			const text = JSON.stringify(JSON.parse(line));
			return text.includes(toolName) && text.includes(`tool-ran:${nonce}`);
		} catch {
			return false;
		}
	}));
	if (!recorded) throw new Error(`No saved session records the tool result (${files.length} session files)`);
	return files.length;
}

function main([executable, fixturePath, ...rest]) {
	if (!executable || !isAbsolute(executable) || !fixturePath || !isAbsolute(fixturePath) || rest.length) {
		throw new Error("Provide an absolute upstream executable path and an absolute sentinel fixture path");
	}
	console.log(`identity ${JSON.stringify(identity())}`);
	// Gate: the stock executable is not touched, not even for --version, until this passes.
	const probe = spawnSync(process.execPath, [join(here, "sentinel.mjs"), "probe", fixturePath, "denied"], { stdio: "inherit", timeout: 120000 });
	if (probe.status !== 0) throw new Error(`Sentinel probe in the run namespace did not pass (${probe.signal ?? probe.status}); stock not executed`);
	accessSync(executable, constants.X_OK);
	return run(executable);
}

async function run(executable) {
	const owned = makeOwnedTempDir("pi-session-proof-");
	try {
		const scratch = realpathSync(owned.dir);
		for (const name of ["home", "agent", "sessions", "tmp", "work", "cache", "config", "data"]) mkdirSync(join(scratch, name));
		const nonce = randomBytes(8).toString("hex");
		const env = {
			HOME: join(scratch, "home"), PI_CODING_AGENT_DIR: join(scratch, "agent"), PI_SESSION_DIR: join(scratch, "sessions"),
			TMPDIR: join(scratch, "tmp"), XDG_CACHE_HOME: join(scratch, "cache"), XDG_CONFIG_HOME: join(scratch, "config"),
			XDG_DATA_HOME: join(scratch, "data"), PI_OFFLINE: "1", PATH: "/usr/bin:/bin", UPSTREAM_SMOKE_NONCE: nonce,
		};
		const invoke = (executable, args, cwd) => new Promise((resolve, reject) => {
			const supervisor = fork(join(here, "supervise.mjs"), [], { detached: true, cwd, env, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
			let result;
			supervisor.once("message", message => { result = message; });
			supervisor.once("error", reject);
			supervisor.once("close", (status, signal) => {
				if (status === 0 && typeof result?.stdout === "string") resolve(result.stdout.trim());
				else reject(new Error(`Upstream invocation failed: ${signal ?? result?.error ?? status}`));
			});
			supervisor.send({ executable, args });
		});
		const work = join(scratch, "work");
		const version = await invoke(executable, ["--version"], work);
		if (version !== "1.9.0") throw new Error(`Expected upstream version '1.9.0', got '${version}'`);
		const invocation = join(work, "invocation");
		mkdirSync(invocation);
		const fixture = join(here, "session-fixture.mjs");
		const args = ["--offline", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve",
			"--extension", fixture, "--model", "synthetic/synthetic-1", "--print", "Call the upstream smoke tool."];
		// Capture stderr in scratch; the supervisor keeps only stdout.
		let answer;
		try {
			answer = await invoke("/bin/sh", ["-c", 'exec "$@" 2>stderr.log', "sh", executable, ...args], invocation);
		} catch (error) {
			let log = "";
			try { log = readFileSync(join(invocation, "stderr.log"), "utf8").slice(-4000); } catch { /* none */ }
			throw new Error(`${error.message}\n--- stock stderr (tail) ---\n${log}`);
		}
		verifyMarker(join(invocation, "tool-invoked"), nonce);
		const sessions = verifySession(scratch, nonce);
		console.log(`final answer: ${JSON.stringify(answer.slice(-200))}`);
		console.log(`Upstream session proof passed (${version}, nonce ${nonce}, ${sessions} session file${sessions === 1 ? "" : "s"})`);
	} finally {
		owned.remove();
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		await main(process.argv.slice(2));
	} catch (error) {
		console.error(`Upstream session proof failed: ${error.message}`);
		process.exitCode = 1;
	}
}
