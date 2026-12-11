import assert from "node:assert/strict";
import { test } from "node:test";
import { makeTestTempDir } from "../../lib/src/temp-dir.ts";
import { runStockStep } from "./stock-pi-subprocess.mjs";

test("hard-kills a child that ignores SIGTERM at the step deadline", (t) => {
	const cwd = makeTestTempDir("stock-pi-subprocess-", (cleanup) => t.after(cleanup));
	assert.throws(
		() =>
			runStockStep(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 2000)"], {
				cwd,
				env: {},
				timeout: 500,
			}),
		{ code: "ETIMEDOUT", signal: "SIGKILL" },
	);
});
