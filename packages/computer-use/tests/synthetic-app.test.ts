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
		const result = runFixture(["-c", script, fixture], { DISPLAY: ":99", PI_CU_FIXTURE_OWNED_DISPLAY: ":99" });
		assert.equal(result.status, 77);
		assert.match(result.stderr, expected);
	}
});

const OWNED = "PI_CU_FIXTURE_OWNED_DISPLAY";

test.skipIf(process.platform !== "linux")("fails rather than skips when the owned display is unreachable", () => {
	const result = runFixture([fixture], { DISPLAY: ":99", [OWNED]: ":99" });
	assert.equal(result.status, 1);
	assert.match(result.stderr, /GTK could not connect to the supplied display/);
	assert.doesNotMatch(result.stderr, /NOT RUN/);
});

test.skipIf(process.platform !== "linux")("refuses any display that is not the declared owned display", () => {
	for (const overrides of [
		{ DISPLAY: ":0" },
		{ DISPLAY: ":0", [OWNED]: ":1" },
		{ DISPLAY: ":0", [OWNED]: ":0" },
		{ DISPLAY: ":99" },
		{ DISPLAY: "", [OWNED]: ":99" },
		{ [OWNED]: ":99" },
		{ DISPLAY: "localhost:99.0", [OWNED]: "localhost:99.0" },
	]) {
		const result = runFixture([fixture], overrides);
		assert.equal(result.status, 1, JSON.stringify(overrides));
		assert.match(result.stderr, /refusing a display that is not the owned display/);
		assert.doesNotMatch(result.stderr, /GTK could not connect/);
	}
});

test.skipIf(process.platform !== "linux")("forces X11 in the environment GTK is initialized with", () => {
	// Stand in for GTK: record `os.environ` at `gtk_init_check`, then report a failed connection.
	const setup = [
		"import ctypes, json, os, sys",
		"class Lib:",
		"    def __getattr__(self, name):",
		"        def function(*args):",
		"            if name == 'gtk_init_check':",
		"                sys.stderr.write('AT_INIT ' + json.dumps({k: os.environ.get(k) for k in ('GDK_BACKEND', 'WAYLAND_DISPLAY', 'DISPLAY')}) + '\\n')",
		"            return 0",
		"        return function",
		"ctypes.CDLL = lambda *args, **kwargs: Lib()",
		"import runpy; runpy.run_path(sys.argv[1], run_name='__main__')",
	].join("\n");
	const result = runFixture(["-c", setup, fixture], {
		DISPLAY: ":99",
		[OWNED]: ":99",
		GDK_BACKEND: "wayland",
		WAYLAND_DISPLAY: "wayland-0",
	});
	assert.equal(result.status, 1, result.stderr);
	const recorded = /AT_INIT (.*)/.exec(result.stderr)?.[1];
	assert(recorded, `gtk_init_check was never reached: ${result.stderr}`);
	assert.deepEqual(JSON.parse(recorded), { GDK_BACKEND: "x11", WAYLAND_DISPLAY: null, DISPLAY: ":99" });
});
