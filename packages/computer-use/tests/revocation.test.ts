import assert from "node:assert/strict";
import fs from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, onTestFinished, test, vi } from "vitest";
import type { LookResponse } from "../src/outline.ts";
import { loadStoredOutline, outlineStoreDir } from "../src/outline-store.ts";
import {
	applyOutputEnvelope,
	boundToolError,
	clearStoredOutputs,
	MODEL_TEXT_MAX_BYTES,
	readStoredOutput,
	readStoredOutputWithProvenance,
} from "../src/output.ts";
import { currentPlatformBackend } from "../src/platform/index.ts";
import {
	type DeliveryProvenance,
	deriveOutputProvenance,
	desktopScopeKey,
	lookHasProtection,
	RevocationRegistry,
	revocation,
	StateRevokedError,
} from "../src/revocation.ts";
import { SavedStates } from "../src/state.ts";
import { desktopRoot, installFakeDesktop, lookPayload, wireButton, wireNode } from "./support/fake-desktop.mjs";
import { desktopDetails } from "./support/tool-details.ts";

const cdpMocks = vi.hoisted(() => ({
	cdpTabForWindow: vi.fn<() => Promise<{ drainConsole(): Array<{ level: string; text: string }> } | undefined>>(
		async () => undefined,
	),
}));

vi.mock("../src/cdp.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/cdp.ts")>()),
	cdpTabForWindow: cdpMocks.cdpTabForWindow,
	listCdpPageContexts: vi.fn(async () => []),
}));

let nextTestPid = 20_000;
const freshPid = () => nextTestPid++;

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

function holdNextObserve() {
	const started = deferred();
	const release = deferred();
	const original = currentPlatformBackend.observe;
	const spy = vi.spyOn(currentPlatformBackend, "observe").mockImplementationOnce(async (request, opts) => {
		started.resolve();
		await release.promise;
		return await original(request, opts);
	});
	onTestFinished(() => spy.mockRestore());
	return { started, release, restore: () => spy.mockRestore() };
}

function outlineEntries(): string[] {
	return fs.existsSync(outlineStoreDir()) ? fs.readdirSync(outlineStoreDir()) : [];
}

async function setupApp(
	options: {
		platform?: "macos" | "linux" | "windows";
		pid?: number;
		extraRoots?: Array<{ pid: number; appId?: string; windowRef?: string; windowId?: number; title?: string }>;
	} = {},
) {
	const platform = options.platform ?? "macos";
	const pid = options.pid ?? freshPid();
	const appId = platform === "windows" ? "notes.exe" : platform === "linux" ? "notes" : undefined;
	const makeRoot = (entry: { pid: number; appId?: string; windowRef?: string; windowId?: number; title?: string }) =>
		desktopRoot({
			pid: entry.pid,
			appName: `App${entry.pid}`,
			bundleId: `com.example.app${entry.pid}`,
			appId: entry.appId ?? appId,
			windowRef: entry.windowRef ?? `ax:w${entry.pid}`,
			rootRef: entry.windowRef ?? `ax:w${entry.pid}`,
			windowId: entry.windowId ?? entry.pid * 10,
			title: entry.title ?? "Main",
			isFocused: entry.pid === pid,
		});
	const roots = [makeRoot({ pid }), ...(options.extraRoots ?? []).map(makeRoot)];
	const fake = await installFakeDesktop(onTestFinished, { platform, roots });
	fake.frontmostPid = pid;
	fake.apps = roots.map((root) => ({
		appName: root.appName ?? "",
		appId: root.appId,
		bundleId: root.bundleId,
		pid: root.pid ?? 0,
		isFrontmost: root.pid === pid,
	}));
	fake.frontmost = {
		appName: roots[0].appName ?? "",
		appId: roots[0].appId,
		bundleId: roots[0].bundleId,
		pid,
		windowId: roots[0].windowId,
	};
	return { fake, pid };
}

function largeText(marker: string): string {
	return `${marker}${"a".repeat(MODEL_TEXT_MAX_BYTES + 2048)}`;
}

function extractOutputRef(text: string): string {
	const match = /ref: "(@o\d+)"/.exec(text);
	assert.ok(match, `expected an @o continuation ref in:\n${text.slice(-300)}`);
	return match[1];
}

function protectedLookPayload(
	lookId: string,
	platform: "macos" | "linux" | "windows",
	windowId: number,
	extra: Record<string, unknown> = {},
) {
	const child =
		platform === "windows"
			? wireNode("pwd", "edit", "secret-label", { subrole: "PasswordBox", isPassword: true })
			: platform === "linux"
				? wireNode("pwd", "password text", "[protected]")
				: wireNode("pwd", "AXSecureTextField", "secret-label");
	return lookPayload({ lookId, image: false, window: { windowId, ...extra }, children: [child] });
}

