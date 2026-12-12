import assert from "node:assert/strict";
import { execFileSync, fork, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { makeOwnedTempDir } from "../../lib/src/temp-dir.ts";
import fixture from "./fixture.mjs";

const runner = fileURLToPath(new URL("./run.mjs", import.meta.url));

test("fixture registers and invokes its command", async () => {
	const owned = makeOwnedTempDir("pi-fixture-test-");
	const root = owned.dir;
	const cwd = process.cwd();
	try {
		process.chdir(root);
		let command;
		fixture({ registerCommand: (name, definition) => { assert.equal(name, "upstream-smoke"); command = definition; } });
		assert.ok(command);
		await command.handler();
		await assert.rejects(command.handler());
	} finally {
		process.chdir(cwd);
		owned.remove();
	}
});

// Independent runner deadline. The synthetic descendant also has its own finite lifetime.
function supervisedRun(args, root, deadline) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, args, {
			detached: true, env: { TMPDIR: root, HOME: root, SECRET_SENTINEL: "must-not-leak" },
			stdio: ["ignore", "ignore", "pipe"],
		});
		let stderr = "";
		child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
		let expired = false;
		const timer = setTimeout(() => {
			expired = true;
			child.kill("SIGKILL");
		}, deadline);
		child.once("error", reject);
		child.once("close", status => {
			clearTimeout(timer);
			if (expired) reject(new Error("Smoke runner exceeded independent deadline"));
			else resolve({ status, stderr });
		});
	});
}

