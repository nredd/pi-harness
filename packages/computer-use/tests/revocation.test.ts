import assert from "node:assert/strict";
import fs from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterAll, beforeAll, describe, onTestFinished, test, vi } from "vitest";
import type { CdpPageContext, CdpPageSnapshot } from "../src/cdp.ts";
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
	browserSnapshotHasProtection,
	type DeliveryProvenance,
	type DesktopRootIdentity,
	deriveOutputProvenance,
	desktopRootIdentity,
	desktopScopeKey,
	lookHasProtection,
	MAX_TRACKED_PROTECTED_NODES_PER_SCOPE,
	RevocationRegistry,
	revocation,
	StateRevokedError,
	sameRootIdentityKey,
} from "../src/revocation.ts";
import { SavedStates } from "../src/state.ts";
import { changesBetween } from "../src/view.ts";
import { browserSnapshot } from "./support/fake-browser.mjs";
import { desktopRoot, installFakeDesktop, lookPayload, wireButton, wireNode } from "./support/fake-desktop.mjs";
import { desktopDetails } from "./support/tool-details.ts";

const cdpMocks = vi.hoisted(() => ({
	cdpTabForWindow: vi.fn<() => Promise<{ drainConsole(): Array<{ level: string; text: string }> } | undefined>>(
		async () => undefined,
	),
	listCdpPageContexts: vi.fn<() => Promise<CdpPageContext[]>>(async () => []),
	cdpSnapshotForContext: vi.fn<(contextId: string) => Promise<CdpPageSnapshot | undefined>>(async () => undefined),
	cdpClickForContext: vi.fn<(contextId: string, backendNodeId: number) => Promise<boolean>>(async () => true),
	cdpNavigateContext: vi.fn<(contextId: string, url: string) => Promise<boolean>>(async () => true),
	cdpEvaluateForContext: vi.fn<
		(contextId: string, expression: string) => Promise<{ contextId: string; value: unknown } | undefined>
	>(async (contextId) => ({ contextId, value: "ok" })),
}));

vi.mock("../src/cdp.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/cdp.ts")>()),
	cdpTabForWindow: cdpMocks.cdpTabForWindow,
	listCdpPageContexts: cdpMocks.listCdpPageContexts,
	cdpSnapshotForContext: cdpMocks.cdpSnapshotForContext,
	cdpClickForContext: cdpMocks.cdpClickForContext,
	cdpNavigateContext: cdpMocks.cdpNavigateContext,
	cdpEvaluateForContext: cdpMocks.cdpEvaluateForContext,
}));

let nextTestPid = 20_000;
const freshPid = () => nextTestPid++;
let savedAgentDir: string | undefined;
let isolatedAgent: { dir: string; remove: () => void } | undefined;

beforeAll(() => {
	savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	isolatedAgent = makeOwnedTempDir("cu-revocation-");
	process.env.PI_CODING_AGENT_DIR = isolatedAgent.dir;
});

afterAll(() => {
	if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	isolatedAgent?.remove();
	isolatedAgent = undefined;
});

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

		// Desktop read_text refuses protected / unknown-role elements without calling the backend.
		let readCalled = false;
		fake.tree = [wireNode("c", "unknown", "Custom PIN")];
		fake.readTextResult = async () => {
			readCalled = true;
			return { text: "9876", offset: 0, limit: 100, totalChars: 4, hasMore: false };
		};
		const customObs = await fake.observe();
		await assert.rejects(
			fake.call(fake.bridge.executeReadText, { stateId: customObs.stateId, ref: "@e2" }),
			(error: Error & { code?: string }) => error.code === "secure_text_unreadable",
		);
		assert.equal(readCalled, false);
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

function makeLook(
	overrides: {
		window?: Record<string, unknown>;
		children?: ReturnType<typeof wireNode>[];
		parsedOutline?: LookResponse["parsedOutline"];
	} = {},
): LookResponse {
	const raw = lookPayload({
		lookId: "root-id-look",
		image: false,
		window: overrides.window,
		children: overrides.children ?? [wireButton("b", "Ok")],
	});
	const parsed = parseLookResponse(raw);
	return "parsedOutline" in overrides ? { ...parsed, parsedOutline: overrides.parsedOutline } : parsed;
}

function windowsLifetimeRef(nonce: bigint, seq: bigint): string {
	return `@w${((nonce << 32n) | seq).toString(10)}`;
}

async function setupMultiRootApp(
	platform: "macos" | "linux" | "windows",
	pid: number,
	entries: Array<{
		windowRef?: string;
		windowId?: number;
		kind?: "window" | "sheet" | "dialog" | "popover" | "menu";
		title?: string;
		instanceUnavailable?: true;
		metadata?: Record<string, unknown>;
	}>,
) {
	const appId = platform === "windows" ? "notes.exe" : platform === "linux" ? "notes" : undefined;
	const roots = entries.map((entry, index) =>
		desktopRoot({
			pid,
			appName: `App${pid}`,
			bundleId: `com.example.app${pid}`,
			appId,
			windowRef: entry.windowRef,
			rootRef: entry.windowRef,
			windowId: entry.windowId,
			kind: entry.kind ?? "window",
			title: entry.title ?? `Window ${index + 1}`,
			isFocused: index === 0,
			zOrder: index,
			...(entry.instanceUnavailable ? { instanceUnavailable: true as const } : {}),
			...(entry.metadata ? { metadata: entry.metadata } : {}),
		}),
	);
	const fake = await installFakeDesktop(onTestFinished, { platform, roots });
	fake.frontmostPid = pid;
	fake.apps = [
		{
			appName: `App${pid}`,
			appId,
			bundleId: `com.example.app${pid}`,
			pid,
			isFrontmost: true,
		},
	];
	fake.frontmost = {
		appName: `App${pid}`,
		appId,
		bundleId: `com.example.app${pid}`,
		pid,
		windowId: roots[0]?.windowId,
	};
	return fake;
}

