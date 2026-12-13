import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test, vi } from "vitest";
import { freshImport, tempDir } from "./fixtures/harness.ts";

type Mod = typeof import("../src/credential-source.ts");
const original = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;

afterEach(() => {
	Object.defineProperty(process, "platform", original);
	vi.doUnmock("node:child_process");
});

test("an aborted signal maps any command failure to command-aborted", async () => {
	const { resolveCredential } = await freshImport<Mod>("credential-source.ts");
	const controller = new AbortController();
	controller.abort();
	await expect(
		resolveCredential({
			provider: "P",
			configuredValue: "!cmd",
			signal: controller.signal,
			runCommand: async () => {
				throw new Error("killed");
			},
		}),
	).rejects.toThrow("P credential resolution failed: aborted");
});

test("non-object failures and Buffer output are handled", async () => {
	const { resolveCredential } = await freshImport<Mod>("credential-source.ts");
	await expect(
		resolveCredential({
			provider: "P",
			configuredValue: "!cmd",
			runCommand: async () => {
				throw "string failure";
			},
		}),
	).rejects.toThrow("command-failed");
	const value = await resolveCredential({
		provider: "P",
		configuredValue: "!cmd",
		runCommand: async () => ({ stdout: Buffer.from("  token\n") }),
	});
	assert.equal(value, "token");
});

function mockChildProcess(handlers: {
	execFile: (file: string, args: string[]) => Promise<{ stdout: string }>;
	exec: (command: string) => Promise<{ stdout: string }>;
}) {
	const execFile = Object.assign(() => undefined, {
		[promisify.custom]: (file: string, args: string[]) => handlers.execFile(file, args),
	});
	const exec = Object.assign(() => undefined, {
		[promisify.custom]: (command: string) => handlers.exec(command),
	});
	vi.doMock("node:child_process", () => ({ exec, execFile }));
}

test("on Windows the default runner locates bash on PATH and runs the command through it", async () => {
	const dir = tempDir("pi-web-access-bash-");
	const bash = join(dir, "bash.exe");
	writeFileSync(bash, "");
	const seen: string[][] = [];
	mockChildProcess({
		execFile: async (file, args) => {
			seen.push([file, ...args]);
			return { stdout: file === "where" ? `${bash}\r\nsecond` : "from-bash\n" };
		},
		exec: async () => ({ stdout: "from-exec" }),
	});
	Object.defineProperty(process, "platform", { value: "win32" });
	const { resolveCredential } = await freshImport<Mod>("credential-source.ts");
	assert.equal(await resolveCredential({ provider: "P", configuredValue: "!echo hi" }), "from-bash");
	assert.deepEqual(seen, [
		["where", "bash.exe"],
		[bash, "-c", "echo hi"],
	]);
});

test("on Windows a failing or empty PATH lookup falls back to the shell", async () => {
	let found: string | null = null;
	mockChildProcess({
		execFile: async () => {
			if (found === null) throw new Error("where failed");
			return { stdout: found };
		},
		exec: async () => ({ stdout: "from-exec" }),
	});
	Object.defineProperty(process, "platform", { value: "win32" });
	const { resolveCredential } = await freshImport<Mod>("credential-source.ts");
	assert.equal(await resolveCredential({ provider: "P", configuredValue: "!x" }), "from-exec");
	found = "";
	assert.equal(await resolveCredential({ provider: "P", configuredValue: "!x" }), "from-exec");
});

test("hasCredentialSource accepts every configured source shape", async () => {
	const { hasCredentialSource, resolveCredential, CredentialResolutionError } =
		await freshImport<Mod>("credential-source.ts");
	assert.equal(hasCredentialSource({ provider: "P", configuredValue: "plain-key" }), true);
	assert.equal(hasCredentialSource({ provider: "P", environmentValue: "env-key" }), true);
	assert.equal(hasCredentialSource({ provider: "P", configuredValue: "  ", environmentValue: " " }), false);
	assert.equal(hasCredentialSource({ provider: "P" }), false);
	assert.equal(await resolveCredential({ provider: "P", configuredValue: "plain-key" }), "plain-key");
	assert.equal(
		new CredentialResolutionError("Gemini", "oauth-credential-rejected").message,
		"Gemini credential resolution failed: OAuth token exchange rejected the credentials",
	);
});
