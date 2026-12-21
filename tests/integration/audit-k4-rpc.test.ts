import { spawn } from "node:child_process";
import { once } from "node:events";
import { readdirSync, readFileSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { build } from "esbuild";
import { expect, test } from "vitest";

const repoRoot = resolve(import.meta.dirname, "../..");

test("RPC delivers a goal error as a UI event but not in the next model request", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k4-rpc-", onTestFinished);
	const outgoing = join(root, "outgoing.json");
	const extension = resolve(repoRoot, "packages/session-kit/src/index.ts");
	const config = resolve(repoRoot, "packages/session-kit/src/config.ts");
	const harness = resolve(repoRoot, "packages/test-lib/src/harness.ts");
	const program = `
import { writeFileSync } from "node:fs";
import { SessionManager, runRpcMode } from "@earendil-works/pi-coding-agent";
import { createSessionKit } from ${JSON.stringify(extension)};
import { defaultConfig, FEATURES } from ${JSON.stringify(config)};
import { createHarness, fauxAssistantMessage } from ${JSON.stringify(harness)};
const root = ${JSON.stringify(root)};
const config = defaultConfig();
for (const feature of FEATURES) config.features[feature] = feature === "goal";
const sessionManager = SessionManager.create(root, root + "/sessions");
const harness = await createHarness({ cwd: root, sessionManager, extensionFactories: [createSessionKit({config, agentDir: root})] });
harness.setResponses([(context) => { writeFileSync(${JSON.stringify(outgoing)}, JSON.stringify(context)); return fauxAssistantMessage("synthetic-answer"); }]);
await runRpcMode({ session: harness.session, setRebindSession() {}, takeUnreportedDiagnostics: () => [], dispose: async () => harness.cleanup() });
`;
	const probe = join(root, "rpc-probe.mjs");
	symlinkSync(join(repoRoot, "node_modules"), join(root, "node_modules"), "dir");
	await build({
		stdin: { contents: program, resolveDir: repoRoot, loader: "ts" },
		outfile: probe,
		bundle: true,
		platform: "node",
		format: "esm",
		packages: "external",
		plugins: [
			{
				name: "workspace-src",
				setup(b) {
					b.onResolve({ filter: /^@nredd\/pi-resource-sampler$/ }, () => ({
						path: resolve(repoRoot, "packages/resource-sampler/src/index.ts"),
					}));
				},
			},
		],
		logLevel: "silent",
	});
	const child = spawn(process.execPath, [probe], { cwd: repoRoot, stdio: ["pipe", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (data: string) => {
		stderr += data;
	});
	try {
		const finished = new Promise<void>((resolveFinished, reject) => {
			const timer = setTimeout(() => reject(new Error(`RPC probe timed out: ${stderr}`)), 15_000);
			let sentNext = false;
			child.stdout.on("data", (data: string) => {
				stdout += data;
				if (!sentNext && stdout.includes('"command":"prompt"') && stdout.includes("no goal to resume")) {
					sentNext = true;
					child.stdin.write(`${JSON.stringify({ id: "next", type: "prompt", message: "synthetic-question" })}\n`);
				}
				if (sentNext && stdout.includes('"type":"agent_end"')) {
					clearTimeout(timer);
					resolveFinished();
				}
			});
			child.once("error", reject);
			child.once("exit", (code) => {
				clearTimeout(timer);
				if (code !== 0) reject(new Error(`RPC child exited ${code}: ${stderr}`));
			});
		});
		child.stdin.write(`${JSON.stringify({ id: "first", type: "prompt", message: "/goal resume" })}\n`);
		await finished;
		expect(stdout).toContain('"method":"notify"');
		expect(stdout).toContain("no goal to resume");
		expect(readFileSync(outgoing, "utf8")).not.toContain("no goal to resume");
		const files = readdirSync(join(root, "sessions")).filter((file) => file.endsWith(".jsonl"));
		expect(files).toHaveLength(1);
		const file = files[0];
		if (!file) throw new Error("session file missing");
		expect(readFileSync(join(root, "sessions", file), "utf8")).not.toContain("no goal to resume");
	} finally {
		child.stdin.end();
		if (child.exitCode === null && child.signalCode === null) {
			const closed = once(child, "close");
			child.kill();
			await closed;
		}
	}
});