describe("RevocationRegistry unit contract", () => {
	test("desktopScopeKey uses positive safe integer PIDs only", () => {
		assert.equal(desktopScopeKey({ pid: 42 }), "desktop-pid:42");
		for (const bad of [undefined, { pid: 0 }, { pid: -3 }, { pid: 1.5 }, { pid: Number.NaN }]) {
			assert.equal(desktopScopeKey(bad), "global");
		}
	});

	test("lookHasProtection detects missing outlines, withheld visuals, and protected nodes", () => {
		assert.equal(lookHasProtection(undefined), true);
		const clean: LookResponse = {
			lookId: "l1",
			capturedAt: 1,
			window: {
				windowId: 1,
				framePoints: { x: 0, y: 0, w: 100, h: 100 },
				scaleFactor: 1,
				isModal: false,
				role: "AXWindow",
				subrole: "",
			},
			outline: {
				ref: "@e1",
				role: "AXWindow",
				subrole: "",
				identifier: "",
				title: "Main",
				description: "",
				value: "",
				actions: [],
				canPress: false,
				canFocus: false,
				canSetValue: false,
				canScroll: false,
				canIncrement: false,
				canDecrement: false,
				isTextInput: false,
				focused: false,
				offscreen: false,
				pictureOnly: false,
				truncated: false,
				text: [],
				children: [],
			},
			timings: {},
		};
		clean.parsedOutline = {
			lookId: "l1",
			root: clean.outline,
			nodes: [clean.outline],
			refToWireRef: new Map(),
			wireRefToRef: new Map(),
		};
		assert.equal(lookHasProtection(clean), false);
		assert.equal(
			lookHasProtection({
				...clean,
				window: { ...clean.window, metadata: { visualWithheldReason: "protected_ax_unconfirmed" } },
			}),
			true,
		);
		assert.equal(
			lookHasProtection({
				...clean,
				window: { ...clean.window, metadata: { visualWithheldReason: "protected_ax_identity_changed" } },
			}),
			true,
		);
		assert.equal(
			lookHasProtection({
				...clean,
				window: { ...clean.window, metadata: { visualWithheldReason: "other_reason" } },
			}),
			false,
		);
		const pwd = { ...clean.outline, isPassword: true };
		assert.equal(lookHasProtection({ ...clean, parsedOutline: { ...clean.parsedOutline, nodes: [pwd] } }), true);
	});

	test("deriveOutputProvenance combines matching entries and fails closed on mismatch or emptiness", () => {
		assert.equal(deriveOutputProvenance([]), undefined);
		assert.equal(deriveOutputProvenance([undefined]), undefined);
		const a: DeliveryProvenance = { kind: "desktop", scopeKey: "desktop-pid:5", generation: 2, stateId: "S1" };
		const b: DeliveryProvenance = { kind: "desktop", scopeKey: "desktop-pid:5", generation: 1, stateId: "S1" };
		const c: DeliveryProvenance = { kind: "desktop", scopeKey: "desktop-pid:5", generation: 3, stateId: "S2" };
		assert.deepEqual(deriveOutputProvenance([a, b]), {
			kind: "desktop",
			scopeKey: "desktop-pid:5",
			generation: 1,
			stateId: "S1",
		});
		assert.deepEqual(deriveOutputProvenance([a, c]), {
			kind: "desktop",
			scopeKey: "desktop-pid:5",
			generation: 2,
		});
		assert.equal(deriveOutputProvenance([a, { kind: "desktop", scopeKey: "desktop-pid:6", generation: 2 }]), undefined);
		assert.equal(deriveOutputProvenance([a, { kind: "browser", scopeKey: "cdp:t1", generation: 0 }]), undefined);
		assert.equal(deriveOutputProvenance([a, undefined]), undefined);
	});

	test("enforces monotone generations, listeners, malformed checks, global scope, and browser isolation", () => {
		const registry = new RevocationRegistry();
		let fired = 0;
		const unsubscribe = registry.onRevoke(() => {
			fired += 1;
		});
		const d1 = registry.desktopProvenance("desktop-pid:1", 0, "S1");
		const d1NoId = registry.desktopProvenance("desktop-pid:1", 0);
		const d2 = registry.desktopProvenance("desktop-pid:2", 0, "S2");
		const dGlobal = registry.desktopProvenance("global", 0);
		const b1 = registry.browserProvenance("cdp:tab1", "B1");
		const b1NoId = registry.browserProvenance("cdp:tab1");
		const u0 = registry.unscopedProvenance();
		assert.equal(d1NoId.stateId, undefined);
		assert.equal(b1NoId.stateId, undefined);

		assert.equal(registry.isAllowed(undefined), false);
		assert.equal(registry.isAllowed({ kind: "desktop", scopeKey: "desktop-pid:0", generation: 0 }), false);
		assert.equal(
			registry.isAllowed({
				kind: "desktop",
				scopeKey: `desktop-pid:${Number.MAX_SAFE_INTEGER}0` as "desktop-pid:1",
				generation: 0,
			}),
			false,
		);
		assert.equal(registry.isAllowed({ kind: "desktop", scopeKey: "cdp:tab1", generation: 0 }), false);
		assert.equal(registry.isAllowed({ kind: "browser", scopeKey: "cdp:", generation: 0 }), false);
		assert.equal(registry.isAllowed({ kind: "browser", scopeKey: "cdp:   ", generation: 0 }), false);
		assert.equal(registry.isAllowed({ kind: "unscoped", scopeKey: "desktop-pid:1", generation: 0 }), false);
		assert.equal(registry.isAllowed({ kind: "other" as "desktop", scopeKey: "global", generation: 0 }), false);
		assert.equal(registry.isAllowed({ kind: "desktop", scopeKey: "desktop-pid:1", generation: -1 }), false);
		assert.equal(registry.isAllowed({ kind: "desktop", scopeKey: "desktop-pid:1", generation: 1.5 }), false);
		assert.equal(registry.isAllowed({ kind: "desktop", scopeKey: "desktop-pid:1", generation: 1 }), false);
		assert.throws(() => registry.desktopProvenance("cdp:tab1", 0), TypeError);
		assert.throws(() => registry.browserProvenance("desktop-pid:1"), TypeError);
		assert.throws(() => registry.browserProvenance("cdp:"), TypeError);
		assert.throws(() => registry.browserProvenance("cdp:   "), TypeError);
		assert.equal(registry.allAllowed([]), false);
		assert.throws(() => registry.assertAllowed(undefined), StateRevokedError);
		assert.throws(() => registry.assertAllAllowed([d1, d2]), StateRevokedError);
		assert.deepEqual(registry.assertAllowed(d1), d1);

		const gen1 = registry.recordProtection("desktop-pid:1");
		assert.equal(gen1, 1);
		assert.equal(fired, 1);
		assert.equal(registry.isAllowed(d1), false);
		assert.equal(registry.isAllowed(dGlobal), false);
		assert.equal(registry.isAllowed(d2), true);
		assert.equal(registry.isAllowed(b1), true);
		assert.equal(registry.isAllowed(u0), true);
		assert.equal(registry.isAllowed(registry.desktopProvenance("desktop-pid:1", gen1)), true);

		unsubscribe();
		const gen2 = registry.recordProtection("global");
		assert.equal(gen2, 2);
		assert.equal(fired, 1, "unsubscribed listener must not fire");
		assert.equal(registry.isAllowed(d2), false);
		assert.equal(registry.isAllowed(u0), false);
		assert.equal(registry.isAllowed(b1), true);
		assert.equal(registry.isAllowed(registry.unscopedProvenance()), true);

		const gen3 = registry.recordProtection("cdp:tab1");
		assert.equal(gen3, 3);
		assert.equal(registry.isAllowed(b1), false);
		assert.equal(registry.isAllowed(registry.browserProvenance("cdp:tab1")), true);
		assert.equal(registry.isAllowed(registry.desktopProvenance("desktop-pid:2", gen2)), true);
	});
});

