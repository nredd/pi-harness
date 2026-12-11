import { fork, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const maxOutputBytes = 1024 * 1024; // Per stream, matching execFile's default cap.
const groupMode = "--group-leader";

// The result reporter must be outside the group it kills. A result sent *before*
// a self-kill cannot distinguish completed cleanup from an unrelated SIGKILL.
process.once("message", process.argv[2] === groupMode ? runInGroup : supervise);

function supervise(invocation) {
	if (!process.connected) return;
	const leader = fork(fileURLToPath(import.meta.url), [groupMode], {
		detached: true, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
	});
	let cleanedResult;
	function abandon() {
		if (leader.connected) leader.disconnect();
	}
	process.once("disconnect", abandon);
	leader.on("error", abandon);
	leader.once("message", result => {
		if (!process.connected) return;
		// This is our own detached child, not a PID from IPC. On POSIX Node/libuv
		// reaps this child and updates its exit/signal code on this same event loop.
		// With no async gap, the PID is still reserved even if the child just died.
		if (!leader.pid || leader.exitCode !== null || leader.signalCode !== null) return;
		try {
			process.kill(-leader.pid, "SIGKILL");
			cleanedResult = result;
		} catch {
			// No acknowledgement on a failed signal. The leader has its own fallback.
			abandon();
		}
	});
	leader.once("close", (status, signal) => {
		process.removeListener("disconnect", abandon);
		if (!process.connected) return;
		if (!cleanedResult || signal !== "SIGKILL") {
			// The leader died without our kill (e.g. an external SIGKILL). While any member
			// lives the kernel keeps this PGID reserved, so the group is still ours to reap;
			// an empty group yields ESRCH. Residual: a reused PID that became a group leader.
			try { process.kill(-leader.pid, "SIGKILL"); } catch { /* ESRCH: empty group; the failure below is reported either way */ }
			process.exitCode = 1;
			cleanedResult = { error: `group cleanup not acknowledged (exit ${signal ?? status})` };
		}
		process.send(cleanedResult, error => {
			if (error) process.exitCode = 1;
			if (process.connected) process.disconnect();
		});
	});
	leader.send(invocation, error => { if (error) abandon(); });
}

function runInGroup({ executable, args }) {
	if (!process.connected) return;
	let escalation;
	let awaitingKill = false;
	process.on("SIGTERM", () => {});
	process.once("disconnect", () => {
		if (awaitingKill) killGroup();
		else terminateGroup();
	});
	const deadline = setTimeout(() => terminateGroup({ error: "ETIMEDOUT" }), 30000);

	function killGroup() {
		process.kill(-process.pid, "SIGKILL");
	}

	function terminateGroup(result) {
		if (escalation) return;
		clearTimeout(deadline);
		escalation = setTimeout(() => {
			if (!process.connected || !result) return killGroup();
			awaitingKill = true;
			// Stay in the group until the reporter signals it. If IPC stalls or
			// disappears, still kill the group, but never acknowledge via exit status.
			setTimeout(killGroup, 1000);
			process.send(result, error => { if (error) killGroup(); });
		}, 250);
		process.kill(-process.pid, "SIGTERM");
	}

	const child = spawn(executable, args, { stdio: ["ignore", "pipe", "pipe"] });
	const stdout = [];
	let spawnError;
	child.once("error", error => { spawnError = error; });
	child.once("close", (status, signal) => {
		if (escalation) return;
		if (status === 0) terminateGroup({ stdout: Buffer.concat(stdout).toString("utf8") });
		else terminateGroup({ error: `exit ${spawnError?.code ?? signal ?? status}` });
	});
	for (const stream of [child.stdout, child.stderr]) {
		let bytes = 0;
		stream.on("data", chunk => {
			if (escalation) return;
			bytes += chunk.length;
			if (bytes > maxOutputBytes) terminateGroup({ error: "exit ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
			else if (stream === child.stdout) stdout.push(chunk);
		});
	}
}
