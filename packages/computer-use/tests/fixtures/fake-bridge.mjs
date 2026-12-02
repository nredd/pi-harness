#!/usr/bin/env node
// Headless fixture only: never accesses macOS permission APIs or starts a daemon.
if (process.argv[2] === "diagnostics") {
	process.stdout.write(`${JSON.stringify({ protocolVersion: 8, fake: true })}\n`);
}
