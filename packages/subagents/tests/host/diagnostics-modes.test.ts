/**
 * Real-host regression tests for mode-aware diagnostics (settings.ts:708 et al.):
 * - TUI (`mode: "tui"`, `hasUI: true`): buffered startup diagnostics flush to a widget,
 *   never raw stderr/console.warn, never session JSONL or model requests.
 * - RPC (`mode: "rpc"`, `hasUI: true`): buffered startup diagnostics flush to RPC `ui.notify`,
 *   never raw stderr/console.warn, never session JSONL or model requests.
 * - Headless (`mode: "print"` / `"json"`, `hasUI: false`): startup diagnostics write to
 *   `process.stderr.write`, never stdout, never session JSONL or model requests.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, type Harness } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { sandboxAgentDir } from "@nredd/pi-test-lib/sandbox";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { attachDiagnosticContext, emitDiagnostic, resetDiagnostics } from "../../src/diagnostics.ts";
import { isolateStackHome, loadExtension, packageDir, startStack } from "./support.ts";

function fakeUi(notifications: Array<{ message: string; level?: string }>, widgets: string[][]): ExtensionUIContext {
	return {
		notify(message: string, level?: string) {
			notifications.push({ message, level });
		},
		setStatus() {},
		setWidget(_key: string, lines: string[]) {
			widgets.push(lines);
		},
	} as unknown as ExtensionUIContext;
}

describe("mode-aware diagnostics on the real host", () => {
	let harness: Harness | undefined;
	let home: ReturnType<typeof isolateStackHome> | undefined;

	afterEach(async () => {
		vi.restoreAllMocks();
		if (harness) {
			await harness.session.dispose();
			harness.cleanup();
			harness = undefined;
		}
		if (home) {
			home.cleanup();
			home = undefined;
		}
	});

	it.each([
		["subagents", "session-kit"],
		["session-kit", "subagents"],
	])("shows both packages' malformed settings at startup and /new (%s before %s)", async (first, second) => {
		home = isolateStackHome();
		const sandbox = sandboxAgentDir();
		onTestFinished(sandbox.restore);
		writeFileSync(join(sandbox.dir, "subagents.json"), "{ malformed");
		writeFileSync(join(sandbox.dir, "pi-session-kit.json"), "{ malformed");
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const host = await createInteractiveHarness({
			extensionFactories: [await loadExtension(first), await loadExtension(second)],
			agentSandbox: sandbox,
			allowNewSession: true,
			columns: 240,
			rows: 50,
		});
		try {
			function assertWarnings() {
				const screen = host.viewport().join("\n");
				expect(screen.match(/Ignoring malformed settings/g) ?? [], screen).toHaveLength(1);
				expect(screen.match(/pi-session-kit: .* is not valid JSON/g)).toHaveLength(1);
				expect(stderr.mock.calls.map(([line]) => String(line)).join("")).not.toMatch(
					/Ignoring malformed settings|pi-session-kit.json/,
				);
			}
			assertWarnings();
			const previous = host.harness.session;
			host.input("/new");
			host.input("\r");
			await host.settle();
			expect(host.harness.session).not.toBe(previous);
			assertWarnings();
		} finally {
			await host.dispose();
		}
	});

	it("keeps every concurrent diagnostic on the stock TUI and drops repeats", async () => {
		onTestFinished(resetDiagnostics);
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const host = await createInteractiveHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (_event, ctx) => attachDiagnosticContext(Symbol("stock"), ctx));
				},
			],
			columns: 160,
			rows: 50,
		});
		try {
			const report = async (message: string) => {
				await Promise.resolve();
				return emitDiagnostic(message);
			};
			const messages = ["first failure", "second failure", "third failure"];
			const shown = await Promise.all([...messages, ...messages].map(report));
			expect(shown).toEqual([true, true, true, false, false, false]);
			expect(await report("first failure")).toBe(false);
			await host.settle();
			const screen = host.viewport().join("\n");
			for (const message of messages) expect(screen.split(`[WARN] subagents: ${message}`), screen).toHaveLength(2);
			expect(JSON.stringify(host.harness.session.sessionManager.getEntries())).not.toContain("failure");
			expect(stderr.mock.calls.join("")).not.toContain("failure");
		} finally {
			await host.dispose();
		}
	});

	it("reports malformed settings on stderr on stock Pi --help before binding", () => {
		home = isolateStackHome();
		const agentDir = join(home.root, "agent");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "subagents.json"), "{ malformed");
		writeFileSync(join(agentDir, "pi-session-kit.json"), "{ malformed");
		writeFileSync(join(agentDir, "subscription-router.json"), "{ malformed");
		const cli = fileURLToPath(new URL("cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
		const result = spawnSync(
			"node",
			[
				cli,
				"--help",
				"-e",
				join(packageDir("subagents"), "dist/index.ts"),
				"-e",
				join(packageDir("session-kit"), "src/index.ts"),
				"-e",
				join(packageDir("subscription-router"), "src/index.ts"),
			],
			{
				cwd: home.root,
				encoding: "utf8",
				timeout: 30_000,
			},
		);
		expect(result.error).toBeUndefined();
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain("--help");
		expect(result.stderr.match(/Ignoring malformed settings/g)).toHaveLength(1);
		expect(result.stderr.match(/pi-session-kit: .* is not valid JSON/g)).toHaveLength(1);
		expect(result.stderr.match(/subscription-router: ignoring config/g)).toHaveLength(1);
	}, 35_000);

	for (const mode of ["tui", "rpc"] as const) {
		it(`delivers malformed settings on the ${mode} surface without stderr or transcript leakage`, async () => {
			home = isolateStackHome();
			const projectDir = join(home.root, "work");
			mkdirSync(join(projectDir, ".pi"), { recursive: true });
			writeFileSync(join(projectDir, ".pi", "subagents.json"), "{ malformed json");

			const notifications: Array<{ message: string; level?: string }> = [];
			const widgets: string[][] = [];
			const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const subagents = await loadExtension("subagents");

			const prevCwd = process.cwd();
			process.chdir(projectDir);
			try {
				harness = await startStack({
					cwd: projectDir,
					factories: [subagents],
					mode,
					ui: fakeUi(notifications, widgets),
				});
			} finally {
				process.chdir(prevCwd);
			}

			harness.faux.setResponses([fauxAssistantMessage("ok")]);
			await harness.session.prompt("hello");

			if (mode === "tui") {
				expect(
					widgets.flat().some((line) => line.includes("[WARN]") && line.includes("Ignoring malformed settings")),
				).toBe(true);
				expect(notifications).toEqual([]);
			} else {
				expect(
					notifications.some((n) => n.message.includes("Ignoring malformed settings") && n.level === "warning"),
				).toBe(true);
			}
			expect(warn).not.toHaveBeenCalled();
			expect(stderr.mock.calls.map(([c]) => String(c)).join("")).not.toContain("Ignoring malformed settings");
			expect(JSON.stringify(harness.session.sessionManager.getEntries())).not.toContain("Ignoring malformed settings");
		});
	}

	it("delivers malformed settings via stderr in headless print mode without console.warn or session leakage", async () => {
		home = isolateStackHome();
		const projectDir = join(home.root, "work");
		mkdirSync(join(projectDir, ".pi"), { recursive: true });
		writeFileSync(join(projectDir, ".pi", "subagents.json"), "{ malformed json");

		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const subagents = await loadExtension("subagents");

		const prevCwd = process.cwd();
		process.chdir(projectDir);
		try {
			harness = await startStack({
				cwd: projectDir,
				factories: [subagents],
				mode: "print",
			});
		} finally {
			process.chdir(prevCwd);
		}

		harness.faux.setResponses([fauxAssistantMessage("ok")]);
		await harness.session.prompt("hello");

		const stderrText = stderr.mock.calls.map(([c]) => String(c)).join("");
		expect(stderrText).toContain("[pi-subagents] Ignoring malformed settings");
		expect(warn).not.toHaveBeenCalled();
		expect(JSON.stringify(harness.session.sessionManager.getEntries())).not.toContain("Ignoring malformed settings");
	});
});