describe("output store provenance enforcement", () => {
	test("rejects missing or revoked provenance without writing files and purges revoked entries", () => {
		clearStoredOutputs();
		onTestFinished(clearStoredOutputs);
		const pid = freshPid();
		const otherPid = freshPid();
		const registryScope = desktopScopeKey({ pid });
		const otherScope = desktopScopeKey({ pid: otherPid });
		const prov = revocation.desktopProvenance(registryScope, 0);
		const freshProv = revocation.desktopProvenance(registryScope, revocation.recordProtection(registryScope));
		const otherProv = revocation.desktopProvenance(otherScope, 0);

		assert.throws(
			() => applyOutputEnvelope("observe_ui", { content: [{ type: "text", text: "small" }], details: {} }, undefined),
			StateRevokedError,
		);
		assert.throws(
			() =>
				applyOutputEnvelope(
					"observe_ui",
					{ content: [{ type: "text", text: largeText("revoked-") }], details: {} },
					prov,
				),
			StateRevokedError,
		);
		assert.equal(readStoredOutput("@o1", 0), undefined);
		assert.throws(() => boundToolError("observe_ui", new Error("boom"), undefined), StateRevokedError);

		const stored = applyOutputEnvelope(
			"observe_ui",
			{ content: [{ type: "text", text: largeText("fresh-") }], details: {} },
			freshProv,
		);
		const ref1 = extractOutputRef(stored.content[0].type === "text" ? stored.content[0].text : "");
		const otherStored = applyOutputEnvelope(
			"observe_ui",
			{ content: [{ type: "text", text: largeText("other-") }], details: {} },
			otherProv,
		);
		const ref2 = extractOutputRef(otherStored.content[0].type === "text" ? otherStored.content[0].text : "");

		const copied = readStoredOutputWithProvenance(ref1, 0);
		assert.ok(copied);
		revocation.recordProtection(registryScope);
		assert.equal(readStoredOutput(ref1, 0), undefined);
		assert.ok(readStoredOutput(ref2, 0), "unrelated PID output remains readable");
		// Re-storing a page copied before revocation fails closed.
		assert.throws(
			() =>
				applyOutputEnvelope(
					"observe_ui",
					{ content: [{ type: "text", text: copied.page.text.repeat(4) }], details: {} },
					copied.provenance,
				),
			StateRevokedError,
		);
	});
});

describe("concurrent look ordering and deferred persistence", () => {
	test("a protected observe_ui queues on desktop-pid until an in-flight clean observe_ui exits the backend", async () => {
		const { fake, pid } = await setupApp();
		const original = currentPlatformBackend.observe;
		const firstStarted = deferred();
		const releaseFirst = deferred();
		const secondDone = deferred();
		const callOrder: string[] = [];
		fake.chromeApps.add(`App${pid}`);
		cdpMocks.cdpTabForWindow.mockImplementationOnce(async () => {
			await secondDone.promise;
			return undefined;
		});
		onTestFinished(() => {
			cdpMocks.cdpTabForWindow.mockReset();
		});
		const spy = vi.spyOn(currentPlatformBackend, "observe").mockImplementation(async (request, opts) => {
			if (callOrder.length === 0) {
				callOrder.push("first-enter");
				firstStarted.resolve();
				await releaseFirst.promise;
				callOrder.push("first-exit");
				return await original(request, opts);
			}
			callOrder.push("second-enter");
			return await original(request, opts);
		});
		onTestFinished(() => spy.mockRestore());

		let lookIndex = 0;
		fake.lookPayload = (request) => {
			lookIndex += 1;
			if (lookIndex === 1) {
				return lookPayload({
					lookId: "first-clean",
					window: { windowId: request.target.windowId },
					children: [wireButton("b", "Clean")],
				});
			}
			return protectedLookPayload("second-protected", "macos", request.target.windowId ?? pid * 10);
		};

		const beforeFiles = outlineEntries();
		const first = fake.call(fake.bridge.executeObserve, { mode: "semantic" });
		await firstStarted.promise;
		const secondResolved = deferred();
		const origListRoots = fake.listRootsHook;
		fake.listRootsHook = async (query) => {
			const res = await origListRoots?.(query);
			secondResolved.resolve();
			return res;
		};
		const second = fake.call(fake.bridge.executeObserve, { mode: "semantic" });
		await secondResolved.promise;
		await Promise.resolve();
		assert.deepEqual(callOrder, ["first-enter"]);

		releaseFirst.resolve();
		const secondResult = await second;
		secondDone.resolve();
		await assert.rejects(first, StateRevokedError);
		assert.deepEqual(callOrder, ["first-enter", "first-exit", "second-enter"]);
		assert.equal(desktopDetails(secondResult).lookId, "second-protected");
		assert.ok(fake.bridge.testing.savedState(desktopDetails(secondResult).capture.stateId));
		assert.equal(outlineEntries().length, beforeFiles.length + 1);
	});
	test("a slow clean look overtaken by a protected look is refused without writing outline-store or savedStates", async () => {
		const { fake, pid } = await setupApp();
		const hold = deferred();
		const entered = deferred();
		const slowText = "CLEAN-SLOW-SECRET";
		let firstObserve = true;
		fake.chromeApps.add(`App${pid}`);
		cdpMocks.cdpTabForWindow.mockImplementationOnce(async () => {
			entered.resolve();
			await hold.promise;
			return undefined;
		});
		onTestFinished(() => {
			cdpMocks.cdpTabForWindow.mockReset();
		});
		const saveSpy = vi.spyOn(SavedStates.prototype, "saveDesktop");
		onTestFinished(() => saveSpy.mockRestore());

		fake.lookPayload = (request) => {
			if (firstObserve) {
				firstObserve = false;
				return lookPayload({
					lookId: "slow-clean",
					window: { windowId: request.target.windowId },
					children: [wireButton("b", slowText)],
				});
			}
			return protectedLookPayload("fast-protected", "macos", request.target.windowId ?? 0);
		};

		const slow = fake.call(fake.bridge.executeObserve, { mode: "semantic" });
		await entered.promise;
		const beforeFiles = outlineEntries();
		const fast = await fake.call(fake.bridge.executeObserve, { mode: "semantic" });
		assert.equal(desktopDetails(fast).lookId, "fast-protected");
		hold.resolve();
		await assert.rejects(slow, StateRevokedError);
		const afterFiles = outlineEntries();
		assert.equal(afterFiles.length, beforeFiles.length + 1, "only the protected fresh look persisted to outline-store");
		const fastStateId = desktopDetails(fast).capture.stateId;
		assert.ok(loadStoredOutline(fastStateId));
		assert.equal(saveSpy.mock.calls.length, 1);
		assert.equal(saveSpy.mock.calls[0][0].currentCapture?.stateId, fastStateId);
	});

	test("a drifted observe_ui never persists and still revokes older states when the drifted look is protected", async () => {
		const pid = freshPid();
		const { fake } = await setupApp({ pid });
		const found = await fake.call(fake.bridge.executeFind, {});
		const windowRef = found.details.windows[0].windowRef;
		const first = await fake.observe({ root: windowRef });
		assert.ok(fake.bridge.testing.savedState(first.stateId));

		let pidCalls = 0;
		const originalListRoots = fake.listRootsHook;
		fake.listRootsHook = async (query) => {
			if (query.pid === pid) {
				pidCalls += 1;
				if (pidCalls === 1) {
					return [
						desktopRoot({
							pid,
							windowId: 0,
							windowRef: undefined,
							rootRef: undefined,
							title: "Main",
						}),
					];
				}
				if (pidCalls >= 2) {
					return [desktopRoot({ pid, windowId: pid * 10 + 1, windowRef: `ax:drift-${pid}`, title: "Drifted" })];
				}
			}
			return originalListRoots?.(query);
		};
		const beforeFiles = outlineEntries();
		fake.lookPayload = (request) => protectedLookPayload("drifted-prot", "macos", request.target.windowId ?? 0);
		await assert.rejects(fake.call(fake.bridge.executeObserve, { root: windowRef, mode: "semantic" }), /drifted/);
		assert.equal(fake.bridge.testing.savedState(first.stateId), undefined);
		assert.equal(outlineEntries().length, beforeFiles.length);
	});

	test("observe_ui binds target provenance before fetchLook so large look errors are purged on PID revocation", async () => {
		const { fake, pid } = await setupApp();
		const scope = desktopScopeKey({ pid });
		const secretErr = largeText("LOOK-ERROR-SECRET-");
		const spy = vi.spyOn(currentPlatformBackend, "observe").mockRejectedValueOnce(new Error(secretErr));
		onTestFinished(() => spy.mockRestore());

		let caught: unknown;
		try {
			await fake.observe();
		} catch (error) {
			caught = error;
		}
		assert.ok(caught instanceof Error);
		const errRef = extractOutputRef(caught.message);
		assert.ok(readStoredOutput(errRef, 0));
		revocation.recordProtection(scope);
		assert.equal(readStoredOutput(errRef, 0), undefined, "PID revocation must purge fetchLook error @o page");

		// Mid-flight revocation during a failing fetchLook converts the error to StateRevokedError.
		const spy2 = vi.spyOn(currentPlatformBackend, "observe").mockImplementationOnce(async () => {
			revocation.recordProtection(scope);
			throw new Error(secretErr);
		});
		onTestFinished(() => spy2.mockRestore());
		await assert.rejects(fake.observe(), StateRevokedError);
	});
});

