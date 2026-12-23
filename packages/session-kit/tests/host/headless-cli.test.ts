import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";

const cli = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "cli.js");
const extension = resolve(import.meta.dirname, "../../src/index.ts");

for (const mode of ["text", "json"] as const) {
	test(`stock CLI writes /diff ${mode} output to stderr, separate from stdout`, ({ onTestFinished }) => {
		const root = makeTestTempDir("headless-report-cli-", onTestFinished);
		const result = spawnSync(
			process.execPath,
			[cli, "--no-session", "--no-extensions", "-e", extension, "--mode", mode, "-p", "/diff"],
			{
				cwd: root,
				encoding: "utf8",
				timeout: 30_000,
				env: { ...process.env, PI_CODING_AGENT_DIR: join(root, "agent"), PI_OFFLINE: "1" },
			},
		);
		expect(result.error).toBeUndefined();
		expect(result.status).toBe(0);
		expect(result.stderr).toContain("/diff: not a git repository");
		expect(result.stdout).not.toContain("/diff:");
		if (mode === "json") {
			for (const line of result.stdout.trim().split("\n")) expect(() => JSON.parse(line)).not.toThrow();
		}
	});
}
