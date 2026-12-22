// Exercise session-group cancellation without connecting to an X server or sending any input.
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import { runCheckCommand } from "./check-async.mjs";

const [xvfbMarker, journalMarker] = process.argv.slice(2);
process.on("SIGTERM", () => {});
const xvfb = spawn(
	"/usr/bin/Xvfb",
	["-displayfd", "3", "-screen", "0", "640x480x24", "-nolisten", "tcp", "-nolisten", "unix", "-ac"],
	{
		stdio: ["ignore", "ignore", "ignore", "pipe"],
	},
);
await once(/** @type {import("node:stream").Readable} */ (xvfb.stdio[3]), "data");
await fs.writeFile(xvfbMarker, String(xvfb.pid));
await runCheckCommand(
	process.execPath,
	[
		"-e",
		"process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)",
		journalMarker,
	],
	{
		label: "session journal stand-in",
		timeoutMs: 60_000,
		inheritGroup: true,
	},
);
