// Delay PID publication so the test must wait for both processes before aborting.
import { spawn } from "node:child_process";
import { setTimeout } from "node:timers/promises";

await setTimeout(1000);
process.on("SIGTERM", () => {});
const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 30000)"]);
console.error(process.pid, child.pid);
