import { existsSync } from "node:fs";
import { MonitorManager } from "../../../src/monitor/manager.ts";

// The caller gives us a private cwd. Witness the real leader without yielding to the
// spawn event or promise continuation; sleep bounds its lifetime even on a failing run.
const mgr = new MonitorManager({ sessionId: "immediate-exit", root: process.cwd(), send() {} });
void mgr.start({ name: "bounded", argv: ["/bin/sh", "-c", "echo $$ > leader; exec /bin/sleep 30"] }, process.cwd());
const wait = new Int32Array(new SharedArrayBuffer(4));
while (!existsSync("leader")) Atomics.wait(wait, 0, 0, 5);
process.exit(0);
