import assert from "node:assert/strict";
import fs from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, onTestFinished, test, vi } from "vitest";
import {
	hasVerifiedAncestorContinuity,
	parseVerifiedNodeIdentity,
	sameVerifiedNodeIdentity,
	type VerifiedNodeIdentity,
	verifiedNodeIdentityKey,
	verifiedRootInstanceKey,
} from "../src/node-identity.ts";
import {
	graftScopedOutline,
	type LookResponse,
	type OutlineNode,
	parseLookResponse,
	restoreOutline,
	serializeOutline,
} from "../src/outline.ts";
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
	MAX_TRACKED_PROTECTED_NODES_PER_SCOPE,
	RevocationRegistry,
	revocation,
	StateRevokedError,
} from "../src/revocation.ts";
import { SavedStates } from "../src/state.ts";
import { changesBetween } from "../src/view.ts";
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

function makeIdentity(token: string, overrides: Partial<VerifiedNodeIdentity> = {}): VerifiedNodeIdentity {
	return {
		source: "macos-ax-element",
		epoch: "ep1",
		rootInstance: "root-1",
		token,
		verified: true,
		...overrides,
	};
}

function makeParsedLook(
	lookId: string,
	children: Record<string, unknown>[],
	options: {
		rootIdentity?: unknown;
		rootRole?: string;
		rootRect?: { x: number; y: number; w: number; h: number };
		rootTruncated?: boolean;
		window?: Record<string, unknown>;
	} = {},
): LookResponse {
	return parseLookResponse({
		lookId,
		capturedAt: 1,
		window: {
			windowId: 100,
			framePoints: { x: 0, y: 0, w: 400, h: 300 },
			scaleFactor: 1,
			isModal: false,
			role: options.rootRole ?? "AXWindow",
			subrole: "",
			...options.window,
		},
		outline: wireNode("root", options.rootRole ?? "AXWindow", "Main", {
			...(options.rootIdentity !== undefined ? { nodeIdentity: options.rootIdentity } : {}),
			...(options.rootRect ? { rect: options.rootRect } : { rect: { x: 0, y: 0, w: 400, h: 300 } }),
			...(options.rootTruncated ? { truncated: true } : {}),
			children,
		}),
		timings: {},
	});
}

