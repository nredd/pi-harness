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

test("malformed kit config shows in a widget without adding the diagnostic to the session or request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k4-config-", onTestFinished);
	writeFileSync(join(root, "pi-session-kit.json"), "{synthetic-invalid");
	const manager = SessionManager.create(root, join(root, "sessions"));
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createSessionKit({ agentDir: root })],
	});
	try {
		expect(errors.mock.calls.some((call) => String(call[0]).includes("is not valid JSON"))).toBe(true);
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
		errors.mockRestore();
	}
});

test("reload under a live TUI replaces the widget without stderr, and a fixed config clears it", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("kit-config-widget-", onTestFinished);
	const path = join(root, "pi-session-kit.json");
	writeFileSync(path, "{synthetic-invalid");
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	const raw = Object.getOwnPropertyDescriptor(process.stdin, "isRaw");
	const host = await createInteractiveHarness({
		cwd: root,
		allowNewSession: true,
		extensionFactories: [createSessionKit({ agentDir: root })],
	});
	try {
		expect(errors).toHaveBeenCalledTimes(1);
		Object.defineProperty(process.stdin, "isRaw", { configurable: true, value: true });
		host.input("/reload");
		host.input("\r");
		await host.settle();
		expect(screenText(host).split("is not valid JSON")).toHaveLength(2);
		host.input("/new");
		host.input("\r");
		await host.settle();
		expect(screenText(host).split("is not valid JSON")).toHaveLength(2);
		expect(errors).toHaveBeenCalledTimes(1);
		writeFileSync(path, "{}");
		host.input("/reload");
		host.input("\r");
		await host.settle();
		expect(screenText(host)).not.toContain("is not valid JSON");
	} finally {
		if (raw) Object.defineProperty(process.stdin, "isRaw", raw);
		else Reflect.deleteProperty(process.stdin, "isRaw");
		await host.dispose();
		errors.mockRestore();
	}
});

test.each([false, true])("a headless session reports malformed config once on stderr (raw stdin: %s)", async (live) => {
	const root = makeTestTempDir("kit-config-print-", onTestFinished);
	writeFileSync(join(root, "pi-session-kit.json"), "{synthetic-invalid");
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	const raw = Object.getOwnPropertyDescriptor(process.stdin, "isRaw");
	Object.defineProperty(process.stdin, "isRaw", { configurable: true, value: live });
	const harness = await createHarness({ cwd: root, extensionFactories: [createSessionKit({ agentDir: root })] });
	try {
		await harness.session.bindExtensions({ mode: "print" });
		expect(errors.mock.calls.filter(([line]) => String(line).includes("is not valid JSON"))).toHaveLength(1);
	} finally {
		if (raw) Object.defineProperty(process.stdin, "isRaw", raw);
		else Reflect.deleteProperty(process.stdin, "isRaw");
		harness.cleanup();
		errors.mockRestore();
	}
});
