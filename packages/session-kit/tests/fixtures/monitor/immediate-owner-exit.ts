import { existsSync } from "node:fs";
import { MonitorManager } from "../../../src/monitor/manager.ts";

// The caller gives us a private cwd and runs this under Node or Bun. Witness the real leader (and a
// same-group descendant, written first) without yielding to the spawn event, a timer or any promise
// continuation, then exit: only ownership recorded in the start's own synchronous turn lets the exit
// backstop kill the group. Each `sleep` bounds a leak on failure.
const mgr = new MonitorManager({ sessionId: "immediate-exit", root: process.cwd(), send() {} });
void mgr.start(
	{
		name: "bounded",
		argv: [
			"/bin/sh",
			"-c",
			"/bin/sleep 30 & echo $! > descendant; echo $$ > leader.tmp; mv leader.tmp leader; exec /bin/sleep 30",
		],
	},
	process.cwd(),
);
const wait = new Int32Array(new SharedArrayBuffer(4));
// Bounded on its own, so a dead or stuck caller never leaves this fixture polling forever.
const deadline = Date.now() + 10_000;
while (!existsSync("leader")) {
	if (Date.now() > deadline) {
		process.stderr.write("monitor leader never became ready\n");
		process.exit(2);
	}
	Atomics.wait(wait, 0, 0, 5);
}
process.exit(0);
