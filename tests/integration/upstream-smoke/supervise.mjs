import { execFile } from "node:child_process";

// run.mjs forks a fresh POSIX session leader and sends exactly one invocation over IPC.
// The leader stays alive throughout escalation, even if the executable exits on TERM.
process.once("message", ({ executable, args }) => {
	let expired = false;
	process.on("SIGTERM", () => {});
	const deadline = setTimeout(() => {
		expired = true;
		process.send({ error: "ETIMEDOUT" });
		process.kill(-process.pid, "SIGTERM");
		setTimeout(() => process.kill(-process.pid, "SIGKILL"), 250);
	}, 30000);
	const child = execFile(executable, args, { encoding: "utf8", killSignal: "SIGKILL" }, (error, stdout) => {
		if (expired) return;
		clearTimeout(deadline);
		process.send(error ? { error: `exit ${error.code ?? error.signal}` } : { stdout });
	});
	child.stdin.end();
});