describe("cross-look node identity seam (#1924 / #1906)", () => {
	test("validates VerifiedNodeIdentity strictly and exposes #1906 continuity predicates", () => {
		for (const source of ["macos-ax-element", "windows-uia-runtime-id", "linux-atspi-element"] as const) {
			const parsed = parseVerifiedNodeIdentity({
				source,
				epoch: "ep-1",
				rootInstance: "r-1",
				token: "t-1",
				verified: true,
				extraIgnored: "drop-me",
			});
			assert.deepEqual(parsed, { source, epoch: "ep-1", rootInstance: "r-1", token: "t-1", verified: true });
			assert.equal("extraIgnored" in parsed!, false);
		}
		for (const bad of [
			undefined,
			null,
			"tok",
			42,
			[],
			{ ...makeIdentity("t"), verified: false },
			{ ...makeIdentity("t"), verified: "true" },
			{ ...makeIdentity("t"), source: "@e" },
			{ ...makeIdentity("t"), source: "wireRef" },
			{ ...makeIdentity("t"), source: 123 },
			{ ...makeIdentity("t"), epoch: "" },
			{ ...makeIdentity("t"), epoch: " ep1" },
			{ ...makeIdentity("t"), rootInstance: "root-1 " },
			{ ...makeIdentity("t"), token: "" },
			{ ...makeIdentity("t"), token: 99 },
		]) {
			assert.equal(parseVerifiedNodeIdentity(bad), undefined);
		}

		const a = makeIdentity("e", { epoch: "b:c", rootInstance: "d" });
		const b = makeIdentity("e", { epoch: "b", rootInstance: "c:d" });
		assert.notEqual(verifiedNodeIdentityKey(a), verifiedNodeIdentityKey(b));
		assert.notEqual(verifiedRootInstanceKey(a), verifiedRootInstanceKey(b));

		const id = makeIdentity("tok-1");
		assert.equal(sameVerifiedNodeIdentity(id, { ...id }), true);
		assert.equal(sameVerifiedNodeIdentity(undefined, id), false);
		assert.equal(sameVerifiedNodeIdentity(id, undefined), false);
		assert.equal(sameVerifiedNodeIdentity(id, makeIdentity("tok-2")), false);
		assert.equal(sameVerifiedNodeIdentity(id, makeIdentity("tok-1", { epoch: "ep2" })), false);
		assert.equal(sameVerifiedNodeIdentity(id, makeIdentity("tok-1", { rootInstance: "root-2" })), false);
		assert.equal(sameVerifiedNodeIdentity(id, makeIdentity("tok-1", { source: "windows-uia-runtime-id" })), false);

		const root = makeIdentity("tok-root");
		const panel = makeIdentity("tok-panel");
		const otherRootPanel = makeIdentity("tok-panel", { rootInstance: "root-2" });
		assert.equal(hasVerifiedAncestorContinuity([], []), false);
		assert.equal(hasVerifiedAncestorContinuity([{ nodeIdentity: root }], []), false);
		assert.equal(
			hasVerifiedAncestorContinuity(
				[{ nodeIdentity: root }, { nodeIdentity: panel }],
				[{ nodeIdentity: root }, { nodeIdentity: panel }],
			),
			true,
		);
		assert.equal(hasVerifiedAncestorContinuity([{ nodeIdentity: undefined }], [{ nodeIdentity: root }]), false);
		assert.equal(hasVerifiedAncestorContinuity([{ nodeIdentity: root }], [{ nodeIdentity: undefined }]), false);
		assert.equal(
			hasVerifiedAncestorContinuity(
				[{ nodeIdentity: root }, { nodeIdentity: otherRootPanel }],
				[{ nodeIdentity: root }, { nodeIdentity: otherRootPanel }],
			),
			false,
		);
		assert.equal(
			hasVerifiedAncestorContinuity(
				[{ nodeIdentity: root }, { nodeIdentity: panel }],
				[{ nodeIdentity: root }, { nodeIdentity: makeIdentity("tok-lookalike") }],
			),
			false,
		);
		assert.equal(
			hasVerifiedAncestorContinuity(
				[{ nodeIdentity: root }, { nodeIdentity: root }],
				[{ nodeIdentity: root }, { nodeIdentity: root }],
			),
			false,
			"duplicate tokens inside an ancestor chain fail closed",
		);
	});

	test("outline parsing, restoration, redaction, graft copying, and diffs handle nodeIdentity safely", () => {
		const rootId = makeIdentity("tok-root");
		const btnId = makeIdentity("tok-btn");
		const look = makeParsedLook(
			"l-id",
			[
				wireButton("b1", "Ok", { nodeIdentity: btnId }),
				wireButton("b2", "Bad", { nodeIdentity: { source: "title", token: "x", verified: true } }),
			],
			{ rootIdentity: rootId },
		);
		assert.deepEqual(look.parsedOutline!.nodes[1].nodeIdentity, btnId);
		assert.equal(look.parsedOutline!.nodes[2].nodeIdentity, undefined);

		const serialized = serializeOutline(look.parsedOutline!);
		// Inject malformed and unconfirmed nodes into untrusted JSON before restoring.
		serialized.root.children[0].unconfirmed = true;
		(serialized.root.children[1] as { nodeIdentity?: unknown }).nodeIdentity = { verified: false };
		const restored = restoreOutline(serialized);
		assert.deepEqual(restored.root.nodeIdentity, rootId);
		assert.equal(restored.root.children[0].nodeIdentity, undefined, "unconfirmed redaction clears nodeIdentity");
		assert.equal(restored.root.children[1].nodeIdentity, undefined, "malformed restored nodeIdentity is dropped");

		const changedIdLook = makeParsedLook(
			"l-id-2",
			[wireButton("b1", "Ok", { nodeIdentity: makeIdentity("tok-btn-other") }), wireButton("b2", "Bad")],
			{ rootIdentity: rootId },
		);
		assert.equal(changesBetween(look.parsedOutline!, changedIdLook.parsedOutline!).changedNodeCount, 0);

		const graftTarget = makeParsedLook(
			"g-base",
			[wireNode("p", "AXGroup", "Panel", { nodeIdentity: btnId, truncated: true })],
			{
				rootIdentity: rootId,
			},
		).parsedOutline!;
		const graftWithoutId = makeParsedLook("g-sub-1", [], { rootRole: "AXGroup" }).parsedOutline!;
		graftScopedOutline(graftTarget, "@e2", graftWithoutId);
		assert.equal(graftTarget.root.children[0].nodeIdentity, undefined);
		const graftWithId = makeParsedLook("g-sub-2", [], { rootRole: "AXGroup", rootIdentity: btnId }).parsedOutline!;
		graftScopedOutline(graftTarget, "@e2", graftWithId);
		assert.deepEqual(graftTarget.root.children[0].nodeIdentity, btnId);
	});
});

