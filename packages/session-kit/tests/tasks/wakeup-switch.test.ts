import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, it, vi } from "vitest";
import { defaultConfig, FEATURES } from "../../src/config.ts";
import { WAKEUP_ENQUEUE_EVENT } from "../../src/contracts.ts";
import { createSessionKit } from "../../src/index.ts";

it("reports an accepted wakeup lost during a real session switch", async ({ onTestFinished }) => {
	const root = makeTestTempDir("wakeup-switch-", onTestFinished);
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "tasks" || feature === "inspector";
	let accepted = false;
	let replacementId = "";
	let diagnosticsAtReplacement = 0;
	const bodies: string[] = [];
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	const clock = new FakeClock();
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: SessionManager.create(root, join(root, "sessions")),
		allowNewSession: true,
		extensionFactories: [
			createSessionKit({ config, clock, agentDir: root }),
			(pi) => {
				pi.events.on("pi-harness:inspector:v1:open", (payload) => {
					bodies.push((payload as { body: string }).body);
				});
				pi.on("session_before_switch", (_event, ctx) => {
					pi.events.emit(WAKEUP_ENQUEUE_EVENT, {
						notice: {
							version: 1,
							sessionId: ctx.sessionManager.getSessionId(),
							senderId: "cmd-real",
							kind: "command",
							timestamp: Date.now(),
							content: "accepted-before-switch",
						},
						handled: () => {
							accepted = true;
						},
					});
				});
				pi.registerCommand("test-switch", {
					description: "switch",
					handler: async (_args, ctx) => {
						await ctx.newSession({
							withSession: async (replacement) => {
								replacementId = replacement.sessionManager.getSessionId();
								diagnosticsAtReplacement = bodies.length;
								await replacement.sendMessage(
									{ customType: "test:replacement", content: "replacement-context-marker", display: false },
									{ triggerTurn: false },
								);
							},
						});
					},
				});
			},
		],
	});
	try {
		host.harness.setResponses([fauxAssistantMessage("source")]);
		await host.submit("source");
		const oldSessionId = host.harness.session.sessionManager.getSessionId();
		const oldPath = host.harness.session.sessionManager.getSessionFile();
		if (!oldPath) throw new Error("missing old session file");
		await host.harness.session.prompt("/test-switch");
		clock.advance(1000);
		expect(accepted).toBe(true);
		const oldEntries = JSON.stringify(SessionManager.open(oldPath).getEntries());
		const newEntries = JSON.stringify(host.harness.session.sessionManager.getEntries());
		expect(oldEntries + newEntries).not.toContain("accepted-before-switch");
		expect(oldEntries).not.toContain("replacement-context-marker");
		expect(newEntries).toContain("replacement-context-marker");
		expect(replacementId).not.toBe("");
		expect(replacementId).not.toBe(oldSessionId);
		expect(diagnosticsAtReplacement).toBe(0);
		expect(bodies).toHaveLength(0);
		expect(stderr.mock.calls.flat().join("")).toContain("accepted-before-switch");
	} finally {
		await host.dispose();
		stderr.mockRestore();
	}
});