describe("protected grafts, stale scoped replies, moved nodes, and Linux handle churn", () => {
	test("protected expand_ui graft refuses, revokes older peer state, outside-scope copy, and derived @o page", async () => {
		const { fake, pid } = await setupApp();
		const otherPid = freshPid();
		fake.roots.push(desktopRoot({ pid: otherPid, appName: `App${otherPid}`, windowId: otherPid * 10 }));
		fake.apps?.push({ appName: `App${otherPid}`, pid: otherPid, isFrontmost: false });
		const found = await fake.call(fake.bridge.executeFind, {});
		const mainRef = found.details.windows.find((w) => w.pid === pid)!.windowRef;
		const otherRef = found.details.windows.find((w) => w.pid === otherPid)!.windowRef;

		fake.tree = [wireButton("old", largeText("peer-secret-"))];
		const peer = await fake.observe({ root: mainRef });
		const peerPageRef = extractOutputRef(peer.text);

		fake.tree = [wireButton("unrelated", "Still readable")];
		const unrelated = await fake.observe({ root: otherRef });

		const secret = "COPIED-OUTSIDE-SCOPE";
		fake.lookPayload = (request) => {
			if (request.scopeRef === "grp") {
				return {
					...lookPayload({
						lookId: "scoped-prot",
						image: false,
						window: { windowId: request.target.windowId },
					}),
					outline: wireNode("grp", "AXGroup", "Group", {
						children: [wireNode("p", "AXSecureTextField", secret)],
					}),
				};
			}
			return lookPayload({
				lookId: "full-base",
				image: false,
				window: { windowId: request.target.windowId },
				children: [
					wireNode("grp", "AXGroup", "Group", { truncated: true }),
					wireNode("outside", "AXStaticText", secret),
				],
			});
		};
		const base = await fake.observe({ root: mainRef });
		assert.match(base.text, new RegExp(secret));
		await assert.rejects(
			fake.call(fake.bridge.executeExpandUi, { stateId: base.stateId, ref: "@e2" }),
			/Scoped expansion encountered protected content.*observe_ui/,
		);
		assert.equal(readStoredOutput(peerPageRef, 0), undefined);
		assert.equal(fake.bridge.testing.savedState(peer.stateId), undefined);
		assert.equal(fake.bridge.testing.savedState(base.stateId), undefined);
		await assert.rejects(
			fake.call(fake.bridge.executeInspectUi, { stateId: base.stateId, ref: "@e3" }),
			/unavailable or was evicted/,
		);
		// Unrelated PID remains readable.
		const ok = await fake.call(fake.bridge.executeInspectUi, { stateId: unrelated.stateId, ref: "@e2" });
		assert.match(fake.text(ok), /Still readable/);
	});

	test("scoped reply with visualWithheldReason refuses the graft and revokes older states", async () => {
		const { fake } = await setupApp();
		fake.lookPayload = (request) =>
			request.scopeRef === "grp"
				? lookPayload({
						lookId: "scoped-withheld",
						image: false,
						window: { metadata: { visualWithheldReason: "protected_ax_unconfirmed" } },
						children: [wireButton("x", "Ok")],
					})
				: lookPayload({
						lookId: "full-base",
						image: false,
						children: [wireNode("grp", "AXGroup", "Group", { truncated: true })],
					});
		const base = await fake.observe();
		await assert.rejects(
			fake.call(fake.bridge.executeExpandUi, { stateId: base.stateId, ref: "@e2" }),
			/Scoped expansion encountered protected content/,
		);
		assert.equal(fake.bridge.testing.savedState(base.stateId), undefined);
	});

	test("a protected scoped reply rejected as aborted/stale still revokes unsafe peer states and @o pages", async () => {
		const { fake, pid } = await setupApp();
		fake.tree = [wireButton("old", largeText("stale-peer-"))];
		const peer = await fake.observe();
		const peerPageRef = extractOutputRef(peer.text);

		fake.lookPayload = (request) => {
			if (request.scopeRef === "grp") {
				return protectedLookPayload("scoped-stale-prot", "macos", request.target.windowId ?? pid * 10);
			}
			return lookPayload({
				lookId: "full-base",
				image: false,
				window: { windowId: request.target.windowId },
				children: [wireNode("grp", "AXGroup", "Group", { truncated: true })],
			});
		};
		const base = await fake.observe();
		const scoped = holdNextObserve();
		const controller = new AbortController();
		const expanding = fake.call(fake.bridge.executeExpandUi, { stateId: base.stateId, ref: "@e2" }, controller.signal);
		await scoped.started.promise;
		controller.abort();
		scoped.release.resolve();
		await assert.rejects(expanding, StateRevokedError);
		assert.equal(fake.bridge.testing.savedState(peer.stateId), undefined);
		assert.equal(fake.bridge.testing.savedState(base.stateId), undefined);
		assert.equal(readStoredOutput(peerPageRef, 0), undefined);
	});

	test("a protected scoped reply rejected for changed lookId still revokes unsafe peer states and @o pages", async () => {
		const { fake, pid } = await setupApp();
		fake.tree = [wireButton("old", largeText("look-peer-"))];
		const peer = await fake.observe();
		const peerPageRef = extractOutputRef(peer.text);
		fake.lookPayload = (request) =>
			request.scopeRef === "grp"
				? protectedLookPayload("scoped-changed-look", "macos", request.target.windowId ?? pid * 10)
				: lookPayload({
						lookId: "full-base",
						image: false,
						window: { windowId: request.target.windowId },
						children: [wireNode("grp", "AXGroup", "Group", { truncated: true })],
					});
		const base = await fake.observe();
		const scoped = holdNextObserve();
		const expanding = fake.call(fake.bridge.executeExpandUi, { stateId: base.stateId, ref: "@e2" });
		await scoped.started.promise;
		// Simulate another writer changing the stored state's lookId while the scoped look is in flight.
		const stored = fake.bridge.testing.savedState(base.stateId)!;
		assert.equal(stored.value.kind, "desktop");
		stored.value.look.lookId = "mutated-look";
		scoped.release.resolve();
		await assert.rejects(expanding, StateRevokedError);
		assert.equal(fake.bridge.testing.savedState(peer.stateId), undefined);
		assert.equal(fake.bridge.testing.savedState(base.stateId), undefined);
		assert.equal(readStoredOutput(peerPageRef, 0), undefined);
	});

	test("a clean scoped reply rejected as stale does not revoke peer states, and pre-fetch staleness skips observe", async () => {
		const { fake } = await setupApp();
		fake.lookPayload = (request) =>
			request.scopeRef === "grp"
				? lookPayload({
						lookId: "scoped-clean",
						image: false,
						children: [wireButton("child", "Safe")],
					})
				: lookPayload({
						lookId: "full-base",
						image: false,
						children: [wireNode("grp", "AXGroup", "Group", { truncated: true })],
					});
		const base = await fake.observe();
		const scoped = holdNextObserve();
		const expanding = fake.call(fake.bridge.executeExpandUi, { stateId: base.stateId, ref: "@e2" });
		await scoped.started.promise;
		const stored = fake.bridge.testing.savedState(base.stateId)!;
		assert.equal(stored.value.kind, "desktop");
		stored.value.look.lookId = "other-look";
		scoped.release.resolve();
		await assert.rejects(expanding, /State changed before the scoped expansion/);
		assert.ok(fake.bridge.testing.savedState(base.stateId));

		const looksBefore = fake.looks.length;
		await assert.rejects(
			fake.call(fake.bridge.executeExpandUi, { stateId: base.stateId, ref: "@e2" }),
			/State changed before the scoped expansion/,
		);
		assert.equal(fake.looks.length, looksBefore, "pre-fetch staleness skips calling observe");

		// A clean scoped reply whose base state is revoked while fetchLook is in flight fails with StateRevokedError.
		const sRevoked = await fake.observe();
		const revHold = holdNextObserve();
		const expandingRevoked = fake.call(fake.bridge.executeExpandUi, { stateId: sRevoked.stateId, ref: "@e2" });
		await revHold.started.promise;
		revocation.recordProtection(desktopScopeKey({ pid: fake.frontmostPid }));
		revHold.release.resolve();
		await assert.rejects(expandingRevoked, StateRevokedError);
	});

	test("Linux handle churn, titles, heuristic X11 pairing, and renumbered @e refs never exempt same-PID states", async () => {
		const pid = freshPid();
		const { fake } = await setupApp({ platform: "linux", pid });
		fake.lookPayload = (_request) =>
			lookPayload({
				lookId: "linux-1",
				image: false,
				window: {
					windowId: 100,
					rootRef: "@w1",
					metadata: { pairing: { confidence: "exact", score: 100 }, x11Pairing: "exact" },
				},
				children: [wireButton("a", largeText("linux-old-"))],
			});
		const oldState = await fake.observe();
		const oldPage = extractOutputRef(oldState.text);

		fake.roots = [
			desktopRoot({
				pid,
				appName: `App${pid}`,
				appId: "notes",
				windowId: 999,
				windowRef: "@w2",
				rootRef: "@w2",
				title: "Completely Different Title",
			}),
		];
		fake.frontmost = { appName: `App${pid}`, appId: "notes", pid, windowId: 999 };
		fake.lookPayload = () =>
			protectedLookPayload("linux-2", "linux", 999, {
				rootRef: "@w2",
				metadata: { pairing: { confidence: "exact", score: 100 }, x11Pairing: "exact" },
			});
		await fake.observe();
		assert.equal(fake.bridge.testing.savedState(oldState.stateId), undefined);
		assert.equal(readStoredOutput(oldPage, 0), undefined);
	});

	test("Windows isPassword scoped graft refuses and revokes older state and @o page", async () => {
		const pid = freshPid();
		const { fake } = await setupApp({ platform: "windows", pid });
		fake.tree = [wireButton("old", largeText("win-old-"))];
		const oldState = await fake.observe();
		const oldPage = extractOutputRef(oldState.text);

		fake.lookPayload = (request) =>
			request.scopeRef === "panel"
				? protectedLookPayload("win-scoped", "windows", request.target.windowId ?? pid * 10)
				: lookPayload({
						lookId: "win-base",
						image: false,
						window: { windowId: pid * 10, rootRef: `ax:w${pid}` },
						children: [wireNode("panel", "pane", "Panel", { truncated: true })],
					});
		const base = await fake.observe();
		await assert.rejects(
			fake.call(fake.bridge.executeExpandUi, { stateId: base.stateId, ref: "@e2" }),
			/Scoped expansion encountered protected content/,
		);
		assert.equal(fake.bridge.testing.savedState(oldState.stateId), undefined);
		assert.equal(fake.bridge.testing.savedState(base.stateId), undefined);
		assert.equal(readStoredOutput(oldPage, 0), undefined);
	});
});

