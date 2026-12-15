#!/usr/bin/env node
import { spawnSync } from "node:child_process";

// Run the tool's remote payload locally. This fixture never opens a connection.
const [host, command] = process.argv.slice(process.argv.indexOf("--") + 1);
console.error(`fake-ssh host=${host} argv=${command}`);
if (host === "down") {
	console.error("ssh: connect to host down port 22: Operation timed out");
	process.exitCode = 255;
} else if (command !== "exec sh -s") {
	console.error(`unexpected remote command: ${command}`);
	process.exitCode = 254;
} else {
	process.exitCode = spawnSync("sh", ["-s"], { stdio: "inherit" }).status ?? 1;
}
