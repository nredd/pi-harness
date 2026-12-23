import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { sandboxAgentDir } from "@nredd/pi-test-lib/sandbox";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";

test("real web empty search diagnostics stay out of the next request", async ({ onTestFinished }) => {
	const sandbox = sandboxAgentDir();
	vi.stubEnv("PI_ALLOW_BROWSER_COOKIES", "0");
	vi.stubEnv("FEYNMAN_ALLOW_BROWSER_COOKIES", "0");
	onTestFinished(() => {
		vi.unstubAllEnvs();
		sandbox.restore();
	});
	writeFileSync(join(sandbox.dir, "web-search.json"), "{}\n");
	// Load via runtime URL so test-lib's stricter tsconfig does not typecheck web-access/src
	// (which has its own tsconfig with noUncheckedIndexedAccess: false and module: NodeNext).
	const webAccessEntry = new URL("../../src/index.ts", import.meta.url).href;
	const { default: webAccess } = (await import(webAccessEntry)) as { default: ExtensionFactory };
	const root = makeTestTempDir("transcript-audit-pw-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		allowedToolNames: ["get_search_content"],
		extensionFactories: [webAccess],
	});
	try {
		await host.submit("/search");
		expect(host.viewport().join("\n")).toContain("No stored search results");
		await host.submit("/search");
		await host.submit("/curator invalid-synthetic-option");
		expect(host.viewport().join("\n")).toContain("Unknown option: invalid-synthetic-option");
		await host.submit("/curator off");
		expect(host.viewport().join("\n")).toContain("Curator disabled");
		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
		await host.submit("synthetic-question");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		const persisted = readFileSync(file, "utf8");
		expect(persisted).not.toContain("curator-config");
		expect(persisted).not.toContain("Curator disabled");
		expect(outgoing).not.toContain("Curator disabled");
		for (const diagnostic of ["No stored search results", "invalid-synthetic-option"]) {
			expect(persisted).not.toContain(diagnostic);
			expect(outgoing).not.toContain(diagnostic);
		}
		host.resize(100, 30);
		await host.settle();
		expect(host.viewport().join("\n")).toContain("synthetic-answer");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).not.toContain("No stored search results");
		let accountRequest = "";
		host.harness.setResponses([
			(context) => {
				accountRequest = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-account-answer");
			},
		]);
		await host.submit("/google-account");
		expect(host.viewport().join("\n")).toContain("Google account (inspector unavailable)");
		expect(host.viewport().join("\n")).toContain("browser cookie access is disabled");
		host.input("\x1b");
		await host.settle();
		expect(host.viewport().join("\n")).not.toContain("browser cookie access is disabled");
		expect(accountRequest).toBe("");
		expect(readFileSync(file, "utf8")).not.toContain("google-account");
		let retrievalRequest = "";
		host.harness.setResponses([
			toolCall("get_search_content", { responseId: "synthetic-missing-response" }),
			(context) => {
				retrievalRequest = JSON.stringify(context);
				return fauxAssistantMessage("synthetic retrieval answer");
			},
		]);
		await host.submit("retrieve the synthetic missing result");
		expect(host.viewport().join("\n")).toContain("Not found");
		expect(readFileSync(file, "utf8")).toContain("synthetic-missing-response");
		expect(retrievalRequest).toContain("synthetic-missing-response");
		const started = deferred<void>();
		const release = deferred<void>();
		let streamingRequest = "";
		host.harness.setResponses([
			(context) => {
				streamingRequest = JSON.stringify(context);
				started.resolve();
				return release.promise.then(() => fauxAssistantMessage("synthetic streaming answer"));
			},
		]);
		const streaming = host.submit("synthetic streaming question");
		try {
			await started.promise;
			await host.harness.session.prompt("/curator on");
		} finally {
			release.resolve();
		}
		await streaming;
		expect(streamingRequest).not.toContain("Curator enabled");
		expect(readFileSync(file, "utf8")).not.toContain("Curator enabled");
		expect(host.viewport().join("\n")).toContain("Curator enabled");
		let afterStreaming = "";
		host.harness.setResponses([
			(context) => {
				afterStreaming = JSON.stringify(context);
				return fauxAssistantMessage("synthetic post-stream answer");
			},
		]);
		await host.submit("synthetic post-stream question");
		expect(afterStreaming).not.toContain("Curator enabled");
		await host.harness.session.reload();
		expect(JSON.stringify(manager.getBranch())).not.toContain("Curator enabled");
	} finally {
		await host.dispose();
	}
});