describe("cross-look node identity narrowing (#1924)", () => {
	test("positive: already-protected node with proven identity leaves unrelated same-PID state readable across ref renumbering", async () => {
		const pid = freshPid();
		const { fake } = await setupApp({
			pid,
			extraRoots: [{ pid, windowId: pid * 10 + 2, windowRef: `ax:w${pid}-b`, title: "Secondary" }],
		});
		const found = await fake.call(fake.bridge.executeFind, {});
		const rootA = found.details.windows.find((w) => w.windowId === pid * 10)!.windowRef;
		const rootB = found.details.windows.find((w) => w.windowId === pid * 10 + 2)!.windowRef;
		const rootId = makeIdentity("tok-root-a");
		const pwdId = makeIdentity("tok-pwd-a");

		// L0: clean observation before protection is established (must be revoked by L1).
		fake.tree = [wireButton("old", largeText("before-establish-"))];
		const l0 = await fake.observe({ root: rootB });
		const l0Page = extractOutputRef(l0.text);

		// L1: establishes tok-pwd-a as protected and revokes L0.
		fake.lookPayload = (request) =>
			parseableRootPayload("l1", request.target.windowId ?? pid * 10, rootId, [
				wireNode("e1-pwd", "AXSecureTextField", "secret", {
					nodeIdentity: pwdId,
					rect: { x: 10, y: 10, w: 80, h: 24 },
				}),
			]);
		const l1 = await fake.observe({ root: rootA });
		assert.equal(fake.bridge.testing.savedState(l0.stateId), undefined);
		assert.equal(readStoredOutput(l0Page, 0), undefined);

		// Unrelated clean look on rootB captured after L1 established tok-pwd-a.
		fake.lookPayload = undefined;
		fake.tree = [wireButton("safe", largeText("unrelated-safe-"))];
		const unrelated = await fake.observe({ root: rootB });
		const unrelatedPage = extractOutputRef(unrelated.text);

		// Unrelated PID revocation must not invalidate this PID's established history.
		revocation.recordProtection(desktopScopeKey({ pid: freshPid() }));

		// L2: extra sibling button shifts pwd from @e2 to @e3 and changes wireRef; identity/safety unchanged.
		fake.lookPayload = (request) =>
			parseableRootPayload("l2", request.target.windowId ?? pid * 10, rootId, [
				wireButton("e1-new-btn", "Inserted", { nodeIdentity: makeIdentity("tok-btn-new") }),
				wireNode("e1-pwd-renumbered", "AXSecureTextField", "secret", {
					nodeIdentity: pwdId,
					rect: { x: 10, y: 10, w: 80, h: 24 },
				}),
			]);
		const l2 = await fake.observe({ root: rootA });
		assert.ok(fake.bridge.testing.savedState(l2.stateId));
		assert.ok(fake.bridge.testing.savedState(unrelated.stateId), "unrelated same-PID state stays readable");
		assert.ok(fake.bridge.testing.savedState(l1.stateId), "prior protected state stays readable");
		assert.ok(readStoredOutput(unrelatedPage, 0), "unrelated @o page stays readable");
		const inspected = await fake.call(fake.bridge.executeInspectUi, { stateId: unrelated.stateId, ref: "@e2" });
		assert.match(fake.text(inspected), /unrelated-safe-/);
	});

	test("negative: scoped expand_ui graft never narrows even for an already-protected verified node", async () => {
		const pid = freshPid();
		const { fake } = await setupApp({
			pid,
			extraRoots: [{ pid, windowId: pid * 10 + 2, windowRef: `ax:w${pid}-b`, title: "Secondary" }],
		});
		const found = await fake.call(fake.bridge.executeFind, {});
		const rootA = found.details.windows.find((w) => w.windowId === pid * 10)!.windowRef;
		const rootB = found.details.windows.find((w) => w.windowId === pid * 10 + 2)!.windowRef;
		const rootId = makeIdentity("tok-root-a");
		const pwdId = makeIdentity("tok-pwd-a");

		// Establish tok-pwd-a on a full look.
		fake.lookPayload = (request) =>
			parseableRootPayload("g-init", request.target.windowId ?? pid * 10, rootId, [
				wireNode("pwd", "AXSecureTextField", "secret", {
					nodeIdentity: pwdId,
					rect: { x: 10, y: 10, w: 80, h: 24 },
				}),
			]);
		await fake.observe({ root: rootA });

		fake.lookPayload = undefined;
		fake.tree = [wireButton("safe", largeText("graft-peer-"))];
		const peer = await fake.observe({ root: rootB });
		const peerPage = extractOutputRef(peer.text);

		fake.lookPayload = (request) =>
			request.scopeRef === "grp"
				? {
						...lookPayload({ lookId: "g-scoped", image: false, window: { windowId: request.target.windowId } }),
						outline: wireNode("grp", "AXGroup", "Group", {
							nodeIdentity: rootId,
							rect: { x: 0, y: 0, w: 400, h: 300 },
							children: [
								wireNode("pwd", "AXSecureTextField", "secret", {
									nodeIdentity: pwdId,
									rect: { x: 10, y: 10, w: 80, h: 24 },
								}),
							],
						}),
					}
				: parseableRootPayload("g-base", request.target.windowId ?? pid * 10, rootId, [
						wireNode("grp", "AXGroup", "Group", { truncated: true }),
					]);
		const base = await fake.observe({ root: rootA });
		await assert.rejects(
			fake.call(fake.bridge.executeExpandUi, { stateId: base.stateId, ref: "@e2" }),
			/Scoped expansion encountered protected content/,
		);
		assert.equal(fake.bridge.testing.savedState(peer.stateId), undefined);
		assert.equal(readStoredOutput(peerPage, 0), undefined);
	});

	test("negative: ref renumbering, replacement, moved nodes, ambiguous, reused, conflicting, incomplete, and cap limits revoke conservatively", () => {
		const registry = new RevocationRegistry();
		const scope = "desktop-pid:42" as const;
		const rootId = makeIdentity("tok-root");
		const pwdId = makeIdentity("tok-pwd");
		const rect = { x: 10, y: 10, w: 80, h: 24 };
		const pwdChild = (overrides: Record<string, unknown> = {}) =>
			wireNode("w1", "AXSecureTextField", "secret", { nodeIdentity: pwdId, rect, ...overrides });
		const establish = (reg = registry, s: typeof scope | "global" = scope) =>
			reg.recordLook(s, makeParsedLook("init", [pwdChild()], { rootIdentity: rootId }), { allowNarrowing: true });

		// Default allowNarrowing is false (never narrows without explicit full-look opt-in), both before and after history exists.
		assert.equal(registry.recordLook(scope, undefined).revoked, true);
		assert.equal(
			registry.recordLook(scope, makeParsedLook("pre-default", [pwdChild()], { rootIdentity: rootId })).revoked,
			true,
		);
		const e1 = establish();
		assert.equal(e1.protected, true);
		assert.equal(e1.revoked, true);
		assert.equal(e1.narrowed, false);
		const defaultCall = registry.recordLook(scope, makeParsedLook("def", [pwdChild()], { rootIdentity: rootId }));
		assert.equal(defaultCall.revoked, true);
		assert.equal(defaultCall.narrowed, false);

		// Re-establish after default-conservative revocation; verify matching full look narrows.
		const e2 = establish();
		const ok = registry.recordLook(scope, makeParsedLook("ok", [pwdChild()], { rootIdentity: rootId }), {
			allowNarrowing: true,
		});
		assert.equal(ok.narrowed, true);
		assert.equal(ok.revoked, false);
		assert.equal(ok.generation, e2.generation);

		// Protected root node itself (no ancestors) narrows when identity, classification, and rect match.
		const rootReg = new RevocationRegistry();
		const rootProt = () =>
			makeParsedLook("rp", [], { rootRole: "AXSecureTextField", rootIdentity: pwdId, rootRect: rect });
		rootReg.recordLook(scope, rootProt(), { allowNarrowing: true });
		assert.equal(rootReg.recordLook(scope, rootProt(), { allowNarrowing: true }).narrowed, true);

		// Global scope never narrows.
		const globalReg = new RevocationRegistry();
		globalReg.recordLook("global", makeParsedLook("g1", [pwdChild()], { rootIdentity: rootId }), {
			allowNarrowing: true,
		});
		assert.equal(
			globalReg.recordLook("global", makeParsedLook("g2", [pwdChild()], { rootIdentity: rootId }), {
				allowNarrowing: true,
			}).narrowed,
			false,
		);

		// @e equality / missing nodeIdentity / ref renumbering without identity / replacement token.
		for (const look of [
			makeParsedLook("no-id", [wireNode("w1", "AXSecureTextField", "secret", { rect })], { rootIdentity: rootId }),
			makeParsedLook(
				"renum-no-id",
				[wireButton("b0", "Shift"), wireNode("w1", "AXSecureTextField", "secret", { rect })],
				{ rootIdentity: rootId },
			),
			makeParsedLook("replaced", [pwdChild({ nodeIdentity: makeIdentity("tok-pwd-2") })], { rootIdentity: rootId }),
			makeParsedLook("extra-unproven", [pwdChild(), wireNode("u", "AXSecureTextField", "other", { rect })], {
				rootIdentity: rootId,
			}),
			// Moved rect, missing rect, zero-area rect, non-finite rect.
			makeParsedLook("moved-rect", [pwdChild({ rect: { x: 25, y: 10, w: 80, h: 24 } })], { rootIdentity: rootId }),
			makeParsedLook("no-rect", [pwdChild({ rect: undefined })], { rootIdentity: rootId }),
			makeParsedLook("zero-rect", [pwdChild({ rect: { x: 10, y: 10, w: 0, h: 24 } })], { rootIdentity: rootId }),
			// Reparented under a new container or missing ancestor identity or mismatched ancestor rootInstance.
			makeParsedLook(
				"reparented",
				[wireNode("panel", "AXGroup", "Panel", { nodeIdentity: makeIdentity("tok-panel"), children: [pwdChild()] })],
				{ rootIdentity: rootId },
			),
			makeParsedLook("missing-root-id", [pwdChild()]),
			// Incomplete (truncated) or unconfirmed outline, or withheld visual.
			makeParsedLook("truncated", [pwdChild()], { rootIdentity: rootId, rootTruncated: true }),
			makeParsedLook("withheld", [pwdChild()], {
				rootIdentity: rootId,
				window: { metadata: { visualWithheldReason: "protected_ax_unconfirmed" } },
			}),
			// Epoch, rootInstance, and source conflicts.
			makeParsedLook("diff-epoch", [pwdChild({ nodeIdentity: makeIdentity("tok-pwd", { epoch: "ep2" }) })], {
				rootIdentity: makeIdentity("tok-root", { epoch: "ep2" }),
			}),
			makeParsedLook("diff-root", [pwdChild({ nodeIdentity: makeIdentity("tok-pwd", { rootInstance: "root-2" }) })], {
				rootIdentity: makeIdentity("tok-root", { rootInstance: "root-2" }),
			}),
			makeParsedLook(
				"diff-source",
				[pwdChild({ nodeIdentity: makeIdentity("tok-pwd", { source: "windows-uia-runtime-id" }) })],
				{ rootIdentity: makeIdentity("tok-root", { source: "windows-uia-runtime-id" }) },
			),
		]) {
			const r = new RevocationRegistry();
			r.recordLook(scope, makeParsedLook("base", [pwdChild()], { rootIdentity: rootId }), { allowNarrowing: true });
			const next = r.recordLook(scope, look, { allowNarrowing: true });
			assert.equal(next.narrowed, false, `expected conservative revocation for ${look.lookId}`);
			assert.equal(next.revoked, true, `expected watermark advance for ${look.lookId}`);
		}

		// Non-finite rect, detached parent chain, and cyclic parent chain (constructed in memory).
		for (const mutate of [
			(node: OutlineNode) => {
				node.rect = { x: Number.NaN, y: 10, w: 80, h: 24 };
			},
			(node: OutlineNode) => {
				node.unconfirmed = true;
			},
			(node: OutlineNode) => {
				node.parent = { ...node, parent: undefined, nodeIdentity: rootId };
			},
			(node: OutlineNode) => {
				node.parent = node;
			},
			(node: OutlineNode) => {
				node.parent!.nodeIdentity = makeIdentity("tok-root", { rootInstance: "other-root" });
			},
		]) {
			const r = new RevocationRegistry();
			r.recordLook(scope, makeParsedLook("base", [pwdChild()], { rootIdentity: rootId }), { allowNarrowing: true });
			const corrupted = makeParsedLook("bad-mem", [pwdChild()], { rootIdentity: rootId });
			mutate(corrupted.parsedOutline!.nodes[1]);
			assert.equal(r.recordLook(scope, corrupted, { allowNarrowing: true }).revoked, true);
		}

		// Duplicate identity (two protected nodes, protected + readable, duplicate ancestor, duplicate readable siblings),
		// cross-root conflict, and classification conflict taint permanently.
		for (const badLook of [
			makeParsedLook("dup-prot", [pwdChild(), pwdChild({ ref: "w2" })], { rootIdentity: rootId }),
			makeParsedLook("dup-mixed", [pwdChild(), wireButton("w2", "Btn", { nodeIdentity: pwdId })], {
				rootIdentity: rootId,
			}),
			makeParsedLook("dup-ancestor", [pwdChild(), wireButton("w2", "Btn", { nodeIdentity: rootId })], {
				rootIdentity: rootId,
			}),
			makeParsedLook(
				"dup-readable-siblings",
				[
					pwdChild(),
					wireButton("w2", "Btn1", { nodeIdentity: makeIdentity("tok-dup") }),
					wireButton("w3", "Btn2", { nodeIdentity: makeIdentity("tok-dup") }),
				],
				{ rootIdentity: rootId },
			),
			makeParsedLook(
				"root-conflict",
				[
					pwdChild(),
					wireButton("w2", "Other", { nodeIdentity: makeIdentity("tok-other", { rootInstance: "root-2" }) }),
				],
				{ rootIdentity: rootId },
			),
			makeParsedLook(
				"class-conflict",
				[wireNode("w1", "AXTextField", "secret", { subrole: "AXSecureTextField", nodeIdentity: pwdId, rect })],
				{ rootIdentity: rootId },
			),
		]) {
			const r = new RevocationRegistry();
			r.recordLook(scope, makeParsedLook("base", [pwdChild()], { rootIdentity: rootId }), { allowNarrowing: true });
			assert.equal(r.recordLook(scope, badLook, { allowNarrowing: true }).revoked, true);
			// Two consecutive clean matching looks: if tainting or disablement were missing, the first would
			// re-establish and the second would narrow (`revoked: false`).
			assert.equal(
				r.recordLook(scope, makeParsedLook("retry-1", [pwdChild()], { rootIdentity: rootId }), { allowNarrowing: true })
					.revoked,
				true,
			);
			assert.equal(
				r.recordLook(scope, makeParsedLook("retry-2", [pwdChild()], { rootIdentity: rootId }), { allowNarrowing: true })
					.revoked,
				true,
			);
		}

		// Clean look containing duplicate tokens permanently disables narrowing for the scope so later looks cannot establish them.
		const cleanDupReg = new RevocationRegistry();
		const cleanDup = cleanDupReg.recordLook(
			scope,
			makeParsedLook(
				"clean-dup",
				[
					wireButton("w1", "A", { nodeIdentity: makeIdentity("tok-dup") }),
					wireButton("w2", "B", { nodeIdentity: makeIdentity("tok-dup") }),
				],
				{ rootIdentity: rootId },
			),
			{ allowNarrowing: true },
		);
		assert.equal(cleanDup.protected, false);
		assert.equal(cleanDup.revoked, true);
		const dupPwd = wireNode("w1", "AXSecureTextField", "secret", {
			nodeIdentity: makeIdentity("tok-dup"),
			rect,
		});
		assert.equal(
			cleanDupReg.recordLook(scope, makeParsedLook("dup-est", [dupPwd], { rootIdentity: rootId }), {
				allowNarrowing: true,
			}).revoked,
			true,
		);
		assert.equal(
			cleanDupReg.recordLook(scope, makeParsedLook("dup-nar", [dupPwd], { rootIdentity: rootId }), {
				allowNarrowing: true,
			}).revoked,
			true,
		);

		// Previously protected token turning readable in a clean look taints and revokes; unrelated clean look does not.
		const flipReg = new RevocationRegistry();
		const established = flipReg.recordLook(scope, makeParsedLook("base", [pwdChild()], { rootIdentity: rootId }), {
			allowNarrowing: true,
		});
		const cleanUnrelated = flipReg.recordLook(scope, makeParsedLook("clean", [wireButton("b", "Safe")]), {
			allowNarrowing: true,
		});
		assert.equal(cleanUnrelated.revoked, false);
		assert.equal(cleanUnrelated.generation, established.generation);
		const flipped = flipReg.recordLook(
			scope,
			makeParsedLook("flip", [wireButton("w1", "revealed", { nodeIdentity: pwdId })], { rootIdentity: rootId }),
			{ allowNarrowing: true },
		);
		assert.equal(flipped.protected, false);
		assert.equal(flipped.revoked, true);
		// Two consecutive matching protected looks prove the flipped token stays tainted permanently.
		assert.equal(
			flipReg.recordLook(scope, makeParsedLook("back-1", [pwdChild()], { rootIdentity: rootId }), {
				allowNarrowing: true,
			}).revoked,
			true,
		);
		assert.equal(
			flipReg.recordLook(scope, makeParsedLook("back-2", [pwdChild()], { rootIdentity: rootId }), {
				allowNarrowing: true,
			}).revoked,
			true,
		);
		// Clean repeat of the already-tainted token does not trigger another revocation.
		assert.equal(
			flipReg.recordLook(
				scope,
				makeParsedLook("flip-again", [wireButton("w1", "revealed", { nodeIdentity: pwdId })], { rootIdentity: rootId }),
				{ allowNarrowing: true },
			).revoked,
			false,
		);

		// Intervening global revocation invalidates establishedGeneration until re-established.
		const globalInvReg = new RevocationRegistry();
		globalInvReg.recordLook(scope, makeParsedLook("base", [pwdChild()], { rootIdentity: rootId }), {
			allowNarrowing: true,
		});
		globalInvReg.recordProtection("global");
		assert.equal(
			globalInvReg.recordLook(scope, makeParsedLook("after-g", [pwdChild()], { rootIdentity: rootId }), {
				allowNarrowing: true,
			}).revoked,
			true,
		);

		// Per-scope tracking cap disables narrowing permanently and keeps revocation conservative.
		const capReg = new RevocationRegistry();
		const manyChildren = Array.from({ length: MAX_TRACKED_PROTECTED_NODES_PER_SCOPE + 1 }, (_, index) =>
			pwdChild({ ref: `p${index}`, nodeIdentity: makeIdentity(`tok-cap-${index}`) }),
		);
		capReg.recordLook(scope, makeParsedLook("cap-hit", manyChildren, { rootIdentity: rootId }), {
			allowNarrowing: true,
		});
		assert.equal(
			capReg.recordLook(scope, makeParsedLook("cap-after", [pwdChild()], { rootIdentity: rootId }), {
				allowNarrowing: true,
			}).revoked,
			true,
		);
		assert.equal(
			capReg.recordLook(scope, makeParsedLook("cap-after-2", [pwdChild()], { rootIdentity: rootId }), {
				allowNarrowing: true,
			}).revoked,
			true,
		);
		assert.equal(
			capReg.recordLook(scope, makeParsedLook("cap-clean", [wireButton("b", "Safe")]), { allowNarrowing: true })
				.revoked,
			false,
		);
	});

	test("negative: overlapping external revocation prevents narrowing even for an already-protected node", async () => {
		const pid = freshPid();
		const { fake } = await setupApp({ pid });
		const rootId = makeIdentity("tok-root-a");
		const pwdId = makeIdentity("tok-pwd-a");
		fake.lookPayload = (request) =>
			parseableRootPayload("ov-init", request.target.windowId ?? pid * 10, rootId, [
				wireNode("pwd", "AXSecureTextField", "secret", {
					nodeIdentity: pwdId,
					rect: { x: 10, y: 10, w: 80, h: 24 },
				}),
			]);
		await fake.observe();

		let externalGen = 0;
		const original = currentPlatformBackend.observe;
		const spy = vi.spyOn(currentPlatformBackend, "observe").mockImplementationOnce(async (req, opts) => {
			externalGen = revocation.recordProtection("global");
			return await original(req, opts);
		});
		onTestFinished(() => spy.mockRestore());

		await assert.rejects(fake.observe(), StateRevokedError);
		const postOverlapProv = revocation.currentDesktopProvenance({ pid });
		assert.ok(
			postOverlapProv.generation > externalGen,
			"baseRevoked look must force allowNarrowing: false and advance the watermark past externalGen",
		);
		// A follow-up matching observe must still revoke postOverlapProv (proving the rejected
		// overlapping look did not re-establish tok-pwd-a at postOverlapProv.generation).
		await fake.observe();
		assert.equal(revocation.isAllowed(postOverlapProv), false);
	});
});

function parseableRootPayload(
	lookId: string,
	windowId: number,
	rootIdentity: VerifiedNodeIdentity,
	children: Record<string, unknown>[],
) {
	return {
		...lookPayload({ lookId, image: false, window: { windowId } }),
		outline: wireNode("root", "AXWindow", "Main", {
			nodeIdentity: rootIdentity,
			rect: { x: 0, y: 0, w: 400, h: 300 },
			children,
		}),
	};
}
