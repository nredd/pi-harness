import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const fixture = fileURLToPath(new URL("../tests/fixtures/synthetic-app.py", import.meta.url));

test.skipIf(process.platform !== "linux")("reports missing ctypes or GTK as NOT RUN", () => {
	for (const [setup, expected] of [
		["import sys; sys.modules['ctypes'] = None", /NOT RUN: ctypes unavailable/],
		[
			"import ctypes; ctypes.CDLL = lambda *args, **kwargs: (_ for _ in ()).throw(OSError('missing GTK'))",
			/NOT RUN: GTK runtime unavailable/,
		],
	]) {
		const script = `${setup}; import runpy, sys; runpy.run_path(sys.argv[1], run_name='__main__')`;
		const result = spawnSync("/usr/bin/python3", ["-c", script, fixture], {
			env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
			encoding: "utf8",
			timeout: 5000,
		});
		assert.equal(result.error, undefined);
		assert.equal(result.status, 77);
		assert.match(result.stderr, expected);
	}
});
