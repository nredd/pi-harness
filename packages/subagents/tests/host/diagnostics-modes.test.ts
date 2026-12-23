/**
 * Real-host regression tests for mode-aware diagnostics (settings.ts:708 et al.):
 * - TUI (`mode: "tui"`, `hasUI: true`): startup config warnings show in one widget, never `ui.notify`,
 *   never raw stderr/console.warn, never session JSONL or model requests.
 * - RPC (`mode: "rpc"`, `hasUI: true`): buffered startup diagnostics flush to RPC `ui.notify`,
 *   never raw stderr/console.warn, never session JSONL or model requests.
 * - Headless (`mode: "print"` / `"json"`, `hasUI: false`): startup diagnostics write to
 *   `process.stderr.write`, never stdout, never session JSONL or model requests.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, type Harness } from "@nredd/pi-test-lib/harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isolateStackHome, loadExtension, startStack } from "./support.ts";

function fakeUi(notifications: Array<{ message: string; level?: string }>): ExtensionUIContext {
	return {
		notify(message: string, level?: string) {
			notifications.push({ message, level });
		},
		setWidget(key: string, content: unknown) {
			if (key === "subagents-config-warnings") notifications.push({ message: String(content), level: "widget" });
		},
	} as unknown as ExtensionUIContext;
}

describe("mode-aware diagnostics on the real host", () => {
	let harness: Harness | undefined;
	let home: ReturnType<typeof isolateStackHome> | undefined;

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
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

	for (const mode of ["tui", "rpc"] as const) {
		it(`delivers malformed settings on the ${mode} surface without stderr or transcript leakage`, async () => {
			home = isolateStackHome();
			const projectDir = join(home.root, "work");
			mkdirSync(join(projectDir, ".pi"), { recursive: true });
			writeFileSync(join(projectDir, ".pi", "subagents.json"), "{ malformed json");

			vi.stubEnv("PI_SUBAGENTS_CONSUMED_TTL_MIN", "invalid");
			const notifications: Array<{ message: string; level?: string }> = [];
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
					ui: fakeUi(notifications),
				});
			} finally {
				process.chdir(prevCwd);
			}

			harness.faux.setResponses([fauxAssistantMessage("ok")]);
			await harness.session.prompt("hello");

			const levels = notifications.filter((n) => n.message.includes("Ignoring malformed settings")).map((n) => n.level);
			expect(new Set(levels)).toEqual(new Set([mode === "tui" ? "widget" : "warning"]));
			const envLevels = notifications
				.filter((n) => n.message.includes("PI_SUBAGENTS_CONSUMED_TTL_MIN"))
				.map((n) => n.level);
			expect(envLevels).toEqual(["warning"]);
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
