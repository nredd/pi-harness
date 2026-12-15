import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const fixture = fileURLToPath(new URL("./fixtures/synthetic-app.py", import.meta.url));

/**
 * Run the fixture with a sanitized environment that can never reach a Wayland socket or a session bus.
 * @param args Python arguments before the fixture path.
 * @param overrides Extra environment, applied after the sanitizing.
 * @returns The completed child.
 */
function runFixture(args: string[], overrides: Record<string, string> = {}) {
	const env: NodeJS.ProcessEnv = { ...process.env, GDK_BACKEND: "x11", PYTHONDONTWRITEBYTECODE: "1" };
	for (const name of ["WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) delete env[name];
	const result = spawnSync("/usr/bin/python3", args, {
		env: { ...env, ...overrides },
		encoding: "utf8",
		timeout: 5000,
	});
	assert.equal(result.error, undefined);
	return result;
}

test.skipIf(process.platform !== "linux")("reports missing ctypes or GTK as NOT RUN", () => {
	for (const [setup, expected] of [
		["import sys; sys.modules['ctypes'] = None", /NOT RUN: `ctypes` unavailable/],
		[
			"import ctypes; ctypes.CDLL = lambda *args, **kwargs: (_ for _ in ()).throw(OSError('missing GTK'))",
			/NOT RUN: GTK runtime unavailable: 'missing GTK'/,
		],
	]) {
		const script = `${setup}; import runpy, sys; runpy.run_path(sys.argv[1], run_name='__main__')`;
		const result = runFixture(["-c", script, fixture]);
		assert.equal(result.status, 77);
		assert.match(result.stderr, expected);
	}
});

test.skipIf(process.platform !== "linux")("fails rather than skips when the display is invalid", () => {
	const result = runFixture([fixture], { DISPLAY: "" });
	assert.equal(result.status, 1);
	assert.match(result.stderr, /GTK could not connect to the supplied display/);
	assert.doesNotMatch(result.stderr, /NOT RUN/);
});

test.skipIf(process.platform !== "linux")("forces the X11 backend even when the environment names Wayland", () => {
	const result = runFixture([fixture], { DISPLAY: "", GDK_BACKEND: "wayland", WAYLAND_DISPLAY: "wayland-0" });
	assert.equal(result.status, 1);
	assert.match(result.stderr, /GTK could not connect to the supplied display/);
});
