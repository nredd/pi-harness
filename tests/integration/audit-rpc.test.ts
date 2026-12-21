import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, expect, test, vi } from "vitest";
import memory from "../../packages/memory/src/index.ts";
import planMode from "../../packages/plan-mode/src/plan-mode.ts";
import { defaultConfig, FEATURES } from "../../packages/session-kit/src/config.ts";
import { createSessionKit } from "../../packages/session-kit/src/index.ts";
import { GoalStack } from "../../packages/session-kit/tests/host/goal-support.ts";

afterEach(() => {
	vi.unstubAllEnvs();
});

const notify = (needle: string) => (o: { lines: Record<string, unknown>[] }) =>
	o.lines.some((line) => line.method === "notify" && String(line.message).includes(needle));
const end = (o: { lines: Record<string, unknown>[] }) => o.lines.some((line) => line.type === "agent_end");

async function report(root: string, extensions: ExtensionFactory[], command: string, needle: string) {
	const manager = SessionManager.create(root, join(root, "sessions"));
	const harness = await createHarness({ cwd: root, sessionManager: manager, extensionFactories: extensions });
	let request = "";
	harness.setResponses([
		(context) => {
			request = JSON.stringify(context);
			return fauxAssistantMessage("rpc followup");
		},
	]);
	try {
		const output = await runStockRpc(harness, [
			{ message: command, settled: notify(needle) },
			{ message: "next synthetic request", settled: end },
		]);
		expect(
			output.lines.some(
				(line) =>
					line.type === "extension_ui_request" && line.method === "notify" && String(line.message).includes(needle),
			),
		).toBe(true);
		expect(readFileSync(manager.getSessionFile() as string, "utf8")).not.toContain(needle);
		expect(request).not.toContain(needle);
		expect(request).toContain("next synthetic request");
	} finally {
		harness.cleanup();
	}
}

test("goal pause error is an RPC notify, absent from session and next request", async ({ onTestFinished }) => {
	const root = makeTestTempDir("rpc-goal-", onTestFinished);
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "goal";
	await report(root, [createSessionKit({ config, agentDir: root })], "/goal pause", "no active goal to pause");
});

test("memory report is an RPC notify, absent from session and next request", async ({ onTestFinished }) => {
	const root = makeTestTempDir("rpc-memory-", onTestFinished);
	vi.stubEnv("HOME", root);
	vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
	vi.stubEnv("PI_MEMORY_NO_SEARCH", "1");
	await report(root, [memory], "/memory", "pi-memory journal: writer=");
});

test("roster is an RPC notify, absent from session and next request", async () => {
	const stack = await GoalStack.create();
	try {
		stack.registerPhysical([{ provider: "kid", id: "child" }]);
		const root = join(stack.home.root, "repo");
		await report(
			root,
			[await stack.subagents(), stack.router([{ provider: "kid", id: "child" }])],
			"/agents roster",
			'"handle":"parent"',
		);
	} finally {
		await stack.cleanup();
	}
});

test("plan proposal through RPC is emitted, persisted and carried into the next request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("rpc-plan-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		allowedToolNames: ["plan_mode_question", "plan_mode_complete"],
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) })],
	});
	let request = "";
	try {
		await harness.session.prompt("/plan start");
		harness.setResponses([toolCall("plan_mode_complete", { plan: "# Synthetic RPC plan\n\n- Inspect the result." })]);
		await harness.session.prompt("draft a synthetic plan");
		harness.setResponses([
			(context) => {
				request = JSON.stringify(context);
				return fauxAssistantMessage("rpc followup");
			},
		]);
		const output = await runStockRpc(harness, [
			{ message: "/plan show", settled: (o) => o.stdout.includes("proposed-plan") },
			{ message: "synthetic followup", settled: end },
		]);
		expect(output.stdout).toContain("proposed-plan");
		expect(output.stdout).toContain("Synthetic RPC plan");
		const session = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(session).toContain('"customType":"proposed-plan"');
		expect(session).toContain("Synthetic RPC plan");
		expect(request).toContain("**Proposed Plan**");
		expect(request).toContain("Synthetic RPC plan");
	} finally {
		harness.cleanup();
	}
});
