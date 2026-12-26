// Opt-in live check of the Swift helper glue against a real modal NSAlert; see README, `Live suite`.
// Run: PI_COMPUTER_USE_LIVE=1 npm test -- test/macos-helper-live.test.mjs --coverage.enabled=false
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterAll, beforeAll, describe, test, vi } from "vitest";
import { macosHelperBuild } from "../src/platform/macos/helper-build.mjs";
import { resolveMacosHelperAppPath } from "../src/platform/macos/helper-path.mjs";
import {
	assertLaunchedCheckoutHelper,
	assertLiveGrants,
	assertScreenUnlocked,
	isolatedHelperApp,
	liveLaunchMode,
} from "../tests/fixtures/live-preflight.mjs";
import { createLaunchServicesHelper, createOwnedHelper } from "../tests/fixtures/owned-helper.mjs";
import { buildPasteboardGuard, holdPasteboard } from "../tests/fixtures/pasteboard-guard.mjs";

// Measured on an M-series Mac under fleet load: 43 s with swiftc's default module cache, 87 s with a cold
// one. ~2x the cold figure, like the INV-8/INV-17 budgets in `invariants.test.mjs`.
const FIXTURE_BUILD_TIMEOUT_MS = 180_000;
// Two `swiftc` fixtures (the alert and the pasteboard guard), each budgeted as above.
const SETUP_TIMEOUT_MS = 2 * FIXTURE_BUILD_TIMEOUT_MS;
// Teardown may wait 30 s for a launch it never saw, past the default hook timeout.
const TEARDOWN_TIMEOUT_MS = 60_000;
// What the pasteboard guard reports instead of `restored`.
const CLIPBOARD_FAILURES = {
	superseded: "something was copied after the probe: it was left alone, so the earlier clipboard is not restored",
	"restored-after-lost-copy": "the earlier clipboard is restored, but a copy made just before the probe is lost",
	unchanged: "the probe never reached the clipboard",
};
// Never timed live. The bounded waits a passing run can hit: the 30 x 200 ms root poll, axWaitFor's 1.4 s,
// and the owned child's bounded stop and startup waits, plus ~40 helper round trips. Each helper command is separately capped at 15 s by `src/platform/macos/helper.ts`.
const SCENARIO_TIMEOUT_MS = 120_000;

const live = process.platform === "darwin" && process.env.PI_COMPUTER_USE_LIVE === "1";

