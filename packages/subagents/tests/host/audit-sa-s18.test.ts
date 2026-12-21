import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { sandboxAgentDir } from "@nredd/pi-test-lib/sandbox";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import subagents from "../../src/index.ts";

test("subagents S18: session_start model-scope warning is a transient notify toast (not persisted, not in next request)", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("sa-more-s18-", onTestFinished);
	const cwd = join(root, "repo");
	mkdirSync(cwd, { recursive: true });
	const sandbox = sandboxAgentDir();
	onTestFinished(() => sandbox.restore());
	const agentsDir = join(sandbox.dir, "agents");
	mkdirSync(agentsDir, { recursive: true });
	writeFileSync(
		join(sandbox.dir, "subagents.json"),
		JSON.stringify({ modelResolution: { onUnmapped: "error", onUnavailable: "error" } }),
	);
	writeFileSync(
		join(agentsDir, "broken-probe.md"),
		"---\nname: broken-probe\ndescription: synthetic broken model probe\nmodel: '@absent'\n---\nSynthetic probe body.\n",
	);
	const manager = SessionManager.create(cwd, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd,
		agentSandbox: sandbox,
		columns: 140,
		rows: 60,
		sessionManager: manager,
		extensionFactories: [(pi) => subagents(pi)],
	});
	const requests: string[] = [];
	try {
		const initialScreen = host.viewport().join("\n");
		expect(initialScreen).toContain("Model configuration for broken-probe");

		host.harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("AFTER_SCOPE_WARN");
			},
		]);
		await host.submit("hello-after-scope");
		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).not.toContain("Model configuration for broken-probe");
		expect(requests[0]).not.toContain("Model configuration for broken-probe");
	} finally {
		await host.dispose();
	}
}, 15_000);
