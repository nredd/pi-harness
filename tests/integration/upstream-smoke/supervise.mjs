import { spawn } from "node:child_process";

const maxOutputBytes = 1024 * 1024; // Per stream, matching execFile's default cap.

// run.mjs forks a fresh POSIX session leader and sends exactly one invocation over IPC.
process.once("message", ({ executable, args }) => {
	if (!process.connected) return;
	let escalation;
	process.on("SIGTERM", () => {});
	process.once("disconnect", terminateGroup);
	const deadline = setTimeout(() => terminateGroup("ETIMEDOUT"), 30000);

	function terminateGroup(error) {
		if (escalation) return;
		clearTimeout(deadline);
		// Keep the live group leader (and its PGID) until the final signal. Arm
		// escalation before touching IPC, which may already have lost its peer.
		escalation = setTimeout(() => process.kill(-process.pid, "SIGKILL"), 250);
		process.kill(-process.pid, "SIGTERM");
		if (error) report({ error });
	}

	function report(result) {
		if (!process.connected) {
			terminateGroup();
			return;
		}
		process.send(result, error => {
			if (error) terminateGroup();
			else if (!escalation) {
				clearTimeout(deadline);
				process.removeListener("disconnect", terminateGroup);
			}
		});
	}

	const child = spawn(executable, args, { stdio: ["ignore", "pipe", "pipe"] });
	const stdout = [];
	let spawnError;
	child.once("error", error => { spawnError = error; });
	child.once("close", (status, signal) => {
		if (escalation) return;
		if (status === 0) report({ stdout: Buffer.concat(stdout).toString("utf8") });
		else report({ error: `exit ${spawnError?.code ?? signal ?? status}` });
	});
	for (const stream of [child.stdout, child.stderr]) {
		let bytes = 0;
		stream.on("data", chunk => {
			if (escalation) return;
			bytes += chunk.length;
			if (bytes > maxOutputBytes) terminateGroup("exit ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
			else if (stream === child.stdout) stdout.push(chunk);
		});
	}
});