const supervisorPath = fileURLToPath(new URL("./supervise.mjs", import.meta.url));
const descendantScript = `
const fs = require('node:fs');
const lease = process.argv[1];
process.on('SIGTERM', () => {});
setTimeout(() => process.exit(0), 8000);
setInterval(() => { if (!fs.existsSync(lease)) process.exit(0); }, 25);
fs.writeFileSync(process.argv[2], String(process.pid));
`;
const executableScript = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const [script, lease, ready, trigger] = process.argv.slice(1);
fs.writeFileSync(ready + '-leader', String(process.ppid));
spawn(process.execPath, ['-e', script, lease, ready], { stdio: 'ignore' });
const wait = setInterval(() => {
	if (!fs.existsSync(ready)) return;
	clearInterval(wait);
	if (trigger === 'success' || trigger === 'failure') {
		process.exit(trigger === 'success' ? 0 : 7);
	} else if (trigger === 'disconnect' || trigger === 'external kill' || trigger === 'leader kill') {
		setInterval(() => { if (fs.existsSync(ready + '-exit')) process.exit(0); }, 10);
	} else {
		process[trigger].write(Buffer.alloc(1024 * 1024 + 1));
	}
}, 10);
setTimeout(() => process.exit(0), 8000);
setInterval(() => { if (!fs.existsSync(lease)) process.exit(0); }, 25);
`;

async function waitFor(predicate, failure, timeout = 2000) {
	const deadline = performance.now() + timeout;
	do {
		if (predicate()) return;
		await delay(25);
	} while (performance.now() < deadline);
	assert.fail(failure);
}

// An exited orphan can still be a zombie until the host reaps it. Never signal a recorded PID.
function isRunning(pid) {
	try {
		const status = execFileSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
		return status !== "" && !status.startsWith("Z");
	} catch (error) {
		if (error.status === 1 && error.stdout === "" && error.stderr === "") return false;
		throw error;
	}
}

for (const trigger of ["disconnect", "stdout", "stderr", "success", "failure", "external kill", "leader kill"]) {
	const name =
		trigger === "leader kill"
			? "supervisor reports unconfirmed cleanup after leader death"
			: `supervisor stops a TERM-resistant descendant after ${trigger}`;
	test(name, { timeout: 7500 }, async () => {
		const owned = makeOwnedTempDir("pi-smoke-group-test-");
		const lease = join(owned.dir, "lease");
		const ready = join(owned.dir, "descendant");
		writeFileSync(lease, "");
		const supervisor = fork(supervisorPath, [], {
			detached: true,
			env: {},
			execArgv: [],
			stdio: ["ignore", "ignore", "ignore", "ipc"],
		});
		const closed = once(supervisor, trigger === "disconnect" ? "exit" : "close");
		// Observe rejection even if readiness fails before the test awaits the close event.
		closed.catch(() => {});
		let expired = false;
		const watchdog = setTimeout(() => {
			expired = true;
			supervisor.kill("SIGKILL");
		}, 6000);
		let result;
		supervisor.once("message", message => { result = message; });
		try {
			supervisor.send({
				executable: process.execPath,
				args: ["-e", executableScript, descendantScript, lease, ready, trigger],
			});
			await waitFor(() => existsSync(ready), "Descendant did not start");
			if (trigger === "disconnect") {
				supervisor.disconnect();
				writeFileSync(`${ready}-exit`, "");
			} else if (trigger === "external kill") {
				assert.ok(supervisor.kill("SIGKILL"));
				writeFileSync(`${ready}-exit`, "");
			} else if (trigger === "leader kill") {
				// Test-only: the fixture reports its own parent, the group leader this test created.
				process.kill(Number(readFileSync(`${ready}-leader`, "utf8")), "SIGKILL");
			}
			const [status, signal] = await closed;
			const pid = Number(readFileSync(ready, "utf8"));
			assert.ok(Number.isSafeInteger(pid) && pid > 1);
			// After leader death cleanup is unconfirmed; the fixture lease is removed in finally.
			if (trigger !== "leader kill") {
				await waitFor(() => !isRunning(pid), `${trigger} left the fixture descendant alive`, 1000);
			}
			assert.equal(expired, false, "Supervisor exceeded independent deadline");
			assert.equal(status, trigger === "external kill" ? null : trigger === "leader kill" ? 1 : 0);
			assert.equal(signal, trigger === "external kill" ? "SIGKILL" : null);
			if (trigger === "stdout" || trigger === "stderr") assert.equal(result?.error, "exit ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
			if (trigger === "success") assert.equal(result?.stdout, "");
			if (trigger === "failure") assert.equal(result?.error, "exit 7");
			if (trigger === "disconnect" || trigger === "external kill") assert.equal(result, undefined);
			if (trigger === "leader kill") assert.match(result?.error, /not acknowledged/);
		} finally {
			clearTimeout(watchdog);
			if (supervisor.connected) supervisor.disconnect();
			supervisor.kill("SIGKILL");
			unlinkSync(lease);
			try {
				await closed;
				if (existsSync(ready)) {
					const pid = Number(readFileSync(ready, "utf8"));
					await waitFor(() => !isRunning(pid), "Fixture did not stop after its lease was removed");
				}
			} finally {
				owned.remove();
			}
		}
	});
}

test("isolates both invocations and rejects wrong versions and failed commands", async () => {
	const owned = makeOwnedTempDir("pi-smoke-test-");
	const root = owned.dir;
	try {
		const fake = join(root, "fake");
		writeFileSync(fake, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const expected = ['HOME','PATH','PI_CODING_AGENT_DIR','PI_OFFLINE','PI_SESSION_DIR','TMPDIR','XDG_CACHE_HOME','XDG_CONFIG_HOME','XDG_DATA_HOME'].sort();
if (JSON.stringify(Object.keys(process.env).filter(k => k !== '__CF_USER_TEXT_ENCODING').sort()) !== JSON.stringify(expected)) process.exit(91);
const root = path.dirname(process.env.HOME);
for (const [key, dir] of Object.entries({HOME:'home',PI_CODING_AGENT_DIR:'agent',PI_SESSION_DIR:'sessions',TMPDIR:'tmp',XDG_CACHE_HOME:'cache',XDG_CONFIG_HOME:'config',XDG_DATA_HOME:'data'})) if (process.env[key] !== path.join(root, dir)) process.exit(92);
if (process.cwd() !== path.join(root, 'work', process.argv[2] === '--version' ? '' : 'invocation') || process.env.PI_OFFLINE !== '1' || process.env.PATH !== '/usr/bin:/bin') process.exit(93);
if (process.argv[2] === '--version') {
if (fs.existsSync(path.join(__dirname, 'hang'))) {
  // Suspend our own leader; resume it as a bounded fallback if the supervisor misses the deadline.
  const leader = process.ppid;
  fs.writeFileSync(path.join(__dirname, 'stopped-child-pid'), String(process.pid));
  process.kill(leader, 'SIGSTOP');
  setTimeout(() => {
    fs.writeFileSync(path.join(__dirname, 'resumed'), '');
    if (process.ppid === leader) process.kill(leader, 'SIGCONT');
    process.exit(7);
  }, 35000);
} else {
  fs.writeFileSync('invoked', 'upstream-smoke\\n');
  console.log(fs.readFileSync(path.join(__dirname, 'version'), 'utf8'));
  process.exit(0);
}
}
else {
if (fs.existsSync(${JSON.stringify(join(root, "fail"))})) process.exit(7);
if (fs.existsSync(${JSON.stringify(join(root, "no-marker"))})) process.exit(0);
if (!['--offline','--no-session','--no-extensions','--no-mcp','--no-skills','--no-prompt-templates','--no-themes','--no-context-files','--no-approve','--print','/upstream-smoke'].every(arg => process.argv.includes(arg))) process.exit(94);
const extension = process.argv.indexOf('--extension');
if (extension < 0 || process.argv[extension + 1] !== ${JSON.stringify(fileURLToPath(new URL("./fixture.mjs", import.meta.url)))}) process.exit(95);
switch (fs.readFileSync(path.join(__dirname, 'marker-mode'), 'utf8')) {
case 'fifo': require('node:child_process').execFileSync('mkfifo', ['invoked']); break;
case 'symlink': fs.symlinkSync('../invoked', 'invoked'); break;
case 'directory': fs.mkdirSync('invoked'); break;
case 'short': fs.writeFileSync('invoked', 'upstream'); break;
case 'trailing': fs.writeFileSync('invoked', 'upstream-smoke\\nx'); break;
case 'valid': fs.writeFileSync('invoked', 'upstream-smoke\\n'); break;
default: throw Error('Unknown marker mode');
}
}
`);
		chmodSync(fake, 0o755);
		const run = (path = fake, deadline = 5000) => supervisedRun([runner, path], root, deadline);
		writeFileSync(join(root, "marker-mode"), "valid");
		writeFileSync(join(root, "version"), "1.9.0");
		const success = await run();
		assert.equal(success.status, 0, success.stderr);
		writeFileSync(join(root, "version"), "9.9.9");
		const wrong = await run();
		assert.equal(wrong.status, 1);
		assert.match(wrong.stderr, /Expected upstream version/);
		writeFileSync(join(root, "version"), "1.9.0");
		writeFileSync(join(root, "fail"), "");
		const failed = await run();
		assert.equal(failed.status, 1);
		assert.match(failed.stderr, /exit 7/);
		unlinkSync(join(root, "fail"));
		writeFileSync(join(root, "no-marker"), "");
		assert.equal((await run()).status, 1);
		unlinkSync(join(root, "no-marker"));
		for (const mode of ["fifo", "symlink", "directory", "short", "trailing"]) {
			writeFileSync(join(root, "marker-mode"), mode);
			const rejected = await run();
			assert.equal(rejected.status, 1, mode);
			assert.match(rejected.stderr, mode === "symlink" ? /ELOOP/ : /invalid marker/, mode);
		}
		assert.equal((await run(join(root, "missing"))).status, 1);
		const noArgs = await supervisedRun([runner], root, 5000);
		assert.equal(noArgs.status, 1);
		assert.match(noArgs.stderr, /absolute upstream executable path/);
		writeFileSync(join(root, "hang"), "");
		const hung = await run(fake, 40000);
		assert.equal(hung.status, 1);
		assert.equal(existsSync(join(root, "resumed")), false, "Deadline missed while the leader was stopped");
		assert.match(hung.stderr, /ETIMEDOUT/);
		const pid = Number(readFileSync(join(root, "stopped-child-pid"), "utf8"));
		assert.ok(Number.isSafeInteger(pid) && pid > 1);
		await waitFor(() => !isRunning(pid), "Timeout left the fixture executable alive");
		assert.equal(readdirSync(root).some((name) => name.startsWith("pi-upstream-smoke-")), false);
	} finally {
		owned.remove();
	}
});
