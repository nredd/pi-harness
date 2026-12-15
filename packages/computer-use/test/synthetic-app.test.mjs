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

test.skipIf(process.platform !== "linux")("fails rather than skips when the display is invalid", () => {
	const env = { ...process.env, DISPLAY: "", GDK_BACKEND: "x11", PYTHONDONTWRITEBYTECODE: "1" };
	delete env.WAYLAND_DISPLAY;
	delete env.XDG_RUNTIME_DIR;
	delete env.DBUS_SESSION_BUS_ADDRESS;
	const result = spawnSync("/usr/bin/python3", [fixture], {
		env,
		encoding: "utf8",
		timeout: 5000,
	});
	assert.equal(result.error, undefined);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /GTK could not connect to the supplied display/);
	assert.doesNotMatch(result.stderr, /NOT RUN/);
});

test.skipIf(process.platform !== "linux")("forces the X11 backend even when the environment names Wayland", () => {
	const env = { ...process.env, DISPLAY: "", GDK_BACKEND: "wayland", WAYLAND_DISPLAY: "wayland-0", PYTHONDONTWRITEBYTECODE: "1" };
	delete env.XDG_RUNTIME_DIR;
	delete env.DBUS_SESSION_BUS_ADDRESS;
	const result = spawnSync("/usr/bin/python3", [fixture], { env, encoding: "utf8", timeout: 5000 });
	assert.equal(result.error, undefined);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /GTK could not connect to the supplied display/);
});
