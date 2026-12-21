import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";

test("stock TUI separates synthetic notifications, visible and hidden custom messages", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-audit-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			(pi) => {
				pi.registerCommand("audit-fixture", {
					description: "Emit synthetic audit messages",
					handler: async (_args, ctx) => {
						ctx.ui.notify("synthetic-notification", "info");
						pi.sendMessage(
							{ customType: "audit-visible", content: "synthetic-visible", display: true },
							{ triggerTurn: false },
						);
						pi.sendMessage(
							{ customType: "audit-hidden", content: "synthetic-hidden", display: false },
							{ triggerTurn: false },
						);
					},
				});
			},
		],
	});
	try {
		await host.submit("/audit-fixture");
		const screen = host.viewport().join("\n");
		expect(screen).toContain("synthetic-visible");
		expect(screen).toContain("synthetic-notification");
		expect(screen).not.toContain("synthetic-hidden");
		const file = manager.getSessionFile();
		expect(file).toBeDefined();
		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
		await host.submit("synthetic-question");
		expect(outgoing).toContain("synthetic-visible");
		expect(outgoing).toContain("synthetic-hidden");
		expect(outgoing).not.toContain("synthetic-notification");
		const persisted = readFileSync(file as string, "utf8");
		expect(persisted).toContain("synthetic-visible");
		expect(persisted).toContain("synthetic-hidden");
		expect(persisted).not.toContain("synthetic-notification");
		host.resize(100, 30);
		await host.settle();
		expect(host.viewport().join("\n")).toContain("synthetic-answer");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).toContain("synthetic-hidden");
	} finally {
		await host.dispose();
	}
});
