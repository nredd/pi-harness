import { writeSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, it, onTestFinished, vi } from "vitest";
import { ProviderDenialLatch } from "../src/exhaustion.ts";
import { createSubscriptionRouter } from "../src/index.ts";
import { UsageService } from "../src/usage.ts";

vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()), writeSync: vi.fn() }));

it("writes a config error to stderr when the process exits unbound", async () => {
	const before = process.listeners("exit");
	const usage = new UsageService({ fetch, now: Date.now, getAccessToken: async () => undefined });
	const recording = createRecordingPi();
	await createSubscriptionRouter({ config: { ok: false, error: "bad JSON" }, usage })(recording.pi);
	const [flush, ...rest] = process.listeners("exit").filter((listener) => !before.includes(listener));
	onTestFinished(() => void (flush && process.removeListener("exit", flush)));
	expect(rest).toEqual([]);
	flush?.(0);
	expect(vi.mocked(writeSync).mock.calls).toEqual([[2, "subscription-router: ignoring config. bad JSON\n"]]);
});

it("gives each distinct denial-store failure one TUI widget, however often it repeats", async () => {
	const root = makeTestTempDir("router-diagnostic-tui-", onTestFinished);
	const tracker = new ProviderDenialLatch(join(root, "x".repeat(1024)));
	const usage = new UsageService({ fetch, now: Date.now, getAccessToken: async () => undefined });
	const recording = createRecordingPi();
	await createSubscriptionRouter({ config: { ok: true, profiles: [] }, usage, tracker })(recording.pi);
	const notify = vi.fn();
	const widgets = new Map<string, string[] | undefined>();
	const setWidget = (key: string, lines?: string[]) => widgets.set(key, lines);
	const ctx = { hasUI: true, mode: "tui", ui: { notify, setWidget }, scopedModels: [] } as unknown as ExtensionContext;
	expect(tracker.isDenied("before")).toBe(true);
	await recording.handlers.get("session_start")?.[0]?.({}, ctx);
	expect(tracker.deny("one")).toBe(true);
	expect(tracker.deny("two")).toBe(true);
	expect([...widgets.values()].flatMap((lines) => lines ?? [])).toEqual([
		"[ERROR] subscription-router: denial store unavailable; routing blocked.",
		"[ERROR] subscription-router: denial marker could not be saved; other processes may not be blocked.",
	]);
	expect(notify).not.toHaveBeenCalled();
	await recording.handlers.get("session_shutdown")?.[0]?.({}, ctx);
});

it.each([true, false])("delivers buffered and live diagnostics with hasUI=%s", async (hasUI) => {
	const root = makeTestTempDir("router-diagnostic-", onTestFinished);
	const tracker = new ProviderDenialLatch(join(root, "x".repeat(1024)));
	const usage = new UsageService({ fetch, now: Date.now, getAccessToken: async () => undefined });
	const recording = createRecordingPi();
	await createSubscriptionRouter({ config: { ok: true, profiles: [] }, usage, tracker })(recording.pi);
	const notify = vi.fn();
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	const ctx = { hasUI, ui: { notify }, scopedModels: [] } as unknown as ExtensionContext;
	const start = recording.handlers.get("session_start")?.[0];
	const shutdown = recording.handlers.get("session_shutdown")?.[0];
	const store = "subscription-router: denial store unavailable; routing blocked.";
	const marker = "subscription-router: denial marker could not be saved; other processes may not be blocked.";
	try {
		expect(tracker.isDenied("before")).toBe(true);
		expect(tracker.deny("before")).toBe(true);
		expect(notify).not.toHaveBeenCalled();
		expect(stderr).not.toHaveBeenCalled();
		await start?.({}, ctx);
		expect(notify.mock.calls).toEqual(
			hasUI
				? [
						[store, "error"],
						[marker, "error"],
					]
				: [],
		);
		expect(stderr.mock.calls).toEqual(hasUI ? [] : [[`${store}\n`], [`${marker}\n`]]);
		expect(tracker.deny("live")).toBe(true);
		await shutdown?.({}, ctx);
		expect(tracker.deny("offline")).toBe(true);
		await start?.({}, ctx);
		expect(notify.mock.calls).toEqual(
			hasUI
				? [
						[store, "error"],
						[marker, "error"],
						[marker, "error"],
						[marker, "error"],
					]
				: [],
		);
		expect(stderr.mock.calls).toEqual(hasUI ? [] : [[`${store}\n`], [`${marker}\n`], [`${marker}\n`], [`${marker}\n`]]);
		await shutdown?.({}, ctx);
	} finally {
		stderr.mockRestore();
	}
});
