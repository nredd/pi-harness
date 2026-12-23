import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, onTestFinished, test, vi } from "vitest";
import { createSessionKit } from "../../../src/index.ts";

/** One line with single spaces: the config path is long enough to wrap the warning anywhere. */
const screenText = (host: { viewport(): string[] }) => host.viewport().join(" ").replace(/\s+/g, " ");

function captureConfigErrors() {
	const spy = vi.spyOn(console, "error").mockImplementation(() => {});
	onTestFinished(() => {
		spy.mockRestore();
	});
	return () => spy.mock.calls.filter(([line]) => String(line).includes("is not valid JSON"));
}

test("malformed kit config shows in a widget without adding the diagnostic to the session or request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k4-config-", onTestFinished);
	writeFileSync(join(root, "pi-session-kit.json"), "{synthetic-invalid");
	const manager = SessionManager.create(root, join(root, "sessions"));
	const errors = captureConfigErrors();
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createSessionKit({ agentDir: root })],
	});
	try {
		expect(errors()).toHaveLength(1);
		let request = "";
		host.harness.setResponses([
			(context) => {
				request = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
		await host.submit("synthetic-question");
		expect(screenText(host).split("is not valid JSON")).toHaveLength(2);
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		expect(readFileSync(file, "utf8")).not.toContain("is not valid JSON");
		expect(request).not.toContain("is not valid JSON");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).not.toContain("is not valid JSON");
	} finally {
		await host.dispose();
	}
});

test("the stock TUI replaces the warning widget on reload and new session, then clears it when fixed", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("kit-config-widget-", onTestFinished);
	const path = join(root, "pi-session-kit.json");
	writeFileSync(path, "{synthetic-invalid");
	const errors = captureConfigErrors();
	const host = await createInteractiveHarness({
		cwd: root,
		allowNewSession: true,
		extensionFactories: [createSessionKit({ agentDir: root })],
	});
	onTestFinished(() => host.dispose());
	expect(errors()).toHaveLength(1);
	for (const command of ["/reload", "/new"]) {
		host.input(command);
		host.input("\r");
		await host.settle();
		expect(screenText(host).split("is not valid JSON")).toHaveLength(2);
	}
	writeFileSync(path, "{}");
	host.input("/reload");
	host.input("\r");
	await host.settle();
	expect(screenText(host)).not.toContain("is not valid JSON");
});

test("a headless SDK caller sees malformed config on stderr even before binding a session", async (ctx) => {
	const root = makeTestTempDir("kit-config-print-", ctx.onTestFinished);
	writeFileSync(join(root, "pi-session-kit.json"), "{synthetic-invalid");
	const errors = captureConfigErrors();
	const harness = await createHarness({ cwd: root, extensionFactories: [createSessionKit({ agentDir: root })] });
	ctx.onTestFinished(() => harness.cleanup());
	expect(errors()).toHaveLength(1);
	await harness.session.bindExtensions({ mode: "print" });
	expect(errors()).toHaveLength(1);
});
