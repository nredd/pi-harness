import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { test } from "vitest";

const execFileAsync = promisify(execFile);
const RUNNER = new URL("../stock-router-probe/run.mjs", import.meta.url).pathname;
const SMOKE = new URL("../upstream-smoke/run.mjs", import.meta.url).href;
const FIXTURE = new URL("../stock-router-probe/fixture.mjs", import.meta.url).pathname;
const REPORT = '{"stockVersion":"1.9.0","scenarios":{}}';

/** A synthetic stand-in for the upstream executable: it answers `--version` and runs `body` otherwise. */
function fakeUpstream(dir: string, body: string): string {
	const path = join(dir, "fake-pi");
	writeFileSync(path, `#!/bin/sh\ncase "$1" in --version) echo 1.9.0;; *) ${body};; esac\n`);
	chmodSync(path, 0o755);
	return path;
}

const run = (...args: string[]) =>
	execFileAsync(process.execPath, [RUNNER, ...args], { env: { PATH: process.env.PATH ?? "" } }).then(
		({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
		(error: { code: number; stdout: string; stderr: string }) => error,
	);

test("the probe runner prints verdicts and the raw record from the invocation directory", ({ onTestFinished }) => {
	const dir = makeTestTempDir("router-run-", onTestFinished);
	return run(fakeUpstream(dir, `printf '%s' '${REPORT}' > router-probe.json`)).then((result) => {
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stdout, /INCONCLUSIVE\s+H1-route-ctx-is-registrant/);
		assert.match(result.stdout, /^raw \{"stockVersion":"1\.9\.0"/m);
		assert.match(result.stdout, /Router probe finished \(1\.9\.0\)/);
	});
});

test("a failed run still prints the partial report, then fails", ({ onTestFinished }) => {
	const dir = makeTestTempDir("router-run-", onTestFinished);
	return run(fakeUpstream(dir, `printf '%s' '${REPORT}' > router-probe.json; exit 3`)).then((result) => {
		assert.equal(result.code, 1);
		assert.match(result.stdout, /INCONCLUSIVE\s+H1-route-ctx-is-registrant/);
		assert.match(result.stderr, /Router probe failed: Upstream invocation failed: exit 3/);
	});
});

test("a failed run without a report reports only the failure", ({ onTestFinished }) => {
	const dir = makeTestTempDir("router-run-", onTestFinished);
	return run(fakeUpstream(dir, "exit 3")).then((result) => {
		assert.equal(result.code, 1);
		assert.doesNotMatch(result.stdout, /INCONCLUSIVE/);
		assert.match(result.stderr, /Upstream invocation failed: exit 3/);
	});
});

test("a clean run that wrote no report fails", ({ onTestFinished }) => {
	const dir = makeTestTempDir("router-run-", onTestFinished);
	return run(fakeUpstream(dir, "true")).then((result) => {
		assert.equal(result.code, 1);
		assert.match(result.stderr, /The probe wrote no report/);
	});
});

test("the runner needs exactly one absolute executable path", async () => {
	for (const args of [[], ["relative/pi"], ["/a/pi", "/b/pi"]]) {
		const result = await run(...args);
		assert.equal(result.code, 1);
		assert.match(result.stderr, /Provide exactly one absolute upstream executable path/);
	}
});

test("a deadline passed to the shared runner replaces the supervisor default", async ({ onTestFinished }) => {
	const dir = makeTestTempDir("router-run-", onTestFinished);
	const { invokeUpstream } = await import(SMOKE);
	const hang = fakeUpstream(dir, "sleep 120");
	const started = Date.now();
	await assert.rejects(
		invokeUpstream(hang, { fixtureFile: FIXTURE, command: "/router-probe", inspect: () => {}, deadlineMs: 1500 }),
		/Upstream invocation failed: ETIMEDOUT/,
	);
	assert.ok(Date.now() - started < 20_000);
});
