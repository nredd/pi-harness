import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { fauxAssistantMessage } from "../src/harness.ts";
import { createInteractiveHarness } from "../src/interactive.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";

// Load via runtime URL so test-lib's stricter tsconfig does not typecheck deferred-context-engine/src
// (which has its own tsconfig with noUncheckedIndexedAccess: false and lib: ["ES2023"]).
const deferredEntry = new URL("../../deferred-context-engine/src/index.ts", import.meta.url).href;

test("deferred status and parse warning are UI output, not session messages", async ({ onTestFinished }) => {
	const { default: registerDeferred } = (await import(deferredEntry)) as { default: ExtensionFactory };
	const root = makeTestTempDir("audit-r1-deferred-", onTestFinished);
	vi.stubEnv("PI_DEFERRED_TOOLS_CONFIG", join(root, "deferred-tools.json"));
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
		await host.submit("/deferred blocked");
		await host.submit("synthetic-question");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		expect(readFileSync(file, "utf8")).not.toContain("no blocked tools");
		expect(outgoing).not.toContain("no blocked tools");
		host.resize(100, 30);
		await host.settle();
		expect(host.viewport().join("\n")).toContain("synthetic-answer");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).not.toContain("no blocked tools");
	} finally {
		await host.dispose();
		vi.unstubAllEnvs();
	}
}, 30000);