describe("comparable root identity and same-PID narrowing (#1925)", () => {
	test("desktopRootIdentity enforces Windows lifetime-nonced proofs and keeps macOS and Linux PID-wide", () => {
		const highNonceA = 0x8000_0001n;
		const highNonceB = 0x8000_0002n;
		const winRefA = windowsLifetimeRef(highNonceA, 1n);
		const winRefB = windowsLifetimeRef(highNonceB, 1n);
		const winTarget = { pid: 10, windowId: 500, nativeWindowRef: winRefA, rootKind: "window" };
		const winLook = makeLook({ window: { windowId: 500, rootRef: winRefA, kind: "window", role: "Window" } });
		assert.deepEqual(desktopRootIdentity("windows", winTarget, winLook), {
			domain: `windows:${highNonceA.toString(16)}`,
			id: "hwnd:500",
		});
		assert.notDeepEqual(
			desktopRootIdentity(
				"windows",
				{ ...winTarget, nativeWindowRef: winRefB },
				makeLook({ window: { windowId: 500, rootRef: winRefB, kind: "window", role: "Window" } }),
			),
			desktopRootIdentity("windows", winTarget, winLook),
		);

		// Missing, global, missing outline, withheld visual, non-window, instanceUnavailable, and bad role stay PID-wide.
		assert.equal(desktopRootIdentity("windows", undefined, winLook), undefined);
		assert.equal(desktopRootIdentity("windows", { ...winTarget, pid: 0 }, winLook), undefined);
		assert.equal(desktopRootIdentity("windows", winTarget, makeLook({ parsedOutline: undefined })), undefined);
		assert.equal(
			desktopRootIdentity(
				"windows",
				winTarget,
				makeLook({
					window: {
						windowId: 500,
						rootRef: winRefA,
						kind: "window",
						role: "Window",
						metadata: { visualWithheldReason: "protected_ax_identity_changed" },
					},
				}),
			),
			undefined,
		);
		assert.equal(desktopRootIdentity("windows", { ...winTarget, rootKind: "dialog" }, winLook), undefined);
		assert.equal(
			desktopRootIdentity(
				"windows",
				winTarget,
				makeLook({ window: { windowId: 500, rootRef: winRefA, kind: "dialog", role: "Window" } }),
			),
			undefined,
		);
		assert.equal(desktopRootIdentity("windows", { ...winTarget, instanceUnavailable: true }, winLook), undefined);
		assert.equal(
			desktopRootIdentity(
				"windows",
				winTarget,
				makeLook({ window: { windowId: 500, rootRef: winRefA, kind: "window", role: "Menu" } }),
			),
			undefined,
		);
		assert.equal(desktopRootIdentity("windows", { ...winTarget, nativeWindowRef: undefined }, winLook), undefined);
		assert.equal(
			desktopRootIdentity(
				"windows",
				winTarget,
				makeLook({ window: { windowId: 500, rootRef: winRefB, kind: "window", role: "Window" } }),
			),
			undefined,
		);
		assert.equal(
			desktopRootIdentity(
				"windows",
				winTarget,
				makeLook({ window: { windowId: 501, rootRef: winRefA, kind: "window", role: "Window" } }),
			),
			undefined,
		);
		// Direct non-integer HWND bypasses parseLookResponse coercion and fails positiveSafeInt.
		const fractionalLook = { ...winLook, window: { ...winLook.window, windowId: 1.5 } };
		assert.equal(desktopRootIdentity("windows", { ...winTarget, windowId: 1.5 }, fractionalLook), undefined);
		assert.equal(
			desktopRootIdentity(
				"windows",
				{ ...winTarget, windowId: 0 },
				makeLook({ window: { windowId: 0, rootRef: winRefA, kind: "window", role: "Window" } }),
			),
			undefined,
		);
		for (const badWinRef of ["@w1", "ax:w1", `@w${(1n << 64n).toString(10)}`, `@w${(1n << 32n).toString(10)}`]) {
			assert.equal(
				desktopRootIdentity(
					"windows",
					{ ...winTarget, nativeWindowRef: badWinRef },
					makeLook({ window: { windowId: 500, rootRef: badWinRef, kind: "window", role: "Window" } }),
				),
				undefined,
			);
		}

		// macOS remains PID-wide pending helper-side non-fallback ref resolution and sheet-inventory completeness.
		assert.equal(
			desktopRootIdentity(
				"macos",
				{ pid: 10, windowId: 101, nativeWindowRef: "wabcd1234-1", rootKind: "window" },
				makeLook({
					window: {
						windowId: 101,
						rootRef: "wabcd1234-1",
						kind: "window",
						role: "AXWindow",
						metadata: { sheetCount: 0 },
					},
				}),
			),
			undefined,
		);

		// Linux remains PID-wide even with distinct @w handles, X11 pairing, and busName/objectPath metadata.
		assert.equal(
			desktopRootIdentity(
				"linux",
				{ pid: 10, windowId: 77, nativeWindowRef: "@w1", rootKind: "window" },
				makeLook({
					window: {
						windowId: 77,
						rootRef: "@w1",
						kind: "window",
						role: "frame",
						metadata: { x11Pairing: "paired", busName: ":1.42", objectPath: "/org/a11y/atspi/accessible/1" },
					},
				}),
			),
			undefined,
		);

		assert.equal(sameRootIdentityKey(undefined, undefined), true);
		assert.equal(sameRootIdentityKey(undefined, { domain: "windows:a", id: "hwnd:1" }), false);
		assert.equal(
			sameRootIdentityKey({ domain: "windows:a", id: "hwnd:1" }, { domain: "windows:a", id: "hwnd:1" }),
			true,
		);
		assert.equal(
			sameRootIdentityKey({ domain: "windows:a", id: "hwnd:1" }, { domain: "windows:a", id: "hwnd:2" }),
			false,
		);
		assert.equal(
			sameRootIdentityKey({ domain: "windows:a", id: "hwnd:1" }, { domain: "windows:b", id: "hwnd:1" }),
			false,
		);
	});

	test("RevocationRegistry isolates roots within one domain, fails closed across domains, and folds superseded domains", () => {
		const registry = new RevocationRegistry();
		const rootA: DesktopRootIdentity = { domain: "windows:aaaa", id: "hwnd:1" };
		const rootB: DesktopRootIdentity = { domain: "windows:aaaa", id: "hwnd:2" };
		const otherDomain: DesktopRootIdentity = { domain: "windows:bbbb", id: "hwnd:1" };
		const cleanLook = makeLook({ window: { windowId: 1, rootRef: "@w1", kind: "window", role: "Window" } });
		const protLook = makeLook({
			window: { windowId: 2, rootRef: "@w2", kind: "window", role: "Window" },
			children: [wireNode("pwd", "edit", "secret", { isPassword: true })],
		});

		const recA = registry.recordLook("desktop-pid:9", cleanLook, { rootIdentity: rootA });
		assert.deepEqual(recA, {
			scopeKey: "desktop-pid:9",
			generation: 0,
			protected: false,
			revoked: false,
			narrowed: false,
			rootIdentity: rootA,
		});
		const recUnproven = registry.recordLook("desktop-pid:9", cleanLook);
		assert.deepEqual(recUnproven, {
			scopeKey: "desktop-pid:9",
			generation: 0,
			protected: false,
			revoked: false,
			narrowed: false,
		});
		const provA = registry.desktopProvenance("desktop-pid:9", recA.generation, "SA", rootA);
		const provB = registry.desktopProvenance("desktop-pid:9", 0, "SB", rootB);
		const provUnproven = registry.desktopProvenance("desktop-pid:9", 0, "SU");
		const provOtherDomain = registry.desktopProvenance("desktop-pid:9", 0, "SO", otherDomain);
		const provGlobal = registry.desktopProvenance("global", 0);

		const recProtB = registry.recordLook("desktop-pid:9", protLook, { rootIdentity: rootB });
		assert.deepEqual(recProtB, {
			scopeKey: "desktop-pid:9",
			generation: 1,
			protected: true,
			revoked: true,
			narrowed: false,
			rootIdentity: rootB,
		});
		assert.equal(registry.isAllowed(provA), true, "distinct proven root in the same domain stays allowed");
		assert.equal(registry.isAllowed(provB), false, "protected root is revoked");
		assert.equal(registry.isAllowed(provUnproven), false, "unproven same-PID state is revoked");
		assert.equal(registry.isAllowed(provOtherDomain), false, "incomparable domain state is revoked");
		assert.equal(registry.isAllowed(provGlobal), false, "unknown-PID global state is revoked");

		// Unproven PID-wide protection revokes all proven roots in that PID and clears nested domain maps.
		const recProtNoRoot = registry.recordLook("desktop-pid:9", protLook);
		assert.equal(recProtNoRoot.protected, true);
		assert.equal(recProtNoRoot.rootIdentity, undefined);
		assert.equal(registry.isAllowed(provA), false);

		// Domain folding past 4 domains per PID folds prior domain maxima into `revokedBefore`,
		// rejecting pre-fold states inside the 5th domain as well as prior domains.
		const foldRegistry = new RevocationRegistry();
		const d1: DesktopRootIdentity = { domain: "windows:0001", id: "hwnd:1" };
		const d2: DesktopRootIdentity = { domain: "windows:0002", id: "hwnd:1" };
		const d3: DesktopRootIdentity = { domain: "windows:0003", id: "hwnd:1" };
		const d4: DesktopRootIdentity = { domain: "windows:0004", id: "hwnd:1" };
		const d5a: DesktopRootIdentity = { domain: "windows:0005", id: "hwnd:1" };
		const d5b: DesktopRootIdentity = { domain: "windows:0005", id: "hwnd:2" };
		const preFoldD5b = foldRegistry.desktopProvenance("desktop-pid:7", 0, "S5B-old", d5b);
		foldRegistry.recordProtection("desktop-pid:7", d1);
		foldRegistry.recordProtection("desktop-pid:7", d2);
		foldRegistry.recordProtection("desktop-pid:7", d3);
		const gen4a = foldRegistry.recordProtection("desktop-pid:7", d4);
		const gen4b = foldRegistry.recordProtection("desktop-pid:7", d4);
		assert.ok(gen4b > gen4a);
		const postFoldD5b = foldRegistry.desktopProvenance("desktop-pid:7", gen4b, "S5B", d5b);
		const gen5 = foldRegistry.recordProtection("desktop-pid:7", d5a);
		assert.equal(foldRegistry.isAllowed(preFoldD5b), false, "pre-fold generation < folded watermark is rejected");
		assert.equal(foldRegistry.isAllowed(postFoldD5b), true, "distinct root at folded watermark stays allowed");
		assert.equal(foldRegistry.isAllowed(foldRegistry.desktopProvenance("desktop-pid:7", gen4b, "S5A", d5a)), false);
		assert.equal(foldRegistry.isAllowed(foldRegistry.desktopProvenance("desktop-pid:7", gen5, "S5A", d5a)), true);

		// PID-wide revocation higher than earlier folded domains stays monotone across subsequent folds.
		const highFoldRegistry = new RevocationRegistry();
		const pWide = highFoldRegistry.recordProtection("desktop-pid:8");
		highFoldRegistry.recordProtection("desktop-pid:8", d1);
		highFoldRegistry.recordProtection("desktop-pid:8", d2);
		highFoldRegistry.recordProtection("desktop-pid:8", d3);
		const d4Gen = highFoldRegistry.recordProtection("desktop-pid:8", d4);
		highFoldRegistry.recordProtection("desktop-pid:8", d5a);
		assert.equal(
			highFoldRegistry.isAllowed(highFoldRegistry.desktopProvenance("desktop-pid:8", pWide - 1, "old", d5b)),
			false,
		);
		assert.equal(
			highFoldRegistry.isAllowed(highFoldRegistry.desktopProvenance("desktop-pid:8", d4Gen, "new", d5b)),
			true,
		);
	});

	test("RevocationRegistry defensively copies rootIdentity, validates inputs, and checks deriveOutputProvenance", () => {
		const registry = new RevocationRegistry();
		const rootA: DesktopRootIdentity = { domain: "windows:aaaa", id: "hwnd:1" };
		const cleanLook = makeLook({ window: { windowId: 1, rootRef: "@w1", kind: "window", role: "Window" } });
		const mutable: DesktopRootIdentity = { domain: "windows:1111", id: "hwnd:1" };
		const copied = registry.desktopProvenance("desktop-pid:3", 0, "S3", mutable);
		(mutable as { id: string }).id = "hwnd:9";
		assert.deepEqual(copied.rootIdentity, { domain: "windows:1111", id: "hwnd:1" });
		assert.deepEqual(
			deriveOutputProvenance([
				copied,
				{
					kind: "desktop",
					scopeKey: "desktop-pid:3",
					generation: 0,
					rootIdentity: { domain: "windows:1111", id: "hwnd:1" },
				},
			]),
			{
				kind: "desktop",
				scopeKey: "desktop-pid:3",
				generation: 0,
				rootIdentity: { domain: "windows:1111", id: "hwnd:1" },
			},
		);
		assert.equal(
			deriveOutputProvenance([
				copied,
				{
					kind: "desktop",
					scopeKey: "desktop-pid:3",
					generation: 0,
					rootIdentity: { domain: "windows:1111", id: "hwnd:2" },
				},
			]),
			undefined,
		);
		assert.equal(
			deriveOutputProvenance([copied, { kind: "desktop", scopeKey: "desktop-pid:3", generation: 0 }]),
			undefined,
		);

		assert.throws(() => registry.desktopProvenance(42 as unknown as "global", 0), TypeError);
		assert.throws(() => registry.browserProvenance(42 as unknown as string), TypeError);
		for (const badRoot of [
			null,
			"bogus",
			{ domain: "", id: "x" },
			{ domain: " windows:1 ", id: "x" },
			{ domain: "windows:1\0x", id: "x" },
			{ domain: "windows:1", id: "" },
			{ domain: "windows:1", id: " x " },
			{ domain: "windows:1", id: "x\0y" },
		]) {
			assert.throws(() => registry.recordProtection("desktop-pid:1", badRoot as DesktopRootIdentity), TypeError);
			assert.throws(
				() => registry.recordLook("desktop-pid:1", cleanLook, { rootIdentity: badRoot as DesktopRootIdentity }),
				TypeError,
			);
			assert.throws(
				() => registry.desktopProvenance("desktop-pid:1", 0, undefined, badRoot as DesktopRootIdentity),
				TypeError,
			);
			assert.equal(
				registry.isAllowed({
					kind: "desktop",
					scopeKey: "desktop-pid:1",
					generation: 0,
					rootIdentity: badRoot as DesktopRootIdentity,
				}),
				false,
			);
		}
		assert.throws(() => registry.recordProtection("global", rootA), TypeError);
		assert.throws(() => registry.recordProtection("cdp:tab1", rootA), TypeError);
		assert.throws(() => registry.desktopProvenance("global", 0, undefined, rootA), TypeError);
		assert.equal(
			registry.isAllowed({ kind: "desktop", scopeKey: "global", generation: 0, rootIdentity: rootA }),
			false,
		);
		assert.equal(
			registry.isAllowed({ kind: "browser", scopeKey: "cdp:t1", generation: 0, rootIdentity: rootA }),
			false,
		);
	});

	test("Windows isolates distinct HWNDs in one lifetime, revokes same-HWND reuse and helper restarts, and keeps unbound roots PID-wide", async () => {
		const pid = freshPid();
		const nonce1 = 0x8000_0001n;
		const nonce2 = 0x8000_0002n;
		const refA = windowsLifetimeRef(nonce1, 1n);
		const refB = windowsLifetimeRef(nonce1, 2n);
		const refAReused = windowsLifetimeRef(nonce1, 3n);
		const refRestart = windowsLifetimeRef(nonce2, 1n);
		const fake = await setupMultiRootApp("windows", pid, [
			{ windowRef: refA, windowId: 701, title: "Win A" },
			{ windowRef: refB, windowId: 702, title: "Win B" },
		]);
		const found = await fake.call(fake.bridge.executeFind, {});
		const refs = new Map(found.details.windows.map((w) => [w.windowTitle, w.windowRef]));

		let protectRef: string | undefined;
		fake.lookPayload = (request) => {
			const r = request.target.rootRef ?? "";
			const window = {
				windowId: request.target.windowId ?? 0,
				rootRef: r,
				kind: "window",
				role: "Window",
				metadata: {},
			};
			if (r === protectRef) {
				return protectedLookPayload(`win-prot-${r}`, "windows", request.target.windowId ?? 0, window);
			}
			return lookPayload({
				lookId: `win-clean-${r}`,
				image: false,
				window,
				children: [wireButton("b", r === refA ? largeText("winA-page-") : "Body")],
			});
		};

		const stateA = await fake.observe({ root: refs.get("Win A") });
		const pageA = extractOutputRef(stateA.text);
		const stateB = await fake.observe({ root: refs.get("Win B") });
		const branchDetails = JSON.parse(JSON.stringify(stateA.result.details));
		assert.deepEqual(fake.bridge.testing.savedState(stateA.stateId)?.provenance?.rootIdentity, {
			domain: `windows:${nonce1.toString(16)}`,
			id: "hwnd:701",
		});

		// Protecting distinct HWND 702 revokes Win B and leaves Win A and its @o page readable.
		protectRef = refB;
		await fake.observe({ root: refs.get("Win B") });
		assert.equal(fake.bridge.testing.savedState(stateB.stateId), undefined);
		assert.ok(fake.bridge.testing.savedState(stateA.stateId));
		assert.ok(readStoredOutput(pageA, 0));

		// Reusing HWND 701 with a new instance ref inside the same lifetime revokes older stateA.
		fake.roots = [
			desktopRoot({
				pid,
				appName: `App${pid}`,
				appId: "notes.exe",
				windowRef: refAReused,
				windowId: 701,
				title: "Win A Replaced",
				isFocused: true,
			}),
		];
		const reusedFind = await fake.call(fake.bridge.executeFind, {});
		protectRef = refAReused;
		await fake.observe({ root: reusedFind.details.windows[0].windowRef });
		assert.equal(fake.bridge.testing.savedState(stateA.stateId), undefined);
		assert.equal(readStoredOutput(pageA, 0), undefined);

		// Reconstructed branch state stays PID-wide and is revoked by the same-PID protection event.
		await fake.bridge.shutdownComputerUseSession();
		fake.bridge.reconstructStateFromBranch({
			...fake.ctx,
			sessionManager: {
				getBranch: () => [
					{ type: "message", message: { role: "toolResult", toolName: "observe_ui", details: branchDetails } },
				],
			},
		} as unknown as ExtensionContext);
		assert.equal(fake.bridge.testing.savedState(stateA.stateId), undefined);

		// Helper restart (different high-32-bit nonce above 2^53) revokes prior lifetime.
		fake.roots = [
			desktopRoot({
				pid,
				appName: `App${pid}`,
				appId: "notes.exe",
				windowRef: refA,
				windowId: 701,
				title: "Win A",
				isFocused: true,
			}),
		];
		const beforeRestartFind = await fake.call(fake.bridge.executeFind, {});
		protectRef = undefined;
		const freshA = await fake.observe({ root: beforeRestartFind.details.windows[0].windowRef });
		fake.roots = [
			desktopRoot({
				pid,
				appName: `App${pid}`,
				appId: "notes.exe",
				windowRef: refRestart,
				windowId: 703,
				title: "After Restart",
				isFocused: true,
			}),
		];
		const afterRestartFind = await fake.call(fake.bridge.executeFind, {});
		protectRef = refRestart;
		await fake.observe({ root: afterRestartFind.details.windows[0].windowRef });
		assert.equal(fake.bridge.testing.savedState(freshA.stateId), undefined);

		// Frontmost root with instanceUnavailable: true stays PID-wide (no rootIdentity attached).
		fake.roots = [
			desktopRoot({
				pid,
				appName: `App${pid}`,
				appId: "notes.exe",
				windowRef: refRestart,
				windowId: 703,
				title: "Unbound Frontmost",
				isFocused: true,
				instanceUnavailable: true,
			}),
		];
		fake.frontmost = { appName: `App${pid}`, appId: "notes.exe", pid, windowId: 703 };
		protectRef = undefined;
		const unbound = await fake.observe();
		assert.equal(fake.bridge.testing.savedState(unbound.stateId)?.provenance?.rootIdentity, undefined);
	});

	test("Windows scoped expand_ui fails closed on clean root loss and degrades to PID-wide on protected mismatch", async () => {
		const pid = freshPid();
		const nonce = 0x8000_0003n;
		const refMain = windowsLifetimeRef(nonce, 1n);
		const refOther = windowsLifetimeRef(nonce, 2n);
		const fake = await setupMultiRootApp("windows", pid, [
			{ windowRef: refMain, windowId: 501, title: "Main" },
			{ windowRef: refOther, windowId: 502, title: "Other" },
		]);
		const found = await fake.call(fake.bridge.executeFind, {});
		const refs = new Map(found.details.windows.map((w) => [w.windowTitle, w.windowRef]));

		let scopedRole = "Window";
		let scopedRootRef = refMain;
		let scopedProtected = false;
		fake.lookPayload = (request) => {
			if (request.scopeRef === "grp") {
				const window = {
					windowId: request.target.windowId ?? 0,
					rootRef: scopedRootRef,
					kind: "window",
					role: scopedRole,
					metadata: {},
				};
				if (scopedProtected) {
					return protectedLookPayload("win-scoped-prot", "windows", request.target.windowId ?? 0, window);
				}
				return lookPayload({ lookId: "win-scoped-clean", image: false, window, children: [wireButton("c", "Child")] });
			}
			return lookPayload({
				lookId: `win-full-${request.target.rootRef}`,
				image: false,
				window: {
					windowId: request.target.windowId ?? 0,
					rootRef: request.target.rootRef,
					kind: "window",
					role: "Window",
					metadata: {},
				},
				children: [wireNode("grp", "group", "Group", { truncated: true })],
			});
		};

		const other = await fake.observe({ root: refs.get("Other") });
		const main = await fake.observe({ root: refs.get("Main") });

		// Clean scoped reply that loses comparability (role becomes Menu) fails closed without mutating the outline.
		scopedRole = "Menu";
		await assert.rejects(
			fake.call(fake.bridge.executeExpandUi, { stateId: main.stateId, ref: "@e2" }),
			StateRevokedError,
		);
		assert.ok(fake.bridge.testing.savedState(other.stateId));
		const mainState = fake.bridge.testing.savedState(main.stateId);
		assert.equal(mainState?.value.kind, "desktop");
		assert.equal(mainState.value.look.lookId, `win-full-${refMain}`);

		// Protected scoped reply claiming a different proven root revokes BOTH Main and Other (PID-wide).
		scopedRole = "Window";
		scopedRootRef = refOther;
		scopedProtected = true;
		await assert.rejects(
			fake.call(fake.bridge.executeExpandUi, { stateId: main.stateId, ref: "@e2" }),
			/Scoped expansion encountered protected content/,
		);
		assert.equal(fake.bridge.testing.savedState(main.stateId), undefined);
		assert.equal(fake.bridge.testing.savedState(other.stateId), undefined);

		// Unproven base state with a protected scoped reply that claims a proven root still revokes PID-wide.
		scopedProtected = false;
		const freshOther = await fake.observe({ root: refs.get("Other") });
		assert.ok(fake.bridge.testing.savedState(freshOther.stateId)?.provenance?.rootIdentity);
		const origLook = fake.lookPayload;
		fake.lookPayload = (request) =>
			request.scopeRef === "grp"
				? protectedLookPayload("win-scoped-prot-2", "windows", request.target.windowId ?? 0, {
						windowId: request.target.windowId ?? 0,
						rootRef: refMain,
						kind: "window",
						role: "Window",
						metadata: {},
					})
				: lookPayload({
						lookId: "win-unproven-base",
						image: false,
						window: {
							windowId: request.target.windowId ?? 0,
							rootRef: refMain,
							kind: "window",
							role: "Menu",
							metadata: {},
						},
						children: [wireNode("grp", "group", "Group", { truncated: true })],
					});
		const unprovenMain = await fake.observe({ root: refs.get("Main") });
		assert.equal(fake.bridge.testing.savedState(unprovenMain.stateId)?.provenance?.rootIdentity, undefined);
		await assert.rejects(
			fake.call(fake.bridge.executeExpandUi, { stateId: unprovenMain.stateId, ref: "@e2" }),
			/Scoped expansion encountered protected content/,
		);
		assert.equal(fake.bridge.testing.savedState(unprovenMain.stateId), undefined);
		assert.equal(fake.bridge.testing.savedState(freshOther.stateId), undefined);
		fake.lookPayload = origLook;
	});

	test("captureCurrentTarget degrades to PID-wide on both proven-to-other and unproven-to-proven transitions", async () => {
		const pid = freshPid();
		const nonce = 0x8000_0004n;
		const refBase = windowsLifetimeRef(nonce, 1n);
		const refOther = windowsLifetimeRef(nonce, 2n);
		const refSibling = windowsLifetimeRef(nonce, 3n);
		const fake = await setupMultiRootApp("windows", pid, [
			{ windowRef: refBase, windowId: 601, title: "Base" },
			{ windowRef: refOther, windowId: 602, title: "Other" },
			{ windowRef: refSibling, windowId: 603, title: "Sibling" },
		]);
		const found = await fake.call(fake.bridge.executeFind, {});
		const refs = new Map(found.details.windows.map((w) => [w.windowTitle, w.windowRef]));

		let baseUnproven = false;
		fake.lookPayload = (request) => {
			const isOther = request.target.rootRef === refOther;
			const role = request.target.rootRef === refBase && baseUnproven ? "Menu" : "Window";
			const window = {
				windowId: request.target.windowId ?? 0,
				rootRef: request.target.rootRef,
				kind: "window",
				role,
				metadata: {},
			};
			return isOther
				? protectedLookPayload("other-prot", "windows", request.target.windowId ?? 0, window)
				: lookPayload({
						lookId: `clean-${request.target.rootRef}`,
						image: false,
						window,
						children: [wireButton("b", "Save")],
					});
		};

		// Proven base -> protected different proven root (via schema-bypassing stateId) revokes base too.
		const base = await fake.observe({ root: refs.get("Base") });
		assert.ok(fake.bridge.testing.savedState(base.stateId)?.provenance?.rootIdentity);
		await fake.call(
			fake.bridge.executeObserve,
			Object.assign({ root: refs.get("Other"), mode: "semantic" as const }, { stateId: base.stateId }),
		);
		assert.equal(fake.bridge.testing.savedState(base.stateId), undefined);

		// Unproven base -> protected proven root revokes an unrelated proven sibling too (alignRootIdentity degrades to PID-wide).
		const sibling = await fake.observe({ root: refs.get("Sibling") });
		assert.ok(fake.bridge.testing.savedState(sibling.stateId)?.provenance?.rootIdentity);
		baseUnproven = true;
		const unprovenBase = await fake.observe({ root: refs.get("Base") });
		assert.equal(fake.bridge.testing.savedState(unprovenBase.stateId)?.provenance?.rootIdentity, undefined);
		await fake.call(
			fake.bridge.executeObserve,
			Object.assign({ root: refs.get("Other"), mode: "semantic" as const }, { stateId: unprovenBase.stateId }),
		);
		assert.equal(fake.bridge.testing.savedState(unprovenBase.stateId), undefined);
		assert.equal(fake.bridge.testing.savedState(sibling.stateId), undefined);
	});

	test("macOS remains PID-wide across distinct windows, sheets (own or shared CG id), attached sheets, and helper restarts", async () => {
		const pid = freshPid();
		const fake = await setupMultiRootApp("macos", pid, [
			{ windowRef: "wabcd1234-1", windowId: 101, title: "Doc 1" },
			{ windowRef: "wabcd1234-2", windowId: 102, title: "Doc 2" },
			{ windowRef: "wabcd1234-3", windowId: 205, kind: "sheet", title: "Save Sheet" },
			{ windowRef: "cgmenu:300", windowId: 300, title: "Menu" },
		]);
		const found = await fake.call(fake.bridge.executeFind, {});
		const refs = new Map(found.details.windows.map((w) => [w.windowTitle, w.windowRef]));

		let protectRef: string | undefined;
		let sheetCount = 0;
		fake.lookPayload = (request) => {
			const r = request.target.rootRef ?? "";
			const isSheet = r === "wabcd1234-3" || r === "wabcd1234-4";
			const window = {
				windowId: request.target.windowId ?? 0,
				rootRef: r,
				kind: isSheet ? "sheet" : "window",
				role: isSheet ? "AXSheet" : "AXWindow",
				metadata: { sheetCount },
			};
			if (r === protectRef) {
				return protectedLookPayload(`mac-prot-${r}`, "macos", request.target.windowId ?? 0, window);
			}
			return lookPayload({
				lookId: `mac-clean-${r}`,
				image: false,
				window,
				children: [wireButton("b", r === "wabcd1234-1" ? largeText("mac-doc1-") : "Body")],
			});
		};

		// Even two AXWindow roots with sheetCount: 0 stay PID-wide until macOS attests ref and sheet completeness.
		const doc1 = await fake.observe({ root: refs.get("Doc 1") });
		const doc1Page = extractOutputRef(doc1.text);
		assert.equal(fake.bridge.testing.savedState(doc1.stateId)?.provenance?.rootIdentity, undefined);
		protectRef = "wabcd1234-2";
		await fake.observe({ root: refs.get("Doc 2") });
		assert.equal(fake.bridge.testing.savedState(doc1.stateId), undefined);
		assert.equal(readStoredOutput(doc1Page, 0), undefined);

		// Sheet with its own CG windowId revokes Doc 1.
		protectRef = undefined;
		const beforeSheet = await fake.observe({ root: refs.get("Doc 1") });
		protectRef = "wabcd1234-3";
		await fake.observe({ root: refs.get("Save Sheet") });
		assert.equal(fake.bridge.testing.savedState(beforeSheet.stateId), undefined);

		// Sheet sharing Doc 1's CG windowId and parent window with sheetCount: 1 both revoke PID-wide.
		protectRef = undefined;
		const beforeShared = await fake.observe({ root: refs.get("Doc 2") });
		fake.roots = [
			desktopRoot({
				pid,
				appName: `App${pid}`,
				bundleId: `com.example.app${pid}`,
				windowRef: "wabcd1234-4",
				windowId: 101,
				kind: "sheet",
				title: "Shared Sheet",
				isFocused: true,
			}),
		];
		const sharedFind = await fake.call(fake.bridge.executeFind, {});
		protectRef = "wabcd1234-4";
		await fake.observe({ root: sharedFind.details.windows[0].windowRef });
		assert.equal(fake.bridge.testing.savedState(beforeShared.stateId), undefined);

		fake.roots = [
			desktopRoot({
				pid,
				appName: `App${pid}`,
				bundleId: `com.example.app${pid}`,
				windowRef: "wabcd1234-1",
				windowId: 101,
				title: "Doc 1",
				isFocused: true,
			}),
		];
		const doc1Re = await fake.call(fake.bridge.executeFind, {});
		protectRef = undefined;
		const beforeAttached = await fake.observe({ root: doc1Re.details.windows[0].windowRef });
		sheetCount = 1;
		protectRef = "wabcd1234-1";
		await fake.observe({ root: doc1Re.details.windows[0].windowRef });
		assert.equal(fake.bridge.testing.savedState(beforeAttached.stateId), undefined);
	});

	test("Linux stays PID-wide across distinct windows, @w handle churn, @w handle reuse, and unidentifiable roots", async () => {
		const pid = freshPid();
		const fake = await setupMultiRootApp("linux", pid, [
			{
				windowRef: "@w1",
				windowId: 801,
				title: "Linux Doc 1",
				metadata: { x11Pairing: "paired", busName: ":1.42", objectPath: "/org/a11y/atspi/accessible/1" },
			},
			{
				windowRef: "@w2",
				windowId: 802,
				title: "Linux Doc 2",
				metadata: { x11Pairing: "paired", busName: ":1.42", objectPath: "/org/a11y/atspi/accessible/2" },
			},
		]);
		const found = await fake.call(fake.bridge.executeFind, {});
		const refs = new Map(found.details.windows.map((w) => [w.windowTitle, w.windowRef]));

		let protectRef: string | undefined;
		fake.lookPayload = (request) => {
			const r = request.target.rootRef ?? "";
			const window = {
				windowId: request.target.windowId ?? 0,
				rootRef: r,
				kind: "window",
				role: "frame",
				metadata: { x11Pairing: "paired", busName: ":1.42", objectPath: `/org/a11y/atspi/accessible/${r}` },
			};
			if (r === protectRef) {
				return protectedLookPayload(`lin-prot-${r}`, "linux", request.target.windowId ?? 0, window);
			}
			return lookPayload({
				lookId: `lin-clean-${r}`,
				image: false,
				window,
				children: [wireButton("b", r === "@w1" ? largeText("linux-doc1-") : "Doc2")],
			});
		};

		// Distinct windows with x11Pairing: "paired" and busName/objectPath still stay PID-wide.
		const doc1 = await fake.observe({ root: refs.get("Linux Doc 1") });
		const doc1Page = extractOutputRef(doc1.text);
		assert.equal(fake.bridge.testing.savedState(doc1.stateId)?.provenance?.rootIdentity, undefined);
		protectRef = "@w2";
		await fake.observe({ root: refs.get("Linux Doc 2") });
		assert.equal(fake.bridge.testing.savedState(doc1.stateId), undefined);
		assert.equal(readStoredOutput(doc1Page, 0), undefined);

		// @w handle churn: @w1 renumbered to @w3 after listing turnover still revokes the older @w1 state and @o page.
		protectRef = undefined;
		const beforeChurn = await fake.observe({ root: refs.get("Linux Doc 1") });
		const beforeChurnPage = extractOutputRef(beforeChurn.text);
		fake.roots = [
			desktopRoot({
				pid,
				appName: `App${pid}`,
				appId: "notes",
				windowRef: "@w3",
				rootRef: "@w3",
				windowId: 801,
				title: "Linux Doc 1",
				isFocused: true,
				metadata: { x11Pairing: "paired", busName: ":1.42", objectPath: "/org/a11y/atspi/accessible/1" },
			}),
		];
		const churnedFind = await fake.call(fake.bridge.executeFind, {});
		protectRef = "@w3";
		await fake.observe({ root: churnedFind.details.windows[0].windowRef });
		assert.equal(fake.bridge.testing.savedState(beforeChurn.stateId), undefined);
		assert.equal(readStoredOutput(beforeChurnPage, 0), undefined);

		// @w handle reuse: @w1 reused with the same busName, objectPath, and windowId revokes older state.
		fake.roots = [
			desktopRoot({
				pid,
				appName: `App${pid}`,
				appId: "notes",
				windowRef: "@w1",
				rootRef: "@w1",
				windowId: 801,
				title: "Linux Doc 1 Reused",
				isFocused: true,
				metadata: { x11Pairing: "paired", busName: ":1.42", objectPath: "/org/a11y/atspi/accessible/1" },
			}),
		];
		const reusedFind = await fake.call(fake.bridge.executeFind, {});
		protectRef = undefined;
		const beforeReuse = await fake.observe({ root: reusedFind.details.windows[0].windowRef });
		const beforeReusePage = extractOutputRef(beforeReuse.text);
		protectRef = "@w1";
		await fake.observe({ root: reusedFind.details.windows[0].windowRef });
		assert.equal(fake.bridge.testing.savedState(beforeReuse.stateId), undefined);
		assert.equal(readStoredOutput(beforeReusePage, 0), undefined);

		// Unidentifiable root (neither positive windowId nor nativeWindowRef): observe_ui refuses it,
		// and direct PID-wide revocation invalidates identifiable states on that PID.
		const pidUnid = freshPid();
		const fakeUnid = await setupMultiRootApp("linux", pidUnid, [
			{ windowRef: undefined, windowId: 0, title: "Unid 1" },
		]);
		fakeUnid.roots = [
			desktopRoot({
				pid: pidUnid,
				appName: `App${pidUnid}`,
				appId: "notes",
				windowRef: undefined,
				rootRef: undefined,
				windowId: 0,
				title: "Unid 1",
				isFocused: true,
			}),
		];
		fakeUnid.frontmost = { appName: `App${pidUnid}`, appId: "notes", pid: pidUnid, windowId: 0 };
		await assert.rejects(fakeUnid.observe(), /The current controlled window is no longer available/);
		assert.equal(
			desktopRootIdentity(
				"windows",
				{ pid: pidUnid, windowId: 0, nativeWindowRef: undefined, rootKind: "window" },
				makeLook({ window: { windowId: 0, rootRef: undefined, kind: "window", role: "Window" } }),
			),
			undefined,
		);
		const nonce = 0x8000_0005n;
		const winUnid = await setupMultiRootApp("windows", pidUnid, [
			{ windowRef: windowsLifetimeRef(nonce, 1n), windowId: 901, title: "Identifiable" },
		]);
		winUnid.lookPayload = (req) =>
			lookPayload({
				lookId: "ident-clean",
				image: false,
				window: {
					windowId: req.target.windowId ?? 0,
					rootRef: req.target.rootRef,
					kind: "window",
					role: "Window",
					metadata: {},
				},
			});
		const identState = await winUnid.observe();
		assert.ok(winUnid.bridge.testing.savedState(identState.stateId)?.provenance?.rootIdentity);
		revocation.recordProtection(desktopScopeKey({ pid: pidUnid }));
		assert.equal(winUnid.bridge.testing.savedState(identState.stateId), undefined);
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

	test("tainting one established protected node revokes even when another protected node stays unchanged", () => {
		const registry = new RevocationRegistry();
		const scope = "desktop-pid:501" as const;
		const rootId = makeIdentity("root");
		const pwd1 = () => wireNode("p1", "AXSecureTextField", "One", { nodeIdentity: makeIdentity("tok-pwd-1") });
		const pwd2 = () => wireNode("p2", "AXSecureTextField", "Two", { nodeIdentity: makeIdentity("tok-pwd-2") });
		const readable2 = () => wireNode("p2", "AXTextField", "Two", { nodeIdentity: makeIdentity("tok-pwd-2") });

		const init = registry.recordLook(scope, makeParsedLook("l1", [pwd1(), pwd2()], { rootIdentity: rootId }), {
			allowNarrowing: true,
		});
		assert.equal(init.revoked, true);
		const peer = registry.desktopProvenance(scope, init.generation, "S-peer");

		const flipped = registry.recordLook(scope, makeParsedLook("l2", [pwd1(), readable2()], { rootIdentity: rootId }), {
			allowNarrowing: true,
		});
		assert.equal(flipped.protected, true);
		assert.equal(flipped.revoked, true);
		assert.equal(flipped.narrowed, false);
		assert.equal(registry.isAllowed(peer), false);

		// tok-pwd-2 is permanently tainted for this scope even if it turns protected again.
		const back = registry.recordLook(scope, makeParsedLook("l3", [pwd1(), pwd2()], { rootIdentity: rootId }), {
			allowNarrowing: true,
		});
		assert.equal(back.revoked, true);
		assert.equal(back.narrowed, false);
		const afterBack = registry.recordLook(scope, makeParsedLook("l4", [pwd1(), pwd2()], { rootIdentity: rootId }), {
			allowNarrowing: true,
		});
		assert.equal(afterBack.revoked, true);
		assert.equal(afterBack.narrowed, false);
	});

	test("pre-history allowNarrowing:false looks with broken uniqueness permanently disable narrowing", () => {
		const rootId = makeIdentity("root");
		const dupClean = () =>
			makeParsedLook(
				"dup-clean",
				[
					wireNode("b1", "AXButton", "A", { nodeIdentity: makeIdentity("tok-dup") }),
					wireNode("b2", "AXButton", "B", { nodeIdentity: makeIdentity("tok-dup") }),
				],
				{ rootIdentity: rootId },
			);
		const mixedProtected = () =>
			makeParsedLook(
				"mix-prot",
				[
					wireNode("p1", "AXSecureTextField", "Pwd", {
						nodeIdentity: makeIdentity("tok-p", { rootInstance: "other-root" }),
					}),
				],
				{ rootIdentity: rootId },
			);
		const validProt = (id: string) =>
			makeParsedLook(id, [wireNode("p1", "AXSecureTextField", "Pwd", { nodeIdentity: makeIdentity("tok-p") })], {
				rootIdentity: rootId,
			});

		for (const [scope, badLook, expectProtected] of [
			["desktop-pid:601", dupClean(), false],
			["desktop-pid:602", mixedProtected(), true],
		] as const) {
			const registry = new RevocationRegistry();
			const peer = registry.desktopProvenance(scope, 0, "S-pre");
			const bad = registry.recordLook(scope, badLook);
			assert.equal(bad.protected, expectProtected);
			assert.equal(bad.revoked, true);
			assert.equal(bad.narrowed, false);
			assert.equal(registry.isAllowed(peer), false);
			const est = registry.recordLook(scope, validProt("est"), { allowNarrowing: true });
			assert.equal(est.revoked, true);
			assert.equal(est.narrowed, false);
			const retry = registry.recordLook(scope, validProt("retry"), { allowNarrowing: true });
			assert.equal(retry.revoked, true);
			assert.equal(retry.narrowed, false);
		}
	});

	test("clean scoped expand_ui reply with duplicate nodeIdentity throws StateRevokedError without grafting", async () => {
		const pid = freshPid();
		const { fake } = await setupApp({ pid });
		const rootId = makeIdentity("root");
		const origObserve = currentPlatformBackend.observe;
		let count = 0;
		const spy = vi.spyOn(currentPlatformBackend, "observe").mockImplementation(async (req, opts) => {
			count += 1;
			if (count === 1) {
				return parseLookResponse({
					...lookPayload({ lookId: "base-exp", image: false, window: { windowId: pid * 10 } }),
					outline: wireNode("root", "AXWindow", "Main", {
						nodeIdentity: rootId,
						rect: { x: 0, y: 0, w: 400, h: 300 },
						children: [
							wireNode("panel", "AXGroup", "Panel", {
								nodeIdentity: makeIdentity("tok-panel"),
								rect: { x: 10, y: 10, w: 100, h: 100 },
								truncated: true,
							}),
						],
					}),
				});
			}
			if (req.scopeRef) {
				return parseLookResponse({
					...lookPayload({ lookId: "scoped-dup", image: false, window: { windowId: pid * 10 } }),
					outline: wireNode("panel", "AXGroup", "Panel", {
						nodeIdentity: makeIdentity("tok-dup"),
						rect: { x: 10, y: 10, w: 100, h: 100 },
						children: [wireNode("child", "AXButton", "Go", { nodeIdentity: makeIdentity("tok-dup") })],
					}),
				});
			}
			return await origObserve(req, opts);
		});
		onTestFinished(() => spy.mockRestore());
		const base = await fake.observe();
		await assert.rejects(
			fake.call(fake.bridge.executeExpandUi, { stateId: base.stateId, ref: "@e2" }),
			StateRevokedError,
		);
		assert.equal(fake.bridge.testing.savedState(base.stateId), undefined);
	});

	test("root-identity narrowing (#1925) composes with node-identity narrowing (#1924)", () => {
		const registry = new RevocationRegistry();
		const scope = "desktop-pid:701" as const;
		const rootA: DesktopRootIdentity = { domain: "windows:aaaa", id: "hwnd:1" };
		const rootB: DesktopRootIdentity = { domain: "windows:aaaa", id: "hwnd:2" };
		const rootIdA = makeIdentity("root-a", { rootInstance: "root-a" });
		const pwdA = () =>
			wireNode("p1", "AXSecureTextField", "One", { nodeIdentity: makeIdentity("tok-a", { rootInstance: "root-a" }) });
		const rootIdB = makeIdentity("root-b", { rootInstance: "root-b" });
		const pwdB = () =>
			wireNode("p2", "AXSecureTextField", "Two", { nodeIdentity: makeIdentity("tok-b", { rootInstance: "root-b" }) });

		const initA = registry.recordLook(scope, makeParsedLook("a1", [pwdA()], { rootIdentity: rootIdA }), {
			rootIdentity: rootA,
			allowNarrowing: true,
		});
		assert.equal(initA.revoked, true);
		const provA = registry.desktopProvenance(scope, initA.generation, "SA", rootA);

		// A protection event on distinct proven rootB leaves rootA's state allowed and its node-identity history valid.
		const protB = registry.recordLook(scope, makeParsedLook("b1", [pwdB()], { rootIdentity: rootIdB }), {
			rootIdentity: rootB,
			allowNarrowing: true,
		});
		assert.equal(protB.revoked, true);
		assert.equal(registry.isAllowed(provA), true);

		const matchA = registry.recordLook(scope, makeParsedLook("a2", [pwdA()], { rootIdentity: rootIdA }), {
			rootIdentity: rootA,
			allowNarrowing: true,
		});
		assert.equal(matchA.narrowed, true);
		assert.equal(matchA.revoked, false);
		assert.equal(registry.isAllowed(provA), true);

		// A PID-wide revocation invalidates both rootA and its established node history.
		registry.recordProtection(scope);
		assert.equal(registry.isAllowed(provA), false);
		const afterPidWide = registry.recordLook(scope, makeParsedLook("a3", [pwdA()], { rootIdentity: rootIdA }), {
			rootIdentity: rootA,
			allowNarrowing: true,
		});
		assert.equal(afterPidWide.revoked, true);
		assert.equal(afterPidWide.narrowed, false);

		// A PID-wide revocation triggered by taint or broken uniqueness omits `rootIdentity` on RecordedLook
		// so captureCurrentTarget cannot stamp the state with a narrowed root identity.
		const taintedReg = new RevocationRegistry();
		const est = taintedReg.recordLook(scope, makeParsedLook("t1", [pwdA()], { rootIdentity: rootIdA }), {
			rootIdentity: rootA,
			allowNarrowing: true,
		});
		const siblingB = taintedReg.desktopProvenance(scope, est.generation, "SB", rootB);
		const cleanFlip = taintedReg.recordLook(
			scope,
			makeParsedLook(
				"t2",
				[wireNode("p1", "AXTextField", "One", { nodeIdentity: makeIdentity("tok-a", { rootInstance: "root-a" }) })],
				{
					rootIdentity: rootIdA,
				},
			),
			{ rootIdentity: rootA, allowNarrowing: true },
		);
		assert.equal(cleanFlip.revoked, true);
		assert.equal(cleanFlip.rootIdentity, undefined);
		assert.equal(taintedReg.isAllowed(siblingB), false);

		const dupReg = new RevocationRegistry();
		const dupPre = dupReg.desktopProvenance(scope, 0, "SP", rootB);
		const dupLook = dupReg.recordLook(
			scope,
			makeParsedLook(
				"d1",
				[
					wireNode("p1", "AXSecureTextField", "One", {
						nodeIdentity: makeIdentity("tok-d", { rootInstance: "root-a" }),
					}),
					wireNode("p2", "AXSecureTextField", "Two", {
						nodeIdentity: makeIdentity("tok-d", { rootInstance: "root-a" }),
					}),
				],
				{ rootIdentity: rootIdA },
			),
			{ rootIdentity: rootA, allowNarrowing: true },
		);
		assert.equal(dupLook.revoked, true);
		assert.equal(dupLook.rootIdentity, undefined);
		assert.equal(dupReg.isAllowed(dupPre), false);

		// Same-root revocation blocks rootA, and reusing rootA's token on rootB or an unproven look taints and revokes PID-wide.
		const crossRootReg = new RevocationRegistry();
		const estA = crossRootReg.recordLook(scope, makeParsedLook("c1", [pwdA()], { rootIdentity: rootIdA }), {
			rootIdentity: rootA,
			allowNarrowing: true,
		});
		const provCrossB = crossRootReg.desktopProvenance(scope, estA.generation, "CB", rootB);
		crossRootReg.recordProtection(scope, rootA);
		const staleA = crossRootReg.recordLook(scope, makeParsedLook("c2", [pwdA()], { rootIdentity: rootIdA }), {
			rootIdentity: rootA,
			allowNarrowing: true,
		});
		assert.equal(staleA.revoked, true);
		assert.equal(staleA.narrowed, false);
		const spoofB = crossRootReg.recordLook(scope, makeParsedLook("c3", [pwdA()], { rootIdentity: rootIdA }), {
			rootIdentity: rootB,
			allowNarrowing: true,
		});
		assert.equal(spoofB.revoked, true);
		assert.equal(spoofB.narrowed, false);
		assert.equal(spoofB.rootIdentity, undefined);
		assert.equal(crossRootReg.isAllowed(provCrossB), false);

		const unprovenReg = new RevocationRegistry();
		const estUnp = unprovenReg.recordLook(scope, makeParsedLook("u1", [pwdA()], { rootIdentity: rootIdA }), {
			rootIdentity: rootA,
			allowNarrowing: true,
		});
		const unprovenPeer = unprovenReg.desktopProvenance(scope, estUnp.generation, "UP");
		const unprovenReuse = unprovenReg.recordLook(scope, makeParsedLook("u2", [pwdA()], { rootIdentity: rootIdA }), {
			allowNarrowing: true,
		});
		assert.equal(unprovenReuse.revoked, true);
		assert.equal(unprovenReuse.narrowed, false);
		assert.equal(unprovenReuse.rootIdentity, undefined);
		assert.equal(unprovenReg.isAllowed(unprovenPeer), false);

		// Domain folding past MAX_ROOT_DOMAINS_PER_PID (4) invalidates pre-fold protectionHistory.
		const foldHistReg = new RevocationRegistry();
		const d1: DesktopRootIdentity = { domain: "windows:0001", id: "hwnd:1" };
		const d2: DesktopRootIdentity = { domain: "windows:0002", id: "hwnd:1" };
		const d3: DesktopRootIdentity = { domain: "windows:0003", id: "hwnd:1" };
		const d4: DesktopRootIdentity = { domain: "windows:0004", id: "hwnd:1" };
		const d5: DesktopRootIdentity = { domain: "windows:0005", id: "hwnd:1" };
		const histD1 = foldHistReg.recordLook(scope, makeParsedLook("f1", [pwdA()], { rootIdentity: rootIdA }), {
			rootIdentity: d1,
			allowNarrowing: true,
		});
		const provD1 = foldHistReg.desktopProvenance(scope, histD1.generation, "FD1", d1);
		foldHistReg.recordProtection(scope, d2);
		foldHistReg.recordProtection(scope, d3);
		foldHistReg.recordProtection(scope, d4);
		foldHistReg.recordProtection(scope, d5);
		assert.equal(foldHistReg.isAllowed(provD1), false);
		const afterFold = foldHistReg.recordLook(scope, makeParsedLook("f2", [pwdA()], { rootIdentity: rootIdA }), {
			rootIdentity: d1,
			allowNarrowing: true,
		});
		assert.equal(afterFold.revoked, true);
		assert.equal(afterFold.narrowed, false);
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

let nextBrowserId = 1;
const freshTargetId = () => `rev-tab-${nextBrowserId++}`;

async function makeBrowserSnap(
	targetId: string,
	snapshotId: string,
	children: ReturnType<typeof wireNode>[],
	overrides: Partial<CdpPageSnapshot> = {},
): Promise<CdpPageSnapshot> {
	const base = await browserSnapshot(snapshotId, children, { contextId: `browser:${targetId}` });
	return {
		...base,
		targetId,
		contextId: `browser:${targetId}`,
		targets: base.targets.map((target, index) => ({
			...target,
			ref: `@e${index + 2}`,
			actions: ["click", "set_text"],
			backendNodeId: 100 + index,
		})),
		...overrides,
	};
}

function browserDetails(result: { details: unknown }): {
	stateId: string;
	baseStateId?: string;
	view: "full" | "diff";
	warning?: string;
} {
	const details = result.details as {
		kind?: string;
		stateId?: string;
		baseStateId?: string;
		view?: "full" | "diff";
		warning?: string;
	};
	assert.equal(details?.kind, "browser_page");
	assert.equal(typeof details.stateId, "string");
	return {
		stateId: details.stateId!,
		baseStateId: details.baseStateId,
		view: details.view!,
		warning: details.warning,
	};
}

function resetBrowserMocks() {
	cdpMocks.listCdpPageContexts.mockReset().mockResolvedValue([]);
	cdpMocks.cdpSnapshotForContext.mockReset().mockResolvedValue(undefined);
	cdpMocks.cdpClickForContext.mockReset().mockResolvedValue(true);
	cdpMocks.cdpNavigateContext.mockReset().mockResolvedValue(true);
	cdpMocks.cdpEvaluateForContext.mockReset().mockImplementation(async (contextId) => ({ contextId, value: "ok" }));
}

describe("browser/CDP revocation provenance and redaction (#1923)", () => {
	async function setupBrowserTarget() {
		clearStoredOutputs();
		onTestFinished(clearStoredOutputs);
		onTestFinished(resetBrowserMocks);
		const { fake } = await setupApp();
		const targetId = freshTargetId();
		const scopeKey = `cdp:${targetId}` as const;
		cdpMocks.listCdpPageContexts.mockResolvedValue([
			{ contextId: `browser:${targetId}`, targetId, title: "App", url: "https://example.test/app" },
		]);
		const found = await fake.call(fake.bridge.executeFind, { app: "Browser" });
		const root = found.details.windows.find((w) => w.kind === "browser_page")!.windowRef;
		return { fake, targetId, scopeKey, root };
	}

	test("browserSnapshotHasProtection and recordBrowserSnapshot handle malformed, protected, and clean snapshots", async () => {
		const registry = new RevocationRegistry();
		assert.equal(browserSnapshotHasProtection(undefined), true);
		const clean = await makeBrowserSnap("t1", "s1", [wireButton("ok", "OK")]);
		assert.equal(browserSnapshotHasProtection(clean), false);
		assert.equal(browserSnapshotHasProtection({ ...clean, targets: "bad" as unknown as [] }), true);
		assert.equal(browserSnapshotHasProtection({ ...clean, targets: [null as never] }), true);
		assert.equal(browserSnapshotHasProtection({ ...clean, targets: new Array(1) }), true);
		assert.equal(browserSnapshotHasProtection({ ...clean, protected: "yes" as unknown as true }), true);
		assert.equal(browserSnapshotHasProtection({ ...clean, outlineIncomplete: "yes" as unknown as true }), true);
		assert.equal(browserSnapshotHasProtection({ ...clean, outlineIncomplete: true }), true);
		assert.equal(browserSnapshotHasProtection({ ...clean, outline: { lookId: "s1", root: undefined as never } }), true);
		assert.equal(browserSnapshotHasProtection({ ...clean, outline: { lookId: "s1", root: {} as never } }), true);
		assert.equal(browserSnapshotHasProtection({ ...clean, protected: true }), true);
		assert.equal(
			browserSnapshotHasProtection({
				...clean,
				targets: [{ ...clean.targets[0], isPassword: true }],
			}),
			true,
		);
		const withProtectedNode = await makeBrowserSnap("t1", "s2", [wireNode("pwd", "AXSecureTextField", "secret-label")]);
		assert.equal(browserSnapshotHasProtection(withProtectedNode), true);

		assert.throws(() => registry.recordBrowserSnapshot("desktop-pid:1", clean), TypeError);
		for (const badScope of ["cdp:", "cdp:   ", "cdp: tab1", "cdp:tab1\0"]) {
			assert.throws(() => registry.recordBrowserSnapshot(badScope, clean), TypeError);
			assert.throws(() => registry.browserProvenance(badScope, "s1", 0), TypeError);
		}
		assert.throws(() => registry.browserProvenance("desktop-pid:1", "s1", 0), TypeError);

		const recClean = registry.recordBrowserSnapshot("cdp:t1", clean);
		assert.deepEqual(recClean, { scopeKey: "cdp:t1", generation: 0, protected: false, revoked: false });
		const provT1 = registry.browserProvenance("cdp:t1", "s1", recClean.generation);
		const provT2 = registry.browserProvenance("cdp:t2", "s1", 0);
		const provDesk = registry.desktopProvenance("desktop-pid:42", 0, "D1");
		const recProt = registry.recordBrowserSnapshot("cdp:t1", withProtectedNode);
		assert.deepEqual(recProt, { scopeKey: "cdp:t1", generation: 1, protected: true, revoked: true });
		assert.equal(registry.isAllowed(provT1), false);
		assert.equal(registry.isAllowed(registry.browserProvenance("cdp:t1", "s2", recProt.generation)), true);
		assert.equal(registry.browserProvenance("cdp:t1", "s2", recProt.generation, "mem-ledger").ledgerId, "mem-ledger");
		assert.equal(registry.isAllowed(provT2), true);
		assert.equal(registry.isAllowed(provDesk), true);
	});

	test("protected browser snapshot revokes older states and @o pages without affecting other tabs or desktop PIDs", async () => {
		clearStoredOutputs();
		onTestFinished(clearStoredOutputs);
		onTestFinished(resetBrowserMocks);
		const { fake } = await setupApp();
		const targetA = freshTargetId();
		const targetB = freshTargetId();
		const desktopState = await fake.observe();
		const desktopProv = fake.bridge.testing.savedState(desktopState.stateId)?.provenance;
		assert.ok(desktopProv);

		cdpMocks.listCdpPageContexts.mockResolvedValue([
			{ contextId: `browser:${targetA}`, targetId: targetA, title: "Tab A", url: "https://example.test/a" },
			{ contextId: `browser:${targetB}`, targetId: targetB, title: "Tab B", url: "https://example.test/b" },
		]);
		const found = await fake.call(fake.bridge.executeFind, { app: "Browser" });
		const rootA = found.details.windows.find((w) => w.url === "https://example.test/a")!.windowRef;
		const rootB = found.details.windows.find((w) => w.url === "https://example.test/b")!.windowRef;

		cdpMocks.cdpSnapshotForContext.mockImplementation(async (contextId) =>
			contextId === `browser:${targetA}`
				? await makeBrowserSnap(targetA, `${targetA}-clean`, [wireButton("old", largeText("browser-secret-"))], {
						text: "old page secret",
					})
				: await makeBrowserSnap(targetB, `${targetB}-clean`, [wireButton("other", "Still readable")], {
						text: "tab b text",
					}),
		);
		const stateA = await fake.call(fake.bridge.executeObserve, { root: rootA });
		const stateADetails = browserDetails(stateA);
		const pageARef = extractOutputRef(fake.text(stateA));
		const stateB = await fake.call(fake.bridge.executeObserve, { root: rootB });
		const stateBDetails = browserDetails(stateB);
		assert.ok(readStoredOutput(pageARef, 0));

		// Trigger protection on targetA with a password-marked target whose text was unredacted.
		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(
			await makeBrowserSnap(targetA, `${targetA}-prot`, [wireNode("p", "textbox", "Password")], {
				protected: true,
				text: "should stay redacted",
				targets: [
					{
						ref: "@e2",
						source: "browser_ax",
						role: "textbox",
						name: "[protected]",
						isPassword: true,
						actions: ["click", "set_text"],
						backendNodeId: 101,
					},
				],
			}),
		);
		const freshA = await fake.call(fake.bridge.executeObserve, { root: rootA });
		const freshADetails = browserDetails(freshA);
		assert.equal(freshADetails.warning, "authentication_required");
		assert.equal(fake.bridge.testing.savedState(stateADetails.stateId), undefined);
		assert.equal(readStoredOutput(pageARef, 0), undefined);
		assert.ok(fake.bridge.testing.savedState(freshADetails.stateId));

		// read_text on the root of a protected snapshot redacts non-empty text even if unredacted in snapshot.text.
		const readFresh = await fake.call(fake.bridge.executeReadText, {
			stateId: freshADetails.stateId,
			ref: "@e1",
		});
		assert.equal(fake.text(readFresh), "[protected]");

		// Protected snapshot with empty text returns empty slice cleanly.
		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(
			await makeBrowserSnap(targetA, `${targetA}-prot-empty`, [wireNode("p", "AXSecureTextField", "Password")], {
				protected: true,
				text: "",
			}),
		);
		const freshEmpty = await fake.call(fake.bridge.executeObserve, { root: rootA });
		const readEmpty = await fake.call(fake.bridge.executeReadText, {
			stateId: browserDetails(freshEmpty).stateId,
			ref: "@e1",
		});
		assert.equal(fake.text(readEmpty), "(empty text slice)");

		// Unaffected browser tab and desktop PID stay readable.
		const readB = await fake.call(fake.bridge.executeReadText, { stateId: stateBDetails.stateId, ref: "@e1" });
		assert.equal(fake.text(readB), "tab b text");
		assert.ok(fake.bridge.testing.savedState(desktopState.stateId));
		assert.equal(revocation.isAllowed(desktopProv), true);

		// Browser revocation watermark survives same-process shutdownComputerUseSession.
		const oldProv = revocation.browserProvenance(`cdp:${targetA}`, "old", 0);
		await fake.bridge.shutdownComputerUseSession();
		assert.equal(revocation.isAllowed(oldProv), false);
	});

	test("browser boundToolError overflow pages bind to cdp:<targetId> and fail closed on revocation", async () => {
		const { fake, targetId, scopeKey, root } = await setupBrowserTarget();
		const secretError = largeText("BROWSER-ERR-SECRET-");

		// Allowed observe_ui error binds its @o overflow page to cdp:<targetId>.
		cdpMocks.cdpSnapshotForContext.mockRejectedValueOnce(new Error(secretError));
		let caught: unknown;
		try {
			await fake.call(fake.bridge.executeObserve, { root });
		} catch (error) {
			caught = error;
		}
		assert.ok(caught instanceof Error);
		const errRef = extractOutputRef(caught.message);
		assert.ok(readStoredOutput(errRef, 0));
		revocation.recordProtection(scopeKey);
		assert.equal(readStoredOutput(errRef, 0), undefined);

		// Mid-flight revocation during oversized evaluate_browser error drops text and writes zero @o entries.
		clearStoredOutputs();
		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(
			await makeBrowserSnap(targetId, `${targetId}-base`, [wireButton("ok", "OK")]),
		);
		const observed = browserDetails(await fake.call(fake.bridge.executeObserve, { root }));
		cdpMocks.cdpEvaluateForContext.mockImplementationOnce(async () => {
			revocation.recordProtection(scopeKey);
			throw new Error(secretError);
		});
		await assert.rejects(
			fake.call(fake.bridge.executeEvaluateBrowser, { stateId: observed.stateId, expression: "1" }),
			(error: unknown) => {
				assert.ok(error instanceof StateRevokedError);
				assert.ok(!error.message.includes("BROWSER-ERR-SECRET-"));
				return true;
			},
		);
		assert.equal(readStoredOutput("@o1", 0), undefined);
	});

	test("schema-bypassing observe_ui and late or missing browser snapshots enforce revocation", async () => {
		const { fake, targetId, scopeKey, root } = await setupBrowserTarget();

		// Schema-bypassing observe_ui preserves existing provenance and fails closed if revoked before or during snapshot.
		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(
			await makeBrowserSnap(targetId, `${targetId}-bypass-base`, [wireButton("ok", "OK")]),
		);
		const bypassBase = browserDetails(await fake.call(fake.bridge.executeObserve, { root }));
		const bypassParams = Object.assign({ root }, { stateId: bypassBase.stateId });
		const ensureReadySpy = vi.spyOn(currentPlatformBackend, "ensureReady").mockImplementationOnce(async (_ctx, s) => {
			revocation.recordProtection(scopeKey);
			return { permissionStatus: s.permissionStatus, lastPermissionCheckAt: Date.now() };
		});
		onTestFinished(() => ensureReadySpy.mockRestore());
		await assert.rejects(fake.call(fake.bridge.executeObserve, bypassParams), StateRevokedError);

		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(
			await makeBrowserSnap(targetId, `${targetId}-bypass-base-2`, [wireButton("ok", "OK")]),
		);
		const bypassBase2 = browserDetails(await fake.call(fake.bridge.executeObserve, { root }));
		const bypassParams2 = Object.assign({ root }, { stateId: bypassBase2.stateId });
		cdpMocks.cdpSnapshotForContext.mockImplementationOnce(async () => {
			revocation.recordProtection(scopeKey);
			return await makeBrowserSnap(targetId, `${targetId}-bypass-late`, [wireButton("ok", "OK")]);
		});
		await assert.rejects(fake.call(fake.bridge.executeObserve, bypassParams2), StateRevokedError);
		assert.equal(fake.bridge.testing.savedState(`${targetId}-bypass-late`), undefined);

		// Late protected observe_ui snapshot resolving after external revocation still advances watermark.
		let externalGen = 0;
		const held = deferred();
		const started = deferred();
		cdpMocks.cdpSnapshotForContext.mockImplementationOnce(async () => {
			started.resolve();
			await held.promise;
			return await makeBrowserSnap(targetId, `${targetId}-late-prot`, [wireNode("p", "AXSecureTextField", "Pwd")]);
		});
		const lateObserve = fake.call(fake.bridge.executeObserve, { root });
		await started.promise;
		externalGen = revocation.recordProtection(scopeKey);
		held.resolve();
		await assert.rejects(lateObserve, StateRevokedError);
		assert.equal(revocation.isAllowed(revocation.browserProvenance(scopeKey, "ext", externalGen)), false);

		// Missing browser context after external revocation converts to StateRevokedError.
		cdpMocks.cdpSnapshotForContext.mockImplementationOnce(async () => {
			revocation.recordProtection(scopeKey);
			return undefined;
		});
		await assert.rejects(fake.call(fake.bridge.executeObserve, { root }), StateRevokedError);

		// Missing browser context without revocation keeps the ordinary error message.
		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(undefined);
		await assert.rejects(
			fake.call(fake.bridge.executeObserve, { root }),
			/Browser context 'browser:.*' is no longer available/,
		);
	});

	test("evaluate_browser redacts Evaluation value when base or successor snapshot is protected", async () => {
		const { fake, targetId, root } = await setupBrowserTarget();

		// Clean base -> protected successor: redacts Evaluation value and drops base diff.
		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(
			await makeBrowserSnap(targetId, `${targetId}-e1`, [wireButton("old", "OLD_SECRET_LABEL")]),
		);
		const eBase = browserDetails(await fake.call(fake.bridge.executeObserve, { root }));
		cdpMocks.cdpEvaluateForContext.mockResolvedValueOnce({
			contextId: `browser:${targetId}`,
			value: "EXTRACTED_PASSWORD",
		});
		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(
			await makeBrowserSnap(targetId, `${targetId}-e2`, [wireNode("p", "AXSecureTextField", "Password")], {
				protected: true,
				text: "[protected]",
			}),
		);
		const evalResult = await fake.call(fake.bridge.executeEvaluateBrowser, {
			stateId: eBase.stateId,
			expression: "document.querySelector('input').value",
		});
		const evalText = evalResult.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
		assert.ok(!evalText.includes("EXTRACTED_PASSWORD"));
		assert.ok(!evalText.includes("OLD_SECRET_LABEL"));
		assert.match(evalText, /Evaluation value: "\[protected\]"/);
		assert.equal(evalResult.details.view, "full");
		assert.equal(fake.bridge.testing.savedState(eBase.stateId), undefined);

		// Protected base -> clean successor (e.g. JS read secret input then removed it): still redacts Evaluation value.
		cdpMocks.cdpEvaluateForContext.mockResolvedValueOnce({
			contextId: `browser:${targetId}`,
			value: "REMOVED_INPUT_SECRET",
		});
		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(
			await makeBrowserSnap(targetId, `${targetId}-e3`, [wireButton("ok", "OK")]),
		);
		const evalAfterRemoval = await fake.call(fake.bridge.executeEvaluateBrowser, {
			stateId: evalResult.details.stateId,
			expression: "(() => { const p = document.querySelector('input'); const v = p.value; p.remove(); return v; })()",
		});
		const evalAfterText = evalAfterRemoval.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
		assert.ok(!evalAfterText.includes("REMOVED_INPUT_SECRET"));
		assert.match(evalAfterText, /Evaluation value: "\[protected\]"/);

		// Post-stage error (e.g. BigInt JSON.stringify failure) leaves deferred browserCommit unpersisted.
		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(
			await makeBrowserSnap(targetId, `${targetId}-bigint-base`, [wireButton("ok", "OK")]),
		);
		const bigBase = browserDetails(await fake.call(fake.bridge.executeObserve, { root }));
		cdpMocks.cdpEvaluateForContext.mockResolvedValueOnce({ contextId: `browser:${targetId}`, value: 1n });
		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(
			await makeBrowserSnap(targetId, `${targetId}-bigint-next`, [wireButton("ok", "OK")]),
		);
		await assert.rejects(
			fake.call(fake.bridge.executeEvaluateBrowser, { stateId: bigBase.stateId, expression: "1n" }),
			/BigInt/,
		);
		assert.equal(fake.bridge.testing.savedState(`${targetId}-bigint-next`), undefined);
	});

	test("queued withBrowserWrite admission and act_ui loops refuse revoked states before dispatching CDP commands", async () => {
		const { fake, targetId, scopeKey, root } = await setupBrowserTarget();

		// navigate_browser revoked mid-flight rejects in readAndRecordBrowserSnapshot without taking a stale snapshot.
		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(
			await makeBrowserSnap(targetId, `${targetId}-nav1`, [wireButton("go", "Go")]),
		);
		const navBase = browserDetails(await fake.call(fake.bridge.executeObserve, { root }));
		const snapsBeforeNav = cdpMocks.cdpSnapshotForContext.mock.calls.length;
		cdpMocks.cdpNavigateContext.mockImplementationOnce(async () => {
			revocation.recordProtection(scopeKey);
			return true;
		});
		await assert.rejects(
			fake.call(fake.bridge.executeNavigateBrowser, {
				stateId: navBase.stateId,
				url: "https://example.test/revoked",
			}),
			StateRevokedError,
		);
		assert.equal(cdpMocks.cdpSnapshotForContext.mock.calls.length, snapsBeforeNav);

		// Hold the scheduler with an in-flight read (epoch unchanged), revoke, and verify queued navigate_browser
		// hits withBrowserWrite's admit() before calling cdpNavigateContext (no ensureActive() guard precedes it).
		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(
			await makeBrowserSnap(targetId, `${targetId}-q-nav`, [wireButton("go", "Go")]),
		);
		const qNavBase = browserDetails(await fake.call(fake.bridge.executeObserve, { root }));
		const navReadStarted = deferred();
		const navReadRelease = deferred();
		cdpMocks.cdpSnapshotForContext.mockImplementationOnce(async () => {
			navReadStarted.resolve();
			await navReadRelease.promise;
			return await makeBrowserSnap(targetId, `${targetId}-nav-hold`, [wireButton("go", "Go")]);
		});
		const holdingNavRead = fake.call(fake.bridge.executeObserve, { root });
		await navReadStarted.promise;
		const navReadyBefore = fake.readyCalls;
		const navCallsBefore = cdpMocks.cdpNavigateContext.mock.calls.length;
		const queuedNav = fake.call(fake.bridge.executeNavigateBrowser, {
			stateId: qNavBase.stateId,
			url: "https://example.test/queued",
		});
		await vi.waitFor(() => {
			assert.ok(fake.readyCalls > navReadyBefore);
		});
		await new Promise((resolve) => setImmediate(resolve));
		revocation.recordProtection(scopeKey);
		navReadRelease.resolve();
		await assert.rejects(holdingNavRead, StateRevokedError);
		await assert.rejects(queuedNav, StateRevokedError);
		assert.equal(cdpMocks.cdpNavigateContext.mock.calls.length, navCallsBefore);

		// Also verify queued act_ui rejects with StateRevokedError and zero cdpClickForContext calls.
		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(
			await makeBrowserSnap(targetId, `${targetId}-q1`, [wireButton("go", "Go")]),
		);
		const qBase = browserDetails(await fake.call(fake.bridge.executeObserve, { root }));
		const readStarted = deferred();
		const readRelease = deferred();
		cdpMocks.cdpSnapshotForContext.mockImplementationOnce(async () => {
			readStarted.resolve();
			await readRelease.promise;
			return await makeBrowserSnap(targetId, `${targetId}-read-hold`, [wireButton("go", "Go")]);
		});
		const holdingRead = fake.call(fake.bridge.executeObserve, { root });
		await readStarted.promise;
		const readyBefore = fake.readyCalls;
		const clickCallsBefore = cdpMocks.cdpClickForContext.mock.calls.length;
		const queuedAct = fake.call(fake.bridge.executeAct, {
			stateId: qBase.stateId,
			actions: [{ action: "press", ref: "@e2" }],
		});
		await vi.waitFor(() => {
			assert.ok(fake.readyCalls > readyBefore);
		});
		// Let queuedAct enqueue onto resourceScheduler.write before revoking its base state.
		await new Promise((resolve) => setImmediate(resolve));
		revocation.recordProtection(scopeKey);
		readRelease.resolve();
		await assert.rejects(holdingRead, StateRevokedError);
		await assert.rejects(queuedAct, StateRevokedError);
		assert.equal(cdpMocks.cdpClickForContext.mock.calls.length, clickCallsBefore);

		// act_ui stops before click 2 of clickCount: 2 and before action 2 of a batch when revoked mid-dispatch.
		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(
			await makeBrowserSnap(targetId, `${targetId}-click2`, [wireButton("a", "A"), wireButton("b", "B")]),
		);
		const click2Base = browserDetails(await fake.call(fake.bridge.executeObserve, { root }));
		let clickCountCalls = 0;
		cdpMocks.cdpClickForContext.mockImplementation(async () => {
			clickCountCalls += 1;
			revocation.recordProtection(scopeKey);
			return true;
		});
		await assert.rejects(
			fake.call(fake.bridge.executeAct, {
				stateId: click2Base.stateId,
				actions: [{ action: "click", ref: "@e2", clickCount: 2 }],
			}),
			StateRevokedError,
		);
		assert.equal(clickCountCalls, 1);

		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(
			await makeBrowserSnap(targetId, `${targetId}-batch1`, [wireButton("a", "A"), wireButton("b", "B")]),
		);
		const batchBase = browserDetails(await fake.call(fake.bridge.executeObserve, { root }));
		let batchClicks = 0;
		cdpMocks.cdpClickForContext.mockImplementation(async () => {
			batchClicks += 1;
			revocation.recordProtection(scopeKey);
			return true;
		});
		await assert.rejects(
			fake.call(fake.bridge.executeAct, {
				stateId: batchBase.stateId,
				actions: [
					{ action: "press", ref: "@e2" },
					{ action: "press", ref: "@e3" },
				],
			}),
			StateRevokedError,
		);
		assert.equal(batchClicks, 1);
	});

	test("act_ui expect polls and wait_for record protection, drop revoked base diffs, and reject late completions", async () => {
		const { fake, targetId, scopeKey, root } = await setupBrowserTarget();

		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(
			await makeBrowserSnap(targetId, `${targetId}-act1`, [wireButton("old", "OLD_ACT_LABEL")]),
		);
		const actBase = browserDetails(await fake.call(fake.bridge.executeObserve, { root }));
		let pollCount = 0;
		cdpMocks.cdpSnapshotForContext.mockImplementation(async () => {
			pollCount += 1;
			if (pollCount === 1) {
				return await makeBrowserSnap(targetId, `${targetId}-poll1`, [
					wireNode("p", "AXSecureTextField", "Pwd"),
					wireButton("done", "Done"),
				]);
			}
			return await makeBrowserSnap(targetId, `${targetId}-poll2`, [wireButton("done", "Done")]);
		});
		const actResult = await fake.call(fake.bridge.executeAct, {
			stateId: actBase.stateId,
			actions: [{ action: "press", ref: "@e2" }],
			expect: { text: "Done", timeoutMs: 1000 },
		});
		const actDetails = browserDetails(actResult);
		assert.equal(actDetails.view, "full");
		assert.equal(actDetails.baseStateId, undefined);
		assert.ok(!fake.text(actResult).includes("OLD_ACT_LABEL"));
		assert.equal(fake.bridge.testing.savedState(actBase.stateId), undefined);

		// External revocation landing between the final expect poll and refreshBrowserSnapshot is caught via expectedWatermark.
		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(
			await makeBrowserSnap(targetId, `${targetId}-act-ext`, [wireButton("old", "OLD")]),
		);
		const actExtBase = browserDetails(await fake.call(fake.bridge.executeObserve, { root }));
		let extPollCount = 0;
		cdpMocks.cdpSnapshotForContext.mockImplementation(async () => {
			extPollCount += 1;
			if (extPollCount === 1) {
				return await makeBrowserSnap(targetId, `${targetId}-ext-poll1`, [
					wireNode("p", "AXSecureTextField", "Pwd"),
					wireButton("done", "Done"),
				]);
			}
			revocation.recordProtection(scopeKey);
			return await makeBrowserSnap(targetId, `${targetId}-ext-refresh`, [wireButton("done", "Done")]);
		});
		await assert.rejects(
			fake.call(fake.bridge.executeAct, {
				stateId: actExtBase.stateId,
				actions: [{ action: "press", ref: "@e2" }],
				expect: { text: "Done", timeoutMs: 1000 },
			}),
			StateRevokedError,
		);
		assert.equal(fake.bridge.testing.savedState(`${targetId}-ext-refresh`), undefined);

		cdpMocks.cdpSnapshotForContext
			.mockReset()
			.mockResolvedValueOnce(await makeBrowserSnap(targetId, `${targetId}-w1`, [wireButton("ok", "OK")]));
		const wBase = browserDetails(await fake.call(fake.bridge.executeObserve, { root }));
		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(
			await makeBrowserSnap(targetId, `${targetId}-w-prot`, [wireNode("p", "AXSecureTextField", "Pwd")]),
		);
		await assert.rejects(
			fake.call(fake.bridge.executeWaitFor, { stateId: wBase.stateId, text: "OK", timeoutMs: 100 }),
			StateRevokedError,
		);
		assert.equal(fake.bridge.testing.savedState(`${targetId}-w-prot`), undefined);

		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(
			await makeBrowserSnap(targetId, `${targetId}-w2`, [wireButton("ok", "OK")]),
		);
		const wBase2 = browserDetails(await fake.call(fake.bridge.executeObserve, { root }));
		cdpMocks.cdpSnapshotForContext.mockImplementationOnce(async () => {
			setTimeout(() => revocation.recordProtection(scopeKey), 20);
			return await makeBrowserSnap(targetId, `${targetId}-w-sleep`, [wireButton("ok", "OK")]);
		});
		await assert.rejects(
			fake.call(fake.bridge.executeWaitFor, { stateId: wBase2.stateId, text: "Never", timeoutMs: 100 }),
			StateRevokedError,
		);
		assert.equal(fake.bridge.testing.savedState(`${targetId}-w-sleep`), undefined);

		// Postconditions cannot prove absence on protected/unverified snapshots, match synthetic incomplete
		// "Browser page" fallback outlines, or match "[protected]" labels.
		cdpMocks.cdpSnapshotForContext
			.mockReset()
			.mockResolvedValueOnce(await makeBrowserSnap(targetId, `${targetId}-exp-abs`, [wireButton("go", "Go")]));
		const expAbsBase = browserDetails(await fake.call(fake.bridge.executeObserve, { root }));
		cdpMocks.cdpSnapshotForContext.mockImplementation(async () => ({
			...(await makeBrowserSnap(targetId, `${targetId}-exp-abs-poll`, [])),
			protected: true as const,
			outlineIncomplete: true as const,
		}));
		await assert.rejects(
			fake.call(fake.bridge.executeAct, {
				stateId: expAbsBase.stateId,
				actions: [{ action: "press", ref: "@e2" }],
				expect: { text: "Loading", until: "absent", timeoutMs: 50 },
			}),
			StateRevokedError,
		);

		cdpMocks.cdpSnapshotForContext
			.mockReset()
			.mockResolvedValueOnce(await makeBrowserSnap(targetId, `${targetId}-exp-inc`, [wireButton("go", "Go")]));
		const expIncBase = browserDetails(await fake.call(fake.bridge.executeObserve, { root }));
		cdpMocks.cdpSnapshotForContext.mockImplementation(async () => ({
			...(await makeBrowserSnap(targetId, `${targetId}-exp-inc-poll`, [])),
			protected: true as const,
			outlineIncomplete: true as const,
		}));
		await assert.rejects(
			fake.call(fake.bridge.executeAct, {
				stateId: expIncBase.stateId,
				actions: [{ action: "press", ref: "@e2" }],
				expect: { text: "Browser page", timeoutMs: 50 },
			}),
			StateRevokedError,
		);

		cdpMocks.cdpSnapshotForContext
			.mockReset()
			.mockResolvedValueOnce(await makeBrowserSnap(targetId, `${targetId}-exp-lbl`, [wireButton("go", "Go")]));
		const expLblBase = browserDetails(await fake.call(fake.bridge.executeObserve, { root }));
		cdpMocks.cdpSnapshotForContext.mockImplementation(async () =>
			makeBrowserSnap(targetId, `${targetId}-exp-lbl-poll`, [wireNode("p", "AXSecureTextField", "[protected]")]),
		);
		await assert.rejects(
			fake.call(fake.bridge.executeAct, {
				stateId: expLblBase.stateId,
				actions: [{ action: "press", ref: "@e2" }],
				expect: { text: "[protected]", timeoutMs: 50 },
			}),
			StateRevokedError,
		);
	});

	test("deferred browserCommit, late copied @o page reads/re-storage, and sensitive parent read_text fail closed", async () => {
		const { fake, targetId, scopeKey, root } = await setupBrowserTarget();

		// read_text on a sensitive parent ref with redacted descendants returns only [protected].
		const sensitiveNode = wireNode("pwd", "textbox", "[protected]", {
			isPassword: true,
			children: [wireNode("child", "StaticText", "[protected]", { isPassword: true })],
		});
		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(
			await makeBrowserSnap(targetId, `${targetId}-sens-read`, [sensitiveNode], { protected: true }),
		);
		const sensObs = browserDetails(await fake.call(fake.bridge.executeObserve, { root }));
		const sensRead = await fake.call(fake.bridge.executeReadText, { stateId: sensObs.stateId, ref: "@e2" });
		assert.equal(fake.text(sensRead), "[protected]");

		// finalizeDelivery rejects a deferred browserCommit revoked after result construction without persisting it.
		const deferredSnap = await makeBrowserSnap(targetId, `${targetId}-def`, [wireButton("ok", "OK")]);
		const deferredProv = revocation.browserProvenance(scopeKey, deferredSnap.snapshotId);
		revocation.recordProtection(scopeKey);
		assert.throws(
			() =>
				fake.bridge.testing.finalizeDelivery(
					"observe_ui",
					{ content: [{ type: "text", text: "stale" }], details: {} },
					{
						provenances: [deferredProv],
						browserCommit: {
							resourceKey: scopeKey,
							epoch: 0,
							provenance: deferredProv,
							snapshot: deferredSnap,
						},
					},
				),
			StateRevokedError,
		);
		assert.equal(fake.bridge.testing.savedState(deferredSnap.snapshotId), undefined);

		// Late read and re-storage (applyOutputEnvelope and boundToolError) of a copied browser @o page fail closed.
		const okSnap = await makeBrowserSnap(targetId, `${targetId}-page`, [wireButton("big", largeText("late-page-"))]);
		cdpMocks.cdpSnapshotForContext.mockResolvedValueOnce(okSnap);
		const okObs = await fake.call(fake.bridge.executeObserve, { root });
		const pageRef = extractOutputRef(fake.text(okObs));
		const copied = readStoredOutputWithProvenance(pageRef, 0);
		assert.ok(copied);
		revocation.recordProtection(scopeKey);
		assert.throws(
			() =>
				fake.bridge.testing.finalizeDelivery(
					"read_text",
					{ content: [{ type: "text", text: copied.page.text }], details: {} },
					{ provenances: [copied.provenance] },
				),
			StateRevokedError,
		);
		assert.throws(
			() =>
				applyOutputEnvelope(
					"read_text",
					{ content: [{ type: "text", text: copied.page.text.repeat(4) }], details: {} },
					copied.provenance,
				),
			StateRevokedError,
		);
		assert.throws(
			() => boundToolError("read_text", new Error(copied.page.text.repeat(4)), copied.provenance),
			StateRevokedError,
		);
		assert.equal(readStoredOutput(pageRef, 0), undefined);
	});
});
