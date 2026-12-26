// Installed-image identity: `codesign` faked for the decision table, then real binaries on macOS showing what a
// same-inode overwrite does to a running process.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, onTestFinished, test, vi } from "vitest";

const hash = "ab".repeat(20);

afterEach(() => {
	vi.doUnmock("node:child_process");
	vi.resetModules();
});

/** `installedCodeHash` over a file, with each `codesign` run answered by `answer`. */
async function faked(answer: (args: string[], file: string) => string) {
	const file = path.join(makeTestTempDir("cu-image-", onTestFinished), "bridge");
	writeFileSync(file, "one");
	const runs: string[][] = [];
	const run = Object.assign(() => assert.fail("callback form is unused"), {
		[promisify.custom]: async (command: string, args: string[], options: { timeout: number }) => {
			assert.equal(command, "/usr/bin/codesign");
			assert.equal(options.timeout, 5_000);
			runs.push(args);
			return { stdout: "", stderr: answer(args, file) };
		},
	});
	vi.doMock("node:child_process", async (original) => ({ ...(await original<object>()), execFile: run }));
	const { installedCodeHash } = await import("../src/platform/macos/helper-image.ts");
	return { installedCodeHash, file, runs };
}

const display = (args: string[]) => (args[0] === "--display" ? `Executable=x\nCDHash=${hash}\n` : "");

describe("installedCodeHash", () => {
	test("verifies the pages before it reads the CDHash, and repeats neither for unchanged content", async () => {
		const { installedCodeHash, file, runs } = await faked(display);
		assert.equal(await installedCodeHash(file, "arm64"), hash);
		assert.deepEqual(runs, [
			["--verify", "--strict", "--ignore-resources", "--architecture", "arm64", file],
			["--display", "--verbose=3", "--architecture", "arm64", file],
		]);
		assert.equal(await installedCodeHash(file, "arm64"), hash);
		assert.equal(runs.length, 2);
		// Same inode, size and name: only the content differs.
		writeFileSync(file, "two");
		assert.equal(await installedCodeHash(file, "arm64"), hash);
		assert.equal(runs.length, 4);
		assert.equal(await installedCodeHash(file, "x86_64"), hash);
		assert.equal(runs.length, 6);
	});

	test.each([undefined, "arm64e", "--deep", 7])(
		"refuses the architecture %j without running codesign",
		async (arch) => {
			const { installedCodeHash, file, runs } = await faked(display);
			await assert.rejects(installedCodeHash(file, arch), /no usable architecture/);
			assert.equal(runs.length, 0);
		},
	);

	test("caches nothing for a failed verification, a missing CDHash or a file changed during the check", async () => {
		let mode = "unverifiable";
		const { installedCodeHash, file } = await faked((args, target) => {
			if (mode === "unverifiable") throw new Error("code or signature have been modified");
			if (mode === "no hash") return "Executable=x\n";
			if (mode === "moving" && args[0] === "--display") writeFileSync(target, "moved");
			return display(args);
		});
		await assert.rejects(installedCodeHash(file, "arm64"), /have been modified/);
		mode = "no hash";
		await assert.rejects(installedCodeHash(file, "arm64"), /codesign reported no CDHash/);
		mode = "moving";
		await assert.rejects(installedCodeHash(file, "arm64"), /the file changed while it was checked/);
		mode = "ok";
		assert.equal(await installedCodeHash(file, "arm64"), hash);
	});
});

// Prints the CDHash the kernel holds for this process at start, and again when stdin closes.
const PROBE = `
#include <stdio.h>
#include <unistd.h>
extern int csops(pid_t, unsigned int, void *, size_t);
static void show(void) {
	unsigned char hash[20] = {0};
	int status = csops(getpid(), 5, hash, sizeof hash);
	if (status) printf("error");
	else for (int i = 0; i < 20; i++) printf("%02x", hash[i]);
	printf(" %s\\n", BUILD);
	fflush(stdout);
}
int main(void) { show(); char byte; while (read(0, &byte, 1) > 0) {} show(); return 0; }
`;

describe.skipIf(process.platform !== "darwin")("a real same-inode overwrite", () => {
	const arch = process.arch === "arm64" ? "arm64" : "x86_64";

	function compile(directory: string, build: string): string {
		const source = path.join(directory, "probe.c");
		writeFileSync(source, PROBE);
		const binary = path.join(directory, build);
		execFileSync("/usr/bin/xcrun", ["clang", `-DBUILD="${build}"`, source, "-o", binary]);
		execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", binary]);
		return binary;
	}

	test("the running process keeps its CDHash while the file at the same inode takes another", async () => {
		const { installedCodeHash } = await import("../src/platform/macos/helper-image.ts");
		const directory = makeTestTempDir("cu-image-real-", onTestFinished);
		const first = compile(directory, "first");
		const second = compile(directory, "second");
		const installed = path.join(directory, "installed");
		writeFileSync(installed, readFileSync(first), { mode: 0o755 });
		const launched = await installedCodeHash(installed, arch);

		const running = spawn(installed, { stdio: ["pipe", "pipe", "inherit"] });
		onTestFinished(() => {
			running.kill("SIGKILL");
		});
		assert.ok(running.stdout && running.stdin);
		const [started] = await once(running.stdout, "data");
		assert.equal(String(started).trim(), `${launched} first`);

		const before = statSync(installed);
		writeFileSync(installed, readFileSync(second));
		assert.equal(statSync(installed).ino, before.ino);
		const replaced = await installedCodeHash(installed, arch);
		assert.notEqual(replaced, launched);

		const later = once(running.stdout, "data");
		running.stdin.end();
		assert.equal(String((await later)[0]).trim(), `${launched} first`);
	}, 60_000);

	test("a file patched without re-signing keeps its CDHash and is refused", async () => {
		const { installedCodeHash } = await import("../src/platform/macos/helper-image.ts");
		const directory = makeTestTempDir("cu-image-real-", onTestFinished);
		const binary = compile(directory, "patched");
		await installedCodeHash(binary, arch);
		const contents = readFileSync(binary);
		contents.write("PATCHED", contents.indexOf("patched"));
		writeFileSync(binary, contents);
		const shown = await promisify(execFile)("/usr/bin/codesign", ["-d", "--verbose=3", binary]);
		assert.match(shown.stderr, /^CDHash=/m);
		await assert.rejects(installedCodeHash(binary, arch), /invalid signature|modified/);
	}, 60_000);
});
