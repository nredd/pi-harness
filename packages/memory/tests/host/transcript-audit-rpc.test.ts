import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, expect, test, vi } from "vitest";
import memory from "../../src/index.ts";

afterEach(() => {
	vi.unstubAllEnvs();
});

const notify = (needle: string) => (o: { lines: Record<string, unknown>[] }) =>
	o.lines.some((line) => line.method === "notify" && String(line.message).includes(needle));
const end = (o: { lines: Record<string, unknown>[] }) => o.lines.some((line) => line.type === "agent_end");

test("memory report is an RPC notify, absent from session and next request", async ({ onTestFinished }) => {
	const root = makeTestTempDir("rpc-memory-", onTestFinished);
	vi.stubEnv("HOME", root);
	vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
	vi.stubEnv("PI_MEMORY_NO_SEARCH", "1");
	const manager = SessionManager.create(root, join(root, "sessions"));
	const harness = await createHarness({ cwd: root, sessionManager: manager, extensionFactories: [memory] });
	let request = "";
	harness.setResponses([
		(context) => {
			request = JSON.stringify(context);
			return fauxAssistantMessage("rpc followup");
		},
	]);
	try {
		const output = await runStockRpc(harness, [
			{ message: "/memory", settled: notify("pi-memory journal: writer=") },
			{ message: "next synthetic request", settled: end },
		]);
		expect(
			output.lines.some(
				(line) =>
					line.type === "extension_ui_request" &&
					line.method === "notify" &&
					String(line.message).includes("pi-memory journal: writer="),
			),
		).toBe(true);
		expect(readFileSync(manager.getSessionFile() as string, "utf8")).not.toContain("pi-memory journal: writer=");
		expect(request).not.toContain("pi-memory journal: writer=");
		expect(request).toContain("next synthetic request");
	} finally {
		harness.cleanup();
	}
});