describe("withheld writes, mid-flight revocations, errors, and session resets", () => {
	test("cached queries never write savedStates or outline-store", async () => {
		const { fake } = await setupApp();
		fake.tree = [wireButton("b", "Save")];
		const observed = await fake.observe();
		const beforeFiles = outlineEntries();
		const saveSpy = vi.spyOn(SavedStates.prototype, "saveDesktop");
		onTestFinished(() => saveSpy.mockRestore());
		await fake.call(fake.bridge.executeSearchUi, { stateId: observed.stateId, text: "Save" });
		await fake.call(fake.bridge.executeExpandUi, { stateId: observed.stateId, ref: "@e2" });
		await fake.call(fake.bridge.executeInspectUi, { stateId: observed.stateId, ref: "@e2" });
		await fake.call(fake.bridge.executeReadText, { stateId: observed.stateId, ref: "@e2" });
		assert.equal(saveSpy.mock.calls.length, 0);
		assert.deepEqual(outlineEntries(), beforeFiles);
	});

	test("discarded protected post-act capture restores base provenance so terminalDesktopActionResult fails closed", async () => {
		const { fake, pid } = await setupApp();
		fake.chromeApps.add(`App${pid}`);
		fake.tree = [wireButton("b", "Save")];
		const base = await fake.observe();
		fake.lookPayload = (request) => protectedLookPayload("post-act-prot", "macos", request.target.windowId ?? pid * 10);
		cdpMocks.cdpTabForWindow.mockRejectedValueOnce(new Error("cdp console failed"));
		onTestFinished(() => {
			cdpMocks.cdpTabForWindow.mockReset();
		});
		const beforeFiles = outlineEntries();
		await assert.rejects(
			fake.call(fake.bridge.executeAct, { stateId: base.stateId, actions: [{ action: "press", ref: "@e2" }] }),
			StateRevokedError,
		);
		assert.equal(fake.bridge.testing.savedState(base.stateId), undefined);
		assert.deepEqual(outlineEntries(), beforeFiles);
	});

	test("read_text, search_ui OCR escalation, wait_for, and act_ui refuse states revoked mid-flight", async () => {
		const { fake, pid } = await setupApp();
		const scope = desktopScopeKey({ pid });
		fake.readText = { requested: "auto", executed: false };
		fake.tree = [wireNode("t", "AXStaticText", "Notes", { value: "hello" })];
		const observed = await fake.observe();

		// Revoke while listRoots is awaited before read_text, wait_for, search_ui OCR, or act_ui.
		const origListRoots = fake.listRootsHook;
		const revokeOnce = () => {
			fake.listRootsHook = async (query) => {
				fake.listRootsHook = origListRoots;
				revocation.recordProtection(scope);
				return await origListRoots?.(query);
			};
		};

		// Queue read_text behind a protected observe_ui on the same PID so readAt rejects before native readText runs.
		const held = holdNextObserve();
		fake.lookPayload = (request) => protectedLookPayload("queue-prot", "macos", request.target.windowId ?? pid * 10);
		const protecting = fake.call(fake.bridge.executeObserve, { mode: "semantic" });
		await held.started.promise;
		const readyBefore = fake.readyCalls;
		const reading = fake.call(fake.bridge.executeReadText, { stateId: observed.stateId, ref: "@e2" });
		await vi.waitFor(() => {
			assert.ok(fake.readyCalls > readyBefore);
		});
		held.release.resolve();
		await protecting;
		held.restore();
		await assert.rejects(reading, StateRevokedError);
		assert.equal(fake.readTexts.length, 0);
		fake.lookPayload = undefined;

		const s2 = await fake.observe();
		const looksBefore = fake.looks.length;
		revokeOnce();
		await assert.rejects(
			fake.call(fake.bridge.executeSearchUi, { stateId: s2.stateId, text: "missing" }),
			StateRevokedError,
		);
		assert.equal(fake.looks.length, looksBefore);

		const s3 = await fake.observe();
		const waitsBefore = fake.waits.length;
		revokeOnce();
		await assert.rejects(
			fake.call(fake.bridge.executeWaitFor, { stateId: s3.stateId, text: "Notes", until: "absent" }),
			StateRevokedError,
		);
		assert.equal(fake.waits.length, waitsBefore);

		fake.tree = [wireButton("b", "Save")];
		const s4 = await fake.observe();
		const actsBefore = fake.actCalls.length;
		revokeOnce();
		await assert.rejects(
			fake.call(fake.bridge.executeAct, { stateId: s4.stateId, actions: [{ action: "press", ref: "@e2" }] }),
			StateRevokedError,
		);
		assert.equal(fake.actCalls.length, actsBefore);
	});

	test("errors from revoked states drop cached text and skip @o overflow storage; allowed large errors are purged on revoke", async () => {
		const { fake, pid } = await setupApp();
		const scope = desktopScopeKey({ pid });
		const observed = await fake.observe();
		const secretError = largeText("ERROR-CACHED-SECRET-");

		fake.readTextResult = async () => {
			throw new Error(secretError);
		};
		let allowedErr: unknown;
		try {
			await fake.call(fake.bridge.executeReadText, { stateId: observed.stateId, ref: "@e2" });
		} catch (error) {
			allowedErr = error;
		}
		assert.ok(allowedErr instanceof Error);
		const errRef = extractOutputRef(allowedErr.message);
		assert.ok(readStoredOutput(errRef, 0));

		fake.readTextResult = async () => {
			revocation.recordProtection(scope);
			throw new Error(secretError);
		};
		const s2 = await fake.observe();
		await assert.rejects(
			fake.call(fake.bridge.executeReadText, { stateId: s2.stateId, ref: "@e2" }),
			(error: unknown) => {
				assert.ok(error instanceof StateRevokedError);
				assert.ok(!error.message.includes("ERROR-CACHED-SECRET-"));
				return true;
			},
		);
		assert.equal(readStoredOutput(errRef, 0), undefined);
	});

	test("same-process session resets preserve monotone revocation history and unrelated PIDs still restore", async () => {
		const pid = freshPid();
		const otherPid = freshPid();
		const { fake } = await setupApp({
			pid,
			extraRoots: [{ pid: otherPid, windowId: otherPid * 10 }],
		});
		const found = await fake.call(fake.bridge.executeFind, {});
		const ref1 = found.details.windows.find((w) => w.pid === pid)!.windowRef;
		const ref2 = found.details.windows.find((w) => w.pid === otherPid)!.windowRef;
		const s1 = await fake.observe({ root: ref1 });
		const s2 = await fake.observe({ root: ref2 });
		const branch = [s1.result.details, s2.result.details].map((details) => ({
			type: "message",
			message: { role: "toolResult", toolName: "observe_ui", details: JSON.parse(JSON.stringify(details)) },
		}));

		revocation.recordProtection(desktopScopeKey({ pid }));
		await fake.bridge.shutdownComputerUseSession();
		fake.bridge.reconstructStateFromBranch({
			...fake.ctx,
			sessionManager: { getBranch: () => branch },
		} as unknown as ExtensionContext);

		assert.equal(fake.bridge.testing.savedState(s1.stateId), undefined);
		assert.ok(fake.bridge.testing.savedState(s2.stateId));
		const fresh = await fake.observe();
		assert.ok(fake.bridge.testing.savedState(fresh.stateId));
	});

	test("finalizeDelivery fails closed on missing provenance and stale non-protected graft commits", async () => {
		const { fake } = await setupApp();
		assert.throws(
			() =>
				fake.bridge.testing.finalizeDelivery(
					"observe_ui",
					{ content: [{ type: "text", text: "x" }], details: {} },
					{ provenances: [] },
				),
			StateRevokedError,
		);
		const observed = await fake.observe();
		const stored = fake.bridge.testing.savedState(observed.stateId)!;
		assert.equal(stored.value.kind, "desktop");
		const lookId = stored.value.look.lookId;
		assert.throws(
			() =>
				fake.bridge.testing.finalizeDelivery(
					"expand_ui",
					{ content: [{ type: "text", text: "x" }], details: {} },
					{
						provenances: [stored.provenance],
						desktopCommit: {
							state: fake.bridge.testing.runInOperation(() => ({})),
							stateId: observed.stateId,
							resourceKey: stored.resourceKey,
							epoch: stored.epoch,
							provenance: stored.provenance!,
							previousProvenances: [stored.provenance],
							saveOutline: false,
							expectedLookId: "wrong-look-id",
						},
					},
				),
			/State changed before the scoped expansion/,
		);
		const aborted = new AbortController();
		aborted.abort();
		assert.throws(
			() =>
				fake.bridge.testing.finalizeDelivery(
					"expand_ui",
					{ content: [{ type: "text", text: "x" }], details: {} },
					{
						provenances: [stored.provenance],
						desktopCommit: {
							state: fake.bridge.testing.runInOperation(() => ({})),
							stateId: observed.stateId,
							resourceKey: stored.resourceKey,
							epoch: stored.epoch,
							provenance: stored.provenance!,
							previousProvenances: [stored.provenance],
							saveOutline: false,
							expectedLookId: lookId,
							signal: aborted.signal,
						},
					},
				),
			/Operation aborted/,
		);
	});

	test("legitimate act_ui and read_text succeed without revocation", async () => {
		const { fake } = await setupApp();
		fake.tree = [wireButton("b", "Save")];
		fake.readTextResult = async () => ({ text: "ok", offset: 0, limit: 100, totalChars: 2, hasMore: false });
		const observed = await fake.observe();
		const read = await fake.call(fake.bridge.executeReadText, { stateId: observed.stateId, ref: "@e2" });
		assert.match(fake.text(read), /ok/);
		const acted = await fake.call(fake.bridge.executeAct, {
			stateId: observed.stateId,
			actions: [{ action: "press", ref: "@e2" }],
		});
		const nextId = desktopDetails(acted).capture.stateId;
		assert.ok(fake.bridge.testing.savedState(nextId));
	});

	test("schema-bypassing observe_ui preserves stateId provenance and fails closed if revoked before fetchLook", async () => {
		const { fake, pid } = await setupApp();
		const scope = desktopScopeKey({ pid });
		const s1 = await fake.observe();
		const origListRoots = fake.listRootsHook;
		fake.listRootsHook = async (query) => {
			fake.listRootsHook = origListRoots;
			revocation.recordProtection(scope);
			return await origListRoots?.(query);
		};
		const looksBefore = fake.looks.length;
		const bypassParams = Object.assign({ mode: "semantic" as const }, { stateId: s1.stateId });
		await assert.rejects(fake.call(fake.bridge.executeObserve, bypassParams), StateRevokedError);
		assert.equal(fake.looks.length, looksBefore);
	});

	test("wait_for and act_ui reject clean follow-up looks when an external global revocation lands before recordLook", async () => {
		const { fake } = await setupApp();
		fake.tree = [wireButton("b", "Save")];
		const saveSpy = vi.spyOn(SavedStates.prototype, "saveDesktop");
		onTestFinished(() => saveSpy.mockRestore());

		const original = currentPlatformBackend.observe;
		const revokeDuringNextObserve = (onRevoked?: () => void) => {
			const spy = vi.spyOn(currentPlatformBackend, "observe").mockImplementationOnce(async (request, opts) => {
				const result = await original(request, opts);
				revocation.recordProtection(desktopScopeKey({ pid: 0 }));
				onRevoked?.();
				return result;
			});
			onTestFinished(() => spy.mockRestore());
		};

		const s1 = await fake.observe();
		const filesBeforeWait = outlineEntries();
		saveSpy.mockClear();
		revokeDuringNextObserve();
		await assert.rejects(
			fake.call(fake.bridge.executeWaitFor, { stateId: s1.stateId, text: "Save", until: "present" }),
			StateRevokedError,
		);
		assert.equal(fake.bridge.testing.savedState(s1.stateId), undefined);
		assert.equal(saveSpy.mock.calls.length, 0);
		assert.deepEqual(outlineEntries(), filesBeforeWait);

		const s2 = await fake.observe();
		const filesBeforeAct = outlineEntries();
		saveSpy.mockClear();
		let listRootsAfterRevoke = 0;
		let revoked = false;
		const origListRoots = fake.listRootsHook;
		fake.listRootsHook = async (query) => {
			if (revoked) listRootsAfterRevoke += 1;
			return await origListRoots?.(query);
		};
		revokeDuringNextObserve(() => {
			revoked = true;
		});
		await assert.rejects(
			fake.call(fake.bridge.executeAct, {
				stateId: s2.stateId,
				actions: [{ action: "press", ref: "@e2" }],
				expect: { text: "Save" },
			}),
			StateRevokedError,
		);
		assert.equal(fake.bridge.testing.savedState(s2.stateId), undefined);
		assert.equal(saveSpy.mock.calls.length, 0);
		assert.deepEqual(outlineEntries(), filesBeforeAct);
		assert.equal(listRootsAfterRevoke, 0, "StateRevokedError skips fallback listRoots probes");
	});

	test("find_roots oversized output uses unscoped provenance and invalid-PID protection revokes globally", async () => {
		const { fake } = await setupApp();
		const observed = await fake.observe();
		const largeFind = Array.from({ length: 12 }, (_, i) =>
			desktopRoot({ pid: 30_000 + i, appName: `App${i}`, title: "x".repeat(5000) }),
		);
		fake.listRootsHook = async (query) => (query.pid ? undefined : largeFind);
		const listed = await fake.call(fake.bridge.executeFind, {});
		const findPageRef = extractOutputRef(fake.text(listed));
		assert.ok(readStoredOutput(findPageRef, 0));
		assert.ok(fake.bridge.testing.savedState(observed.stateId));
		// Invalid PID protection records `"global"` and revokes every desktop state and unscoped @o page.
		revocation.recordProtection(desktopScopeKey({ pid: 0 }));
		assert.equal(fake.bridge.testing.savedState(observed.stateId), undefined);
		assert.equal(readStoredOutput(findPageRef, 0), undefined);
		const fresh = await fake.observe();
		assert.ok(fake.bridge.testing.savedState(fresh.stateId));
	});

	test("recordProtection and recordLook reject invalid scope keys", () => {
		const registry = new RevocationRegistry();
		for (const bad of ["", "desktop-pid:0", "desktop-pid:-1", "cdp:   ", "bogus", 42]) {
			assert.throws(() => registry.recordProtection(bad as "global"), TypeError);
		}
		for (const bad of ["", "desktop-pid:0", "cdp:tab1", "bogus", 42]) {
			assert.throws(() => registry.recordLook(bad as "global", undefined), TypeError);
		}
	});

	test("fresh observe_ui fails closed when overlapping global or desktop revocation lands during fetchLook", async () => {
		const pid = freshPid();
		const otherPid = freshPid();
		const { fake } = await setupApp({ pid });
		const saveSpy = vi.spyOn(SavedStates.prototype, "saveDesktop");
		onTestFinished(() => saveSpy.mockRestore());

		// Valid-PID fresh observe overlapped by `"global"` revocation; clean reply must not persist.
		const filesBeforeClean = outlineEntries();
		saveSpy.mockClear();
		const original = currentPlatformBackend.observe;
		const globalRevokeOnce = vi.spyOn(currentPlatformBackend, "observe").mockImplementationOnce(async (req, opts) => {
			const result = await original(req, opts);
			revocation.recordProtection("global");
			return result;
		});
		onTestFinished(() => globalRevokeOnce.mockRestore());
		await assert.rejects(fake.observe(), StateRevokedError);
		assert.equal(saveSpy.mock.calls.length, 0);
		assert.deepEqual(outlineEntries(), filesBeforeClean);

		// Valid-PID fresh observe overlapped by `"global"` revocation where in-flight look is protected:
		// watermark must still advance beyond the external `"global"` revocation before failing closed.
		const probeState = await fake.observe();
		const priorProvenance = fake.bridge.testing.savedState(probeState.stateId)?.provenance;
		assert.ok(priorProvenance);
		let externalGen = 0;
		const savedTree = fake.tree;
		fake.tree = [wireNode("pwd", "AXSecureTextField", "secret-label")];
		const globalThenProtected = vi
			.spyOn(currentPlatformBackend, "observe")
			.mockImplementationOnce(async (req, opts) => {
				externalGen = revocation.recordProtection("global");
				return await original(req, opts);
			});
		onTestFinished(() => globalThenProtected.mockRestore());
		saveSpy.mockClear();
		await assert.rejects(fake.observe(), StateRevokedError);
		fake.tree = savedTree;
		assert.equal(saveSpy.mock.calls.length, 0);
		assert.equal(revocation.isAllowed(priorProvenance), false);
		assert.equal(
			revocation.isAllowed(revocation.desktopProvenance(desktopScopeKey({ pid }), externalGen)),
			false,
			"protected in-flight look must still advance the scope watermark past the external revocation",
		);

		// Invalid-PID (`"global"`) fresh observe overlapped by a `desktop-pid:<other>` revocation.
		const invalidRoot = desktopRoot({ pid: 0, appName: "NoPid", windowRef: "ax:nopid", windowId: 777, title: "X" });
		fake.frontmostPid = 0;
		fake.frontmost = { appName: "NoPid", pid: 0, windowId: 777 };
		fake.listRootsHook = async () => [invalidRoot];
		const desktopRevokeOnce = vi.spyOn(currentPlatformBackend, "observe").mockImplementationOnce(async (req, opts) => {
			const result = await original(req, opts);
			revocation.recordProtection(desktopScopeKey({ pid: otherPid }));
			return result;
		});
		onTestFinished(() => desktopRevokeOnce.mockRestore());
		saveSpy.mockClear();
		const filesBeforeInvalid = outlineEntries();
		await assert.rejects(fake.observe(), StateRevokedError);
		assert.equal(saveSpy.mock.calls.length, 0);
		assert.deepEqual(outlineEntries(), filesBeforeInvalid);
	});

	test("read_text re-checks revocation after target revalidation before calling readText RPC", async () => {
		const pid = freshPid();
		const { fake } = await setupApp({ platform: "windows", pid });
		fake.tree = [wireButton("b", "Save")];
		let readTextCalls = 0;
		fake.readTextResult = async () => {
			readTextCalls += 1;
			return { text: "secret", offset: 0, limit: 100, totalChars: 6, hasMore: false };
		};
		const observed = await fake.observe();
		const origListRoots = fake.listRootsHook;
		let armed = true;
		fake.listRootsHook = async (query) => {
			const roots = await origListRoots?.(query);
			if (armed) {
				armed = false;
				revocation.recordProtection(desktopScopeKey({ pid }));
			}
			return roots;
		};
		await assert.rejects(
			fake.call(fake.bridge.executeReadText, { stateId: observed.stateId, ref: "@e2" }),
			StateRevokedError,
		);
		assert.equal(readTextCalls, 0);
	});
});
