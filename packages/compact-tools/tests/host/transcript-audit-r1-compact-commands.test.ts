import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { runStockPrint } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import registerCompactTools from "../../src/index.ts";

test("compact-tools commands (show, reload, group, verbosity, thinking, preset, unknown) stay in UI and never enter session or request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-r1-compact-cmds-", onTestFinished);
	const configPath = join(root, "compact-tools.json");
	writeFileSync(configPath, JSON.stringify({ verbosity: "medium", grouping: { enabled: true } }));
	vi.stubEnv("PI_COMPACT_TOOLS_CONFIG", configPath);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [registerCompactTools],
	});
	const outgoing: string[] = [];
	host.harness.setResponses([
		(context) => {
			outgoing.push(JSON.stringify(context));
			return fauxAssistantMessage("synthetic-compact-cmd-answer");
		},
	]);
	try {
		// show
		await host.submit("/compact-tools show");
		expect(host.viewport().join("\n")).toContain("verbosity");
		host.input("\x1b");
		await host.settle();

		// group invalid, off, on
		await host.submit("/compact-tools group bogus");
		expect(host.viewport().join("\n")).toContain("Usage:");
		await host.submit("/compact-tools group off");
		expect(host.viewport().join("\n")).toContain("Grouping disabled");
		await host.submit("/compact-tools group on");
		expect(host.viewport().join("\n")).toContain("Grouping enabled");

		// verbosity invalid, valid, high (native mode hint)
		await host.submit("/compact-tools verbosity bogus");
		expect(host.viewport().join("\n")).toContain("Usage:");
		await host.submit("/compact-tools verbosity low");
		expect(host.viewport().join("\n")).toContain("Verbosity set to low");
		await host.submit("/compact-tools verbosity high");
		expect(host.viewport().join("\n")).toContain("Verbosity set to high");

		// thinking invalid, valid
		await host.submit("/compact-tools thinking bogus");
		expect(host.viewport().join("\n")).toContain("Usage:");
		await host.submit("/compact-tools thinking native");
		expect(host.viewport().join("\n")).toContain("Thinking set to native");

		// preset invalid, valid, unknown command
		await host.submit("/compact-tools preset bogus");
		expect(host.viewport().join("\n")).toContain("Usage:");
		await host.submit("/compact-tools preset quiet");
		expect(host.viewport().join("\n")).toContain("Applied preset: quiet");
		await host.submit("/compact-tools unknown-subcommand");
		expect(host.viewport().join("\n")).toContain("Usage:");

		// reload clean + reload malformed config warning
		await host.submit("/compact-tools reload");
		expect(host.viewport().join("\n")).toContain("Reloaded config:");
		writeFileSync(configPath, "{not-valid-json");
		await host.submit("/compact-tools reload");
		expect(host.viewport().join("\n")).toContain("Reloaded config:");

		// Submit a real turn and verify none of the notifications entered session JSONL or outgoing request
		await host.submit("synthetic-question");
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		const persisted = readFileSync(file, "utf8");
		for (const marker of [
			"Grouping disabled",
			"Verbosity set to",
			"Thinking set to",
			"Applied preset:",
			"Reloaded config:",
		]) {
			expect(persisted).not.toContain(marker);
			expect(outgoing[0]).not.toContain(marker);
		}
		expect(outgoing[0]).toContain("synthetic-question");
	} finally {
		await host.dispose();
		vi.unstubAllEnvs();
	}
}, 30_000);

test("compact-tools config-page opens in TUI, saves edits, reports write failure, and warns in headless mode", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-r1-compact-page-", onTestFinished);
	const configPath = join(root, "compact-tools.json");
	vi.stubEnv("PI_COMPACT_TOOLS_CONFIG", configPath);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [registerCompactTools],
	});
	try {
		// Open config page via empty `/compact-tools`, press Enter to toggle first item & persist, then Escape to close
		const pageDone = host.submit("/compact-tools");
		await vi.waitFor(
			async () => {
				await host.settle();
				expect(host.viewport().join("\n")).toContain("pi-compact-tools · Settings");
			},
			{ timeout: 5_000, interval: 20 },
		);
		host.input("\r");
		await host.settle();
		host.input("\x1b");
		await pageDone;
		expect(readFileSync(configPath, "utf8")).toContain("verbosity");

		// Write failure: point config path to an existing directory so saveConfig throws EISDIR
		const badDir = join(root, "unwritable-dir");
		mkdirSync(badDir);
		vi.stubEnv("PI_COMPACT_TOOLS_CONFIG", badDir);
		const failDone = host.submit("/compact-tools config");
		await vi.waitFor(
			async () => {
				await host.settle();
				expect(host.viewport().join("\n")).toContain("pi-compact-tools · Settings");
			},
			{ timeout: 5_000, interval: 20 },
		);
		host.input("\r");
		await host.settle();
		host.input("\x1b");
		await failDone;
		const view = host.viewport().join("\n");
		expect(view.toLowerCase()).toMatch(/save|eisdir|could not|failed/);
	} finally {
		await host.dispose();
		vi.unstubAllEnvs();
	}
}, 30_000);

test("compact-tools session_start warns on malformed config in TUI and config-page falls back in headless host", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-r1-compact-start-", onTestFinished);
	const badConfig = join(root, "bad-compact-tools.json");
	writeFileSync(badConfig, "{malformed");
	vi.stubEnv("PI_COMPACT_TOOLS_CONFIG", badConfig);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [registerCompactTools],
	});
	let outgoing = "";
	host.harness.setResponses([
		(context) => {
			outgoing = JSON.stringify(context);
			return fauxAssistantMessage("synthetic-after-warning");
		},
	]);
	try {
		await host.settle();
		expect(host.viewport().join("\n")).toContain("pi-compact-tools config:");
		await host.submit("synthetic-turn");
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		expect(readFileSync(file, "utf8")).not.toContain("pi-compact-tools config:");
		expect(outgoing).not.toContain("pi-compact-tools config:");
	} finally {
		await host.dispose();
	}

	// Headless host: custom() returns undefined without calling factory -> notifies unsupported
	const notifications: string[] = [];
	const headless = await createHarness({
		cwd: root,
		extensionFactories: [registerCompactTools],
	});
	try {
		const cmd = headless.session.extensionRunner.getCommand("compact-tools");
		if (!cmd) throw new Error("Missing compact-tools command");
		const ctx = headless.session.extensionRunner.createCommandContext();
		const recording = {
			...ctx,
			// A host with a notification UI; without one the command writes to stderr.
			hasUI: true,
			ui: {
				...ctx.ui,
				notify: (msg: string) => notifications.push(msg),
				custom: (async () => undefined) as never,
			},
		};
		await cmd.handler("config", recording);
		expect(notifications.some((n) => n.includes("settings page is unsupported in this mode"))).toBe(true);
		await cmd.handler("show", recording);
		expect(notifications.at(-1)).toContain("pi-compact-tools · grouping");
	} finally {
		headless.cleanup();
		vi.unstubAllEnvs();
	}
}, 30_000);

test.each(["text", "json"] as const)("compact-tools answers on stderr in %s mode", async (mode) => {
	const harness = await createHarness({ extensionFactories: [registerCompactTools] });
	try {
		const messages = ["/compact-tools show", "/compact-tools group bogus"];
		const { exitCode, stdout, stderr } = await runStockPrint(harness, { mode, messages });
		expect(exitCode).toBe(0);
		expect(stderr).toContain("verbosity");
		expect(stderr).toContain("Usage:");
		expect(stdout).not.toContain("Usage:");
	} finally {
		harness.cleanup();
	}
});
