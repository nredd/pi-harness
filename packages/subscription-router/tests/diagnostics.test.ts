import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, it, onTestFinished, vi } from "vitest";
import { ProviderDenialLatch } from "../src/exhaustion.ts";
import { createSubscriptionRouter } from "../src/index.ts";
import { UsageService } from "../src/usage.ts";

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
