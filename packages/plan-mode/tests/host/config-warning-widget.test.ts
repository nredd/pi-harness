/** Startup settings warnings live in one widget on the stock TUI, not in the transcript. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import planMode from "../../src/plan-mode.ts";

test("invalid settings show once, survive reload and clear when the file is fixed", async ({ onTestFinished }) => {
	const root = makeTestTempDir("plan-config-widget-", onTestFinished);
	const settingsPath = join(root, "pi-plan-mode.json");
	writeFileSync(settingsPath, "{synthetic-invalid");
	const host = await createInteractiveHarness({
		cwd: root,
		extensionFactories: [(pi) => planMode(pi, { settingsPath })],
	});
	const count = () => host.viewport().join("\n").split("pi-plan-mode settings ignored").length - 1;
	try {
		expect(count()).toBe(1);
		host.input("/reload");
		host.input("\r");
		await host.settle();
		expect(count()).toBe(1);
		// The settings watcher picks up the fix without a reload.
		await vi.waitFor(
			async () => {
				writeFileSync(settingsPath, "{}");
				await new Promise((resolve) => setTimeout(resolve, 150));
				await host.settle();
				expect(count()).toBe(0);
			},
			{ timeout: 4_000 },
		);
		// Breakage after startup stays silent, as it was before the widget.
		writeFileSync(settingsPath, "{synthetic-invalid");
		await new Promise((resolve) => setTimeout(resolve, 400));
		await host.settle();
		expect(count()).toBe(0);
	} finally {
		await host.dispose();
	}
});
