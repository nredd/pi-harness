import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { defaultConfig, FEATURES } from "../../src/config.ts";
import { createSessionKit } from "../../src/index.ts";

/** Run an approved `/handoff` in a real interactive host, then hand the host to `check`. */
async function approveHandoff(
	onTestFinished: Parameters<typeof makeTestTempDir>[1],
	options: { beforeApproval?: (sessions: string) => void },
	check: (host: Awaited<ReturnType<typeof createInteractiveHarness>>, root: string) => Promise<void>,
): Promise<void> {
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
		options.beforeApproval?.(join(root, "sessions"));
		host.input("\r");
		await command;
		await check(host, root);
	} finally {
		await host.dispose();
	}
}

test("An approved handoff is resumable before the next turn and gains no message", async ({ onTestFinished }) => {
	await approveHandoff(onTestFinished, {}, async (host, root) => {
		const { sessionManager } = host.harness.session;
		const path = sessionManager.getSessionFile();
		if (!path) throw new Error("missing session path");
		const resumed = SessionManager.continueRecent(root, join(root, "sessions"));
		expect(resumed.getSessionFile()).toBe(path);
		expect(resumed.getSessionId()).toBe(sessionManager.getSessionId());
		expect(resumed.getHeader()?.parentSession).toBeDefined();
		expect(resumed.getEntries()).toEqual(sessionManager.getEntries());
		expect(resumed.getEntries().filter((entry) => entry.type === "message" && entry.message.role !== "system")).toEqual(
			[],
		);
		expect(JSON.stringify(resumed.buildSessionContext())).toContain("approved-brief");

		host.harness.setResponses([fauxAssistantMessage("next response")]);
		await host.submit("next turn");
		// Pi appends to the file it did not create: every entry appears once.
		const written = readFileSync(path, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string });
		expect(written.slice(1)).toEqual(JSON.parse(JSON.stringify(sessionManager.getEntries())));
		expect(written.filter((entry) => entry.type === "session")).toHaveLength(1);
	});
});

test("A handoff whose session file cannot be written warns and keeps the new session", async ({ onTestFinished }) => {
	// A file where the session directory belongs makes the write fail.
	const beforeApproval = (sessions: string) => {
		rmSync(sessions, { recursive: true, force: true });
		writeFileSync(sessions, "");
	};
	await approveHandoff(onTestFinished, { beforeApproval }, async (host) => {
		const { sessionManager } = host.harness.session;
		expect(existsSync(sessionManager.getSessionFile() as string)).toBe(false);
		expect(JSON.stringify(sessionManager.buildSessionContext())).toContain("approved-brief");
		await host.settle();
		expect(host.viewport().join("\n")).toContain("handoff is not saved until the next turn");
	});
});
