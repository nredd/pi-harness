import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";

// Load via runtime URL so test-lib's stricter tsconfig does not typecheck deferred-context-engine/src
// (which has its own tsconfig with noUncheckedIndexedAccess: false and lib: ["ES2023"]).
const deferredEntry = new URL("../../src/index.ts", import.meta.url).href;

test("deferred status and parse warning are UI output, not session messages", async ({ onTestFinished }) => {
	const { default: registerDeferred } = (await import(deferredEntry)) as { default: ExtensionFactory };
	const root = makeTestTempDir("audit-r1-deferred-", onTestFinished);
	const configPath = join(root, "deferred-tools.json");
	writeFileSync(configPath, "{synthetic-malformed");
	vi.stubEnv("PI_DEFERRED_TOOLS_CONFIG", configPath);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [registerDeferred],
	});
	let outgoing = "";
	host.harness.setResponses([
		(context) => {
			outgoing = JSON.stringify(context);
			return fauxAssistantMessage("synthetic-answer");
		},
	]);
	try {
		await host.submit("/deferred blocked");
		expect(host.viewport().join("\n")).toContain("no blocked tools");
		await host.submit("/deferred reload");
		expect(host.viewport().join("\n")).toContain("Invalid deferred-tools config");
		await host.submit("synthetic-question");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		const sessionText = readFileSync(file, "utf8");
		expect(sessionText).not.toContain("no blocked tools");
		expect(sessionText).not.toContain("Invalid deferred-tools config");
		expect(sessionText).not.toContain("synthetic-malformed");
		expect(outgoing).not.toContain("no blocked tools");
		expect(outgoing).not.toContain("Invalid deferred-tools config");
		expect(outgoing).not.toContain("synthetic-malformed");
		host.resize(100, 30);
		await host.settle();
		expect(host.viewport().join("\n")).toContain("synthetic-answer");
		await host.harness.session.reload();
		const reloaded = JSON.stringify(host.harness.session.messages);
		expect(reloaded).not.toContain("no blocked tools");
		expect(reloaded).not.toContain("Invalid deferred-tools config");
		expect(reloaded).not.toContain("synthetic-malformed");
	} finally {
		await host.dispose();
		vi.unstubAllEnvs();
	}
}, 30000);
