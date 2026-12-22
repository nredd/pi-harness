import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, onTestFinished, test, vi } from "vitest";
import planMode from "../src/plan-mode.ts";
import { createFakeSettingsWatch } from "./fixtures/settings-watch-support.ts";
import { createPlanContext, createPlanPi } from "./fixtures/support.ts";

test("a watched fix clears the TUI settings warning and a watched break restores it", async () => {
	const directory = makeTestTempDir("plan-watch-widget-", onTestFinished);
	const settingsPath = join(directory, "settings.json");
	const watch = createFakeSettingsWatch();
	await writeFile(settingsPath, "{ malformed");
	const mock = createPlanPi({ activeTools: ["read"] });
	planMode(mock.pi, { settingsPath, watchSettingsDirectory: watch.watchSettingsDirectory });
	const context = createPlanContext({ mode: "tui", hasUI: true });
	const setWidget = vi.fn();
	context.ctx.ui.setWidget = setWidget;
	const warning = ["plan-mode:settings", [expect.stringContaining("settings ignored")]];
	await mock.handlers.get("session_start")?.[0]?.({ reason: "startup" }, context.ctx);
	expect(setWidget).toHaveBeenCalledWith(...warning);
	for (const [content, expected] of [
		[JSON.stringify({ thinkingLevel: "high" }), ["plan-mode:settings", undefined]],
		["{ malformed", warning],
	] as const) {
		setWidget.mockClear();
		await writeFile(settingsPath, content);
		watch.trigger(settingsPath);
		await vi.waitFor(() => expect(setWidget).toHaveBeenCalledWith(...expected));
	}
	await mock.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, context.ctx);
});

test("an injected watcher delivers reloads and is closed on shutdown", async () => {
	const directory = makeTestTempDir("plan-watch-seam-", onTestFinished);
	const settingsPath = join(directory, "settings.json");
	const watch = createFakeSettingsWatch();
	await writeFile(settingsPath, JSON.stringify({ thinkingLevel: "low" }));
	const mock = createPlanPi({ activeTools: ["read"], thinkingLevel: "off" });
	planMode(mock.pi, { settingsPath, watchSettingsDirectory: watch.watchSettingsDirectory });
	const context = createPlanContext();
	assert.throws(() => watch.trigger(settingsPath), /no open settings watcher/);
	await mock.handlers.get("session_start")?.[0]?.({ reason: "startup" }, context.ctx);
	assert.equal(watch.openCount(), 1);
	await writeFile(settingsPath, JSON.stringify({ thinkingLevel: "high" }));
	watch.trigger(settingsPath);
	await vi.waitFor(async () => {
		await mock.commands.get("plan")?.handler("start", context.ctx);
		const level = mock.thinkingLevel;
		await mock.commands.get("plan")?.handler("off", context.ctx);
		expect(level).toBe("high");
	});
	await mock.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, context.ctx);
	assert.equal(watch.openCount(), 0);
});
