import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";

const repoRoot = resolve(import.meta.dirname, "../../../..");

test("stock CLI accepts --subagents-workflow-file and records a detached no-agent workflow", {
	timeout: 20_000,
}, async ({ onTestFinished }) => {
	const root = makeTestTempDir("rpc-workflow-cli-", onTestFinished);
	mkdirSync(join(root, ".pi"), { recursive: true });
	writeFileSync(
		join(root, ".pi", "subagents.json"),
		JSON.stringify({ workflowsEnabled: true, schedulingEnabled: false }),
	);
	writeFileSync(
		join(root, "flow.js"),
		'export const meta = { name: "synthetic-flow", description: "synthetic" };\nreturn "SYNTHETIC-WORKFLOW-RESULT";\n',
	);
	const sessionDir = join(root, "sessions");
	const child = spawn(
		process.execPath,
		[
			resolve(repoRoot, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
			"--mode",
			"rpc",
			"--no-extensions",
			"--no-mcp",
			"--no-skills",
			"--no-prompt-templates",
			"--no-themes",
			"--no-context-files",
			"--agent-dir",
			join(root, "agent"),
			"--session-dir",
			sessionDir,
			"--model",
			"anthropic/claude-sonnet-4-5",
			"--api-key",
			"synthetic",
			"-e",
			resolve(repoRoot, "packages/subagents/src/index.ts"),
			"--subagents-workflow-file=flow.js",
		],
		{
			cwd: root,
			env: { ...process.env, HOME: root, XDG_STATE_HOME: join(root, "state") },
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		stdout += String(chunk);
	});
	child.stderr.on("data", (chunk) => {
		stderr += String(chunk);
	});
	try {
		await new Promise<void>((resolveDone, reject) => {
			const timeout = setTimeout(() => reject(new Error(`workflow output timeout: ${stdout}\n${stderr}`)), 12_000);
			const check = () => {
				if (stdout.includes('"customType":"subagents:workflow"')) {
					clearTimeout(timeout);
					resolveDone();
				}
			};
			child.stdout.on("data", check);
			child.once("exit", (code) => {
				clearTimeout(timeout);
				reject(new Error(`CLI exited ${code}: ${stdout}\n${stderr}`));
			});
		});
		expect(stdout).toContain("Running workflow synthetic-flow");
		expect(stdout).toContain('"status":"completed"');
		// Core does not create a session file before the first assistant message.
		expect(existsSync(sessionDir)).toBe(false);
	} finally {
		child.stdin.end();
		if (child.exitCode === null && child.signalCode === null) {
			const closed = once(child, "close");
			child.kill();
			await closed;
		}
	}
});
