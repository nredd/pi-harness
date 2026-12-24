// `launch_browser` after the browser is up: no page to observe, or a page that cannot be observed (nredd/pi-harness#712, Refs #645).
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, test, vi } from "vitest";

vi.mock("../src/cdp.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("../src/cdp.ts")>();
	return {
		...original,
		listCdpPageContexts: vi.fn(original.listCdpPageContexts),
		cdpSnapshotForContext: vi.fn(original.cdpSnapshotForContext),
	};
});

const { listCdpPageContexts, cdpSnapshotForContext } = await import("../src/cdp.ts");
const { shutdownComputerUseSession, testing } = await import("../src/bridge.ts");
const { revocation, StateRevokedError } = await import("../src/revocation.ts");
const { browserSnapshot } = await import("./support/fake-browser.mjs");
const FAKE_BROWSER = fileURLToPath(new URL("fixtures/fake-browser.mjs", import.meta.url));

describe.skipIf(process.platform === "win32")("launch_browser observation after start", () => {
	let scratch: string;

	beforeEach(({ onTestFinished }) => {
		scratch = makeTestTempDir("pi-cu-observe-", onTestFinished);
		vi.stubEnv("TMPDIR", scratch);
		vi.stubEnv("FAKE_BROWSER_LOG", path.join(scratch, "launch.json"));
		vi.stubEnv("PI_COMPUTER_USE_CHROME_EXECUTABLE", FAKE_BROWSER);
		vi.stubEnv("PI_COMPUTER_USE_CDP_PORT", "");
	});
	afterEach(async () => {
		vi.unstubAllEnvs();
		await shutdownComputerUseSession();
	});

	test("a browser that lists no page is an error", async () => {
		vi.mocked(listCdpPageContexts).mockResolvedValueOnce([]);
		await assert.rejects(
			testing.performLaunchBrowser({}),
			/^Error: Managed browser launched without a CDP page context\.$/,
		);
	});

	test("a page that cannot be snapshotted is an error", async () => {
		vi.mocked(cdpSnapshotForContext).mockResolvedValueOnce(undefined);
		await assert.rejects(
			testing.performLaunchBrowser({}),
			/^Error: Managed browser page could not be observed after launch\.$/,
		);
	});

	test("a protected launch snapshot revokes older target state and an overlapped launch fails closed", async () => {
		const targetId = "launch-rev-1";
		const contextId = `browser:${targetId}`;
		const scopeKey = `cdp:${targetId}`;
		const oldProv = revocation.browserProvenance(scopeKey, "old-launch");
		vi.mocked(listCdpPageContexts).mockResolvedValueOnce([
			{ contextId, targetId, title: "Sign in", url: "https://example.test/login" },
		]);
		const protectedSnap = {
			...(await browserSnapshot("launch-prot", [])),
			targetId,
			contextId,
			protected: true as const,
		};
		vi.mocked(cdpSnapshotForContext).mockResolvedValueOnce(protectedSnap);
		const delivery = { provenances: [] };
		const launched = await testing.runInOperation(() => testing.performLaunchBrowser({}), { delivery });
		testing.finalizeDelivery("launch_browser", launched, delivery);
		assert.equal(revocation.isAllowed(oldProv), false);
		assert.ok(testing.savedState("launch-prot"));

		vi.mocked(listCdpPageContexts).mockResolvedValueOnce([
			{ contextId, targetId, title: "Home", url: "https://example.test/" },
		]);
		vi.mocked(cdpSnapshotForContext).mockImplementationOnce(async () => {
			revocation.recordProtection(scopeKey);
			return { ...(await browserSnapshot("launch-stale", [])), targetId, contextId };
		});
		const staleDelivery = { provenances: [] };
		await assert.rejects(
			testing.runInOperation(() => testing.performLaunchBrowser({}), { delivery: staleDelivery }),
			StateRevokedError,
		);
		assert.equal(testing.savedState("launch-stale"), undefined);
	});
});
