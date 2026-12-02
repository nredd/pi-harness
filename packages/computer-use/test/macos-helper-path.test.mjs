import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { test } from "vitest";
import { resolveMacosHelperAppPath } from "../src/platform/macos/helper-path.mjs";

test("isolated headless tests never resolve a production helper", () => {
	const homeDir = "/tmp/isolated-test-home";
	const env = {
		PI_COMPUTER_USE_TEST_HOME: homeDir,
		PI_COMPUTER_USE_HELPER_APP_PATH: "/Applications/pi-computer-use.app",
	};
	assert.equal(resolveMacosHelperAppPath({ env, homeDir }), path.join(homeDir, "fake-helper.app"));
});

test("runner's fake bridge answers diagnostics and exits", () => {
	const home = process.env.PI_COMPUTER_USE_TEST_HOME;
	assert.ok(home);
	const executable = path.join(
		resolveMacosHelperAppPath({ env: { PI_COMPUTER_USE_TEST_HOME: home } }),
		"Contents",
		"MacOS",
		"bridge",
	);
	const response = execFileSync(process.execPath, [executable, "diagnostics"], { encoding: "utf8" });
	assert.deepEqual(JSON.parse(response), { protocolVersion: 8, fake: true });
});

test("macOS helper path selection", async () => {
	const homeDir = path.join(path.sep, "Users", "standard-user");
	const systemHelperAppPath = path.join(path.sep, "Applications", "pi-computer-use.app");
	const userHelperAppPath = path.join(homeDir, "Applications", "pi-computer-use.app");

	assert.equal(
		resolveMacosHelperAppPath({ env: { PI_COMPUTER_USE_HELPER_APP_PATH: "/tmp/custom-helper.app" }, homeDir }),
		"/tmp/custom-helper.app",
		"explicit helper path should win",
	);

	assert.equal(
		resolveMacosHelperAppPath({ env: {}, homeDir, systemHelperAppPath, fileExists: () => false }),
		userHelperAppPath,
		"fresh installs should use the per-user Applications directory",
	);

	assert.equal(
		resolveMacosHelperAppPath({
			env: {},
			homeDir,
			systemHelperAppPath,
			fileExists: () => true,
			directoryIsWritable: () => true,
		}),
		systemHelperAppPath,
		"existing writable system installs should remain in place",
	);

	assert.equal(
		resolveMacosHelperAppPath({
			env: {},
			homeDir,
			systemHelperAppPath,
			fileExists: () => true,
			directoryIsWritable: () => false,
		}),
		userHelperAppPath,
		"standard users should migrate away from a non-writable system install",
	);

	console.log("macos helper path checks passed");
});