describe.skipIf(!live)("macos live helper checks (PI_COMPUTER_USE_LIVE=1 on macOS)", () => {
	let dir;
	let child;
	let macosBackend;
	let macosHelper;
	let ownedHelper;
	let pasteboardGuard;

	let dispose;
	beforeAll(async () => {
		// The bundle with the user's Accessibility grant lives under the account home, not the test home.
		const mode = liveLaunchMode(process.env);
		const accountHome = os.userInfo().homedir;
		let appPath;
		if (mode === "launchservices") {
			// Never defaults to an installed bundle: it refuses one.
			appPath = isolatedHelperApp(process.env, accountHome);
			vi.stubEnv("PI_COMPUTER_USE_HELPER_APP_PATH", appPath);
			ownedHelper = createLaunchServicesHelper(appPath);
		} else {
			appPath =
				process.env.PI_COMPUTER_USE_HELPER_APP_PATH?.trim() ||
				resolveMacosHelperAppPath({ env: {}, homeDir: accountHome });
			vi.stubEnv("PI_COMPUTER_USE_HELPER_APP_PATH", appPath);
			ownedHelper = createOwnedHelper(path.join(resolveMacosHelperAppPath(), "Contents", "MacOS", "bridge"));
		}
		vi.stubEnv("PI_CU_SOCKET_PATH", ownedHelper.socketPath);
		await ownedHelper.start();
		const helper = await import("../src/platform/macos/helper.ts");
		assert.notEqual(
			helper.HELPER_SOCKET_PATH,
			path.join(os.userInfo().homedir, "Library", "Caches", "pi-computer-use", "bridge.sock"),
			"the live check must not restart the shared helper daemon: run it through the isolated-home launcher",
		);
		macosHelper = helper.macosHelper;
		({ macosBackend } = await import("../src/platform/macos/backend.ts"));

		const diagnostics = await macosHelper.command("diagnostics", {});
		if (mode === "launchservices") {
			const build = macosHelperBuild(fileURLToPath(new URL("..", import.meta.url)));
			assertLaunchedCheckoutHelper(diagnostics, { appPath, build, pid: ownedHelper.pid });
		}
		assertLiveGrants(diagnostics, mode);
		await assertScreenUnlocked((cmd, args) => macosHelper.command(cmd, args));

		dir = makeTestTempDir("pcu-alert-", (cleanup) => {
			dispose = cleanup;
		});
		const bin = path.join(dir, "alertapp");
		execFileSync("swiftc", ["-o", bin, new URL("../tests/fixtures/alert-app.swift", import.meta.url).pathname], {
			stdio: "inherit",
		});
		pasteboardGuard = buildPasteboardGuard(dir);
		child = spawn(bin, [], { stdio: "ignore" });
	}, SETUP_TIMEOUT_MS);

	afterAll(async () => {
		try {
			await ownedHelper?.dispose();
		} finally {
			child?.kill();
			dispose?.();
			vi.unstubAllEnvs();
		}
	}, TEARDOWN_TIMEOUT_MS);

	test(
		"alert fixture refs, restart epochs, activation, clipboard and chained looks",
		async () => {
			let roots = [];
			for (let i = 0; i < 30 && roots.length === 0; i += 1) {
				await new Promise((resolve) => setTimeout(resolve, 200));
				roots = await macosBackend.listRoots({ pid: child.pid });
			}
			assert.equal(roots.length, 1, "alert root not found");
			const ref = roots[0].rootRef;
			const refOnly = { pid: child.pid, rootRef: ref, windowRef: ref };

			// Visual look of a ref-only (unpaired-by-request) root: clear error, no other window captured.
			await assert.rejects(
				macosBackend.observe({ target: refOnly, readText: "never", includeImage: true }),
				(error) => error.code === "root_not_capturable",
			);
			// Semantic look works from the ref alone and records windowId 0.
			let look = await macosBackend.observe({ target: refOnly, readText: "never", includeImage: false });
			assert.equal(look.window.windowId, 0);

			// A stale/bogus ref must fail, never fall back to the app's first window.
			await assert.rejects(
				macosBackend.observe({
					target: { pid: child.pid, windowRef: "w-bogus" },
					readText: "never",
					includeImage: false,
				}),
				(error) => error.code === "root_not_found",
			);
			// Commands that already know the pid reach windowElement: a bogus ref must not resolve to the first window.
			const bogusWait = await macosHelper.command("axWaitFor", {
				pid: child.pid,
				windowRef: "w-bogus",
				text: "Cancel",
				gone: false,
				timeoutMs: 200,
			});
			assert.equal(bogusWait.found, false);
			assert.equal(bogusWait.reason, "window_not_found");
			const realWait = await macosHelper.command("axWaitFor", {
				pid: child.pid,
				windowRef: ref,
				text: "Cancel",
				gone: false,
				timeoutMs: 1000,
			});
			assert.equal(realWait.found, true, "the real ref must resolve");

			// Refs carry a per-process epoch (w<epoch>-<n>), so a restarted helper cannot reuse an old ref.
			assert.match(ref, /^w[0-9a-f]+-\d+$/, `unexpected native ref shape: ${ref}`);
			await ownedHelper.stop();
			await ownedHelper.start();
			const afterRestart = await macosHelper.command("axWaitFor", {
				pid: child.pid,
				windowRef: ref,
				text: "Cancel",
				gone: false,
				timeoutMs: 200,
			});
			assert.equal(afterRestart.found, false, "a ref from before a helper restart must not resolve");
			const fresh = (await macosBackend.listRoots({ pid: child.pid }))[0].rootRef;
			assert.notEqual(fresh, ref, "restarted helper must issue a different ref for the same window");
			// The look above came from the old helper; take a new one for the act below.
			look = await macosBackend.observe({
				target: { pid: child.pid, rootRef: fresh, windowRef: fresh },
				readText: "never",
				includeImage: false,
			});

			// No id and no ref: nothing identifies the root, so look must refuse rather than pick a window.
			await assert.rejects(
				macosBackend.observe({ target: { pid: child.pid }, readText: "never", includeImage: false }),
				(error) => error.code === "root_not_found",
			);

			// Swift argument parsing for desktop commands rejects bad input without posting events.
			for (const args of [
				{ action: "click" },
				{ action: "drag", path: [{ x: 1, y: 1 }] },
				{ action: "key", keys: [] },
				{ action: "nope" },
			]) {
				await assert.rejects(
					macosHelper.command("desktopInput", args),
					(error) => error.code === "invalid_args",
					JSON.stringify(args),
				);
			}
			await assert.rejects(
				macosHelper.command("captureDisplay", { display: 99 }),
				(error) => error.code === "display_not_found",
			);

			const target = { pid: child.pid, rootRef: fresh, windowRef: fresh };
			const cancelOf = (someLook) => {
				const flat = [];
				(function walk(node) {
					flat.push(node);
					(node.children ?? []).forEach(walk);
				})(someLook.parsedOutline.root);
				const button = flat.find((node) => node.role === "AXButton" && /cancel/i.test(node.title ?? node.label ?? ""));
				assert.ok(button?.wireRef, "Cancel button not found");
				return button;
			};

			// Element refs live as long as their look: after 8 newer looks (the record cap) the first look's refs are gone.
			const oldCancel = cancelOf(look);
			let latest = look;
			for (let i = 0; i < 8; i += 1)
				latest = await macosBackend.observe({ target, readText: "never", includeImage: false });
			await assert.rejects(
				macosBackend.act({
					lookId: latest.lookId,
					pid: child.pid,
					target: { ref: oldCancel.wireRef },
					action: "press",
					params: {},
					policy: "ax_only",
				}),
				(error) => error.code === "stale_ref",
			);
			look = latest;

			// activateApp: bring another app forward, then the fixture back by name; unknown apps fail clearly.
			await macosHelper.command("desktopInput", { action: "activateApp", app: "com.apple.finder" });
			const activated = await macosHelper.command("desktopInput", { action: "activateApp", app: "alertapp" });
			assert.equal(activated.pid, child.pid);
			assert.equal((await macosHelper.command("getFrontmost", {})).pid, child.pid, "fixture must be frontmost");
			await assert.rejects(
				macosHelper.command("desktopInput", { action: "activateApp", app: "pi-no-such-app-zz" }),
				(error) => error.code === "app_not_found",
			);

			// Clipboard round trip. The guard holds every item and flavor, and throws before anything is written when
			// it cannot save them all.
			const probe = `pi-clip-${Date.now()}-é`;
			const held = await holdPasteboard(pasteboardGuard, probe);
			let outcome;
			try {
				assert.equal(
					(await macosHelper.command("desktopInput", { action: "writeClipboard", text: probe })).length,
					probe.length,
				);
				held.wrote();
				const back = await macosHelper.command("desktopInput", { action: "readClipboard" });
				assert.equal(back.text, probe);
				assert.equal(back.truncated, false);
			} finally {
				outcome = await held.restore();
			}
			assert.equal(outcome, "restored", CLIPBOARD_FAILURES[outcome]);
			await assert.rejects(
				macosHelper.command("desktopInput", { action: "writeClipboard", text: "" }),
				(error) => error.code === "invalid_args",
			);

			// Incremental looks (expand_ui grafts pass baseLookId) inherit the base look's refs: after 9 chained looks the
			// first look's Cancel ref still works. Then press it (by ref, on an unpaired look) to dismiss the dialog.
			const cancel = cancelOf(look);
			let chained = look;
			for (let i = 0; i < 9; i += 1)
				chained = await macosBackend.observe({
					target,
					baseLookId: chained.lookId,
					readText: "never",
					includeImage: false,
				});
			const result = await macosBackend.act({
				lookId: chained.lookId,
				pid: child.pid,
				target: { ref: cancel.wireRef },
				action: "press",
				params: {},
				policy: "ax_only",
			});
			assert.equal(result.outcome, "worked");
		},
		SCENARIO_TIMEOUT_MS,
	);
});
