#!/usr/bin/env node
// Fake `chrome` for `launch_browser` tests. Like the real browser it refuses to start unless it can
// write its `--user-data-dir`, then serves the fake CDP endpoint on `--remote-debugging-port`.
// Records `{ port, profile }` to `$FAKE_BROWSER_LOG` so a test can find what the bridge chose.
// `$FAKE_BROWSER_LAUNCHES`, when set, gets one `{ port, profile }` JSON line per launch, for tests
// that start several browsers at once.
// `FAKE_BROWSER_TITLE` / `FAKE_BROWSER_URL` set the served page's title and URL.
// `FAKE_BROWSER_IGNORE_SIGTERM=1` makes it ignore SIGTERM, like a browser that hangs on quit.
// `FAKE_BROWSER_NO_CDP=1` holds the port with a plain TCP listener that never answers CDP, so a
// launch waits until it is aborted.
// It exits `$FAKE_BROWSER_ORPHAN_MS` (default 10 s) after losing its parent: a test process that is killed, or
// torn down after a failed test, never runs the bridge's exit hook. The delay lets a test of that hook still
// see a browser the hook failed to kill. `$FAKE_BROWSER_OWNER_PID` names the parent; see `support/setup.mjs`.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { startFakeCdp } from "./fake-cdp.mjs";

if (process.env.FAKE_BROWSER_IGNORE_SIGTERM === "1")
	process.on("SIGTERM", () => {
		if (process.env.FAKE_BROWSER_SIGTERM_LOG) fs.writeFileSync(process.env.FAKE_BROWSER_SIGTERM_LOG, "SIGTERM");
	});
const owner = Number(process.env.FAKE_BROWSER_OWNER_PID || process.ppid);
const orphanMs = Number(process.env.FAKE_BROWSER_ORPHAN_MS || 10_000);
const watch = setInterval(
	() => {
		if (process.ppid === owner) return;
		clearInterval(watch);
		setTimeout(() => process.exit(1), orphanMs);
	},
	Math.min(orphanMs, 1_000),
);
const arg = (/** @type {string} */ name) =>
	process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const port = Number(arg("remote-debugging-port"));
const profile = arg("user-data-dir") ?? "";
if (process.env.FAKE_BROWSER_LOG) {
	// The parent polls for this path; publish only after the complete record is written.
	const pending = `${process.env.FAKE_BROWSER_LOG}.${process.pid}.tmp`;
	fs.writeFileSync(pending, JSON.stringify({ port, profile }));
	fs.renameSync(pending, process.env.FAKE_BROWSER_LOG);
}
if (process.env.FAKE_BROWSER_LAUNCHES)
	fs.appendFileSync(process.env.FAKE_BROWSER_LAUNCHES, `${JSON.stringify({ port, profile })}\n`);
try {
	fs.writeFileSync(path.join(profile, "Local State"), "{}");
} catch (error) {
	process.stderr.write(String(error));
	process.exit(1);
}
if (process.env.FAKE_BROWSER_NO_CDP === "1") net.createServer((socket) => socket.destroy()).listen(port, "127.0.0.1");
else await startFakeCdp({ port, title: process.env.FAKE_BROWSER_TITLE, url: process.env.FAKE_BROWSER_URL });
