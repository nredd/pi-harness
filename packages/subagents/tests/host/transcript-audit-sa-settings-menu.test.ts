/** #1933 slice SA evidence conversion: /agents menu -> Settings submenu (S10 + S17), subagents only. */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { expect, test } from "vitest";
import { createSubagentsExtension } from "../../src/index.ts";
import { isolateStackHome } from "./support.ts";

async function waitForScreen(
	host: Awaited<ReturnType<typeof createInteractiveHarness>>,
	predicate: (screen: string) => boolean,
	timeoutMs = 5_000,
): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const screen = host.viewport().join("\n");
		if (predicate(screen)) return screen;
		await sleep(25);
	}
	return host.viewport().join("\n");
}

test("subagents S10 + S17: /agents menu -> Settings submenu toggles setting and shows transient notify only", async () => {
	const home = isolateStackHome();
	const cwd = join(home.root, "repo");
	mkdirSync(cwd, { recursive: true });
	const prevCwd = process.cwd();
	process.chdir(cwd);
	const manager = SessionManager.create(cwd, join(home.root, "sessions"));
	const host = await createInteractiveHarness({
		cwd,
		columns: 140,
		rows: 60,
		sessionManager: manager,
		extensionFactories: [createSubagentsExtension({ clock: new FakeClock() })],
	});
	const requests: string[] = [];
	try {
		// Open /agents menu (blocks until dismissed).
		const menuDone = host.submit("/agents");
		const menuScreen = await waitForScreen(host, (s) => s.includes("Settings") && s.includes("Agent types"));
		expect(menuScreen).toContain("Settings");

		// Navigate down until "Settings" is highlighted by the selection indicator.
		for (let i = 0; i < 10; i += 1) {
			const cur = host.viewport().join("\n");
			if (cur.split("\n").some((line) => line.includes("→") && line.includes("Settings"))) break;
			host.input("\x1b[B");
			await sleep(20);
		}
		host.input("\r");

		const settingsScreen = await waitForScreen(
			host,
			(s) => s.includes("Report usage to session") || s.includes("Show cost"),
		);
		expect(settingsScreen).toMatch(/Report usage to session|Show cost|Viewer markdown/);

		// Navigate down to "Show cost" (a boolean toggle) and press Enter -> triggers notifyApplied + subagents.json write.
		for (let i = 0; i < 12; i += 1) {
			const cur = host.viewport().join("\n");
			if (cur.split("\n").some((line) => line.includes("→") && line.includes("Show cost"))) break;
			host.input("\x1b[B");
			await sleep(20);
		}
		host.input("\r");
		await sleep(80);
		// Close Settings (Esc) and close /agents menu (Esc).
		host.input("\x1b");
		await sleep(50);
		host.input("\x1b");
		await menuDone;

		const afterMenu = host.viewport().join("\n");
		// Settings notify row rendered in TUI; menu overlay is gone.
		expect(afterMenu).toMatch(/Scope models (enabled|disabled)|Cost display (enabled|disabled)/);

		// Next turn verifies neither menu nor settings notify entered session JSONL or model request.
		host.harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("AFTER_SETTINGS_MENU");
			},
		]);
		await host.submit("check-after-settings");
		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).not.toContain("Create new agent");
		expect(persisted).not.toContain("Scope models enabled");
		expect(requests[0]).not.toContain("Create new agent");
		expect(requests[0]).not.toContain("Scope models enabled");
	} finally {
		process.chdir(prevCwd);
		await host.dispose();
		home.cleanup();
	}
}, 15_000);
