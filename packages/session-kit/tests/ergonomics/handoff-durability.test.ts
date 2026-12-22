import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { defaultConfig, FEATURES } from "../../src/config.ts";
import { createSessionKit } from "../../src/index.ts";

test("known upstream-gated limitation: approved handoff is not resumable until the next turn", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("handoff-durable-", onTestFinished);
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "ergonomics";
	let mounted: (() => void) | undefined;
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: SessionManager.create(root, join(root, "sessions")),
		allowNewSession: true,
		extensionFactories: [
			createSessionKit({ config, agentDir: root }),
			(pi) => {
				pi.on("session_start", (_event, ctx) => {
					const custom = ctx.ui.custom.bind(ctx.ui);
					ctx.ui.custom = (factory, options) =>
						custom((...args) => {
							const component = factory(...args);
							mounted?.();
							return component;
						}, options);
				});
			},
		],
	});
	try {
		host.harness.setResponses([fauxAssistantMessage("before")]);
		await host.submit("source");
		host.harness.setResponses([fauxAssistantMessage("approved-brief")]);
		const ready = new Promise<void>((resolve) => {
			mounted = resolve;
		});
		const command = host.harness.session.prompt("/handoff focus");
		await ready;
		await host.settle();
		host.input("\r");
		await command;
		const path = host.harness.session.sessionManager.getSessionFile();
		if (!path) throw new Error("missing session path");
		// A crash here leaves no new session to resume: stock Pi has not flushed its custom entry yet.
		expect(existsSync(path)).toBe(false);
		const resumed = SessionManager.continueRecent(root, join(root, "sessions"));
		expect(resumed.getSessionFile()).not.toBe(path);
		expect(JSON.stringify(resumed.buildSessionContext())).not.toContain("approved-brief");

		host.harness.setResponses([fauxAssistantMessage("next response")]);
		await host.submit("next turn");
		expect(existsSync(path)).toBe(true);
		expect(readFileSync(path, "utf8")).toContain("approved-brief");
		expect(JSON.stringify(SessionManager.open(path).buildSessionContext())).toContain("approved-brief");
	} finally {
		await host.dispose();
	}
});
