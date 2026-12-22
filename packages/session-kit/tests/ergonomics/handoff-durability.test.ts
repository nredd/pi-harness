import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import { defaultConfig, FEATURES } from "../../src/config.ts";
import { createSessionKit } from "../../src/index.ts";

/** Assert the session file holds the header and every entry exactly once. */
function expectWrittenOnce(path: string, sessionManager: ExtensionContext["sessionManager"]): void {
	const written = readFileSync(path, "utf8")
		.trim()
		.split("\n")
		.map((line): unknown => JSON.parse(line));
	const entries = [sessionManager.getHeader(), ...sessionManager.getEntries()];
	expect(written).toEqual(JSON.parse(JSON.stringify(entries)));
}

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
		expectWrittenOnce(path, sessionManager);
	});
});

test("An approved handoff survives an exit right after approval", async ({ onTestFinished }) => {
	let root = "";
	let path = "";
	await approveHandoff(onTestFinished, {}, async (host, hostRoot) => {
		root = hostRoot;
		path = host.harness.session.sessionManager.getSessionFile() ?? "";
	});
	const resumed = SessionManager.continueRecent(root, join(root, "sessions"));
	expect(resumed.getSessionFile()).toBe(path);
	expect(JSON.stringify(resumed.buildSessionContext())).toContain("approved-brief");
});

test("A handoff whose session file cannot be written warns and keeps the new session", async ({ onTestFinished }) => {
	// A file where the session directory belongs makes the write fail.
	const beforeApproval = (sessions: string) => {
		rmSync(sessions, { recursive: true, force: true });
		writeFileSync(sessions, "");
	};
	await approveHandoff(onTestFinished, { beforeApproval }, async (host) => {
		const { sessionManager } = host.harness.session;
		const path = sessionManager.getSessionFile();
		if (!path) throw new Error("missing session path");
		expect(existsSync(path)).toBe(false);
		expect(JSON.stringify(sessionManager.buildSessionContext())).toContain("approved-brief");
		await host.settle();
		expect(host.viewport().join("\n")).toContain("handoff is not saved yet");
	});
});

test("A handoff file Pi cannot reopen is removed, so the next turn saves it", async ({ onTestFinished }) => {
	const reopen = vi.spyOn(SessionManager.prototype, "setSessionFile");
	const beforeApproval = () => {
		reopen.mockImplementationOnce(() => {
			throw new Error("reopen failed");
		});
	};
	try {
		await approveHandoff(onTestFinished, { beforeApproval }, async (host) => {
			const { sessionManager } = host.harness.session;
			const path = sessionManager.getSessionFile();
			if (!path) throw new Error("missing session path");
			expect(existsSync(path)).toBe(false);

			host.harness.setResponses([fauxAssistantMessage("next response")]);
			await host.submit("next turn");
			expectWrittenOnce(path, sessionManager);
		});
	} finally {
		reopen.mockRestore();
	}
});
