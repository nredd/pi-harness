/**
 * Real-host regression tests for mode-aware diagnostics (settings.ts:708 et al.):
 * - TUI (`mode: "tui"`, `hasUI: true`): buffered startup diagnostics flush to a widget,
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
