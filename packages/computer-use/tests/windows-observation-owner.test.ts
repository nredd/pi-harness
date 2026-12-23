import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import {
	executeAct,
	executeFind,
	executeObserve,
	executeReadText,
	executeSearchUi,
	executeWaitFor,
	terminalDesktopActionResult,
	testing,
} from "../src/bridge.ts";
import { currentPlatformBackend, platformBackendForRuntime } from "../src/platform/index.ts";
import { windowsHelper } from "../src/platform/windows/helper.ts";
import { desktopDetails, terminalDetails } from "./support/tool-details.ts";

const root = {
	kind: "window",
	rootRef: "native-notes",
	windowId: 232,
	pid: 101,
	title: "Notes",
	appName: "Notes",
	processName: "notes.exe",
	isFocused: true,
};
const stale = Object.assign(new Error("Wait target no longer belongs to its admitted PID"), { code: "root_stale" });

test("Windows live observation commands carry the admitted PID and HWND", async ({ onTestFinished }) => {
	const original = { ...currentPlatformBackend };
	const cwd = makeTestTempDir("cu-observation-owner-", onTestFinished);
	onTestFinished(() => {
		Object.assign(currentPlatformBackend, original);
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});
	vi.stubEnv("PI_CODING_AGENT_DIR", cwd);
	vi.stubEnv("PI_COMPUTER_USE_BLOCKED_APPS", undefined);
	vi.stubEnv("PI_COMPUTER_USE_CDP_PORT", undefined);
	Object.assign(currentPlatformBackend, platformBackendForRuntime("win32"), {
		ensureReady: async (_ctx: unknown, state: unknown) => state,
	});
	let ownerPresent = true;
	const command = vi.spyOn(windowsHelper, "command").mockImplementation(async (name, args) => {
		switch (name) {
			case "listRoots":
				return { roots: ownerPresent ? [root] : [], complete: true };
			case "look":
				return {
					lookId: "notes-look",
					window: { rootRef: root.rootRef, framePoints: { x: 0, y: 0, w: 100, h: 100 }, scaleFactor: 1 },
					outline: {
						ref: "native-window",
						role: "window",
						title: "Notes",
						children: [{ ref: "native-save", role: "button", title: "Save", actions: ["press"] }],
					},
					readText: { requested: false, executed: false },
				};
			case "uiaReadText":
				return { text: "Save", offset: 0, limit: 4, totalChars: 4, hasMore: false };
			case "act":
				return { outcome: "worked", method: "uia" };
			case "uiaWaitFor":
				if (args?.gone) ownerPresent = false;
				throw stale;
			default:
				throw new Error(`Unexpected helper command ${name}`);
		}
	});
	const ctx = {
		cwd,
		hasUI: false,
		ui: { notify() {} },
		sessionManager: { getBranch: () => [] },
	} as unknown as Parameters<typeof executeFind>[4];
	const found = await executeFind("t", {}, undefined, undefined, ctx);
	const observed = await executeObserve(
		"t",
		{ root: found.details.windows[0].windowRef, mode: "semantic" },
		undefined,
		undefined,
		ctx,
	);
	const stateId = desktopDetails(observed).capture.stateId;
	const search = await executeSearchUi("t", { stateId, text: "Save" }, undefined, undefined, ctx);
	const ref = search.details.matches?.[0].ref;
	await executeReadText("t", { stateId, ref: ref ?? "" }, undefined, undefined, ctx);
	const bound = { lookId: "notes-look", pid: root.pid, windowId: root.windowId };
	expect(command.mock.calls.find(([name]) => name === "uiaReadText")?.[1]).toMatchObject({
		...bound,
		elementRef: "native-save",
	});
	await expect(executeWaitFor("t", { stateId, text: "Save" }, undefined, undefined, ctx)).rejects.toMatchObject({
		code: "root_stale",
	});
	expect(command.mock.calls.find(([name]) => name === "uiaWaitFor")?.[1]).toMatchObject(bound);

	vi.useFakeTimers();
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const acting = executeAct(
		"t",
		{ stateId, actions: [{ action: "press", ref }], expect: { text: "Save", until: "absent" } },
		undefined,
		undefined,
		ctx,
	);
	const [result] = await Promise.all([acting, vi.runAllTimersAsync()]);
	expect(result.details).toMatchObject({ status: "target_closed", error: { code: "root_stale" } });
	const waits = command.mock.calls.filter(([name]) => name === "uiaWaitFor");
	expect(waits).toHaveLength(2);
	expect(waits[1][1]).toMatchObject({ ...bound, gone: true });
	expect(result.details).toHaveProperty("execution");
	expect(result.details).not.toHaveProperty("execution.verification");
});

test("A Windows root ref denotes one window instance, never a same-HWND replacement", async ({ onTestFinished }) => {
	const original = { ...currentPlatformBackend };
	const cwd = makeTestTempDir("cu-observation-instance-", onTestFinished);
	onTestFinished(() => {
		Object.assign(currentPlatformBackend, original);
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});
	vi.stubEnv("PI_CODING_AGENT_DIR", cwd);
	vi.stubEnv("PI_COMPUTER_USE_BLOCKED_APPS", undefined);
	vi.stubEnv("PI_COMPUTER_USE_CDP_PORT", undefined);
	Object.assign(currentPlatformBackend, platformBackendForRuntime("win32"), {
		ensureReady: async (_ctx: unknown, state: unknown) => state,
	});
	// The helper issues a new native ref when a window reusing the HWND and PID replaces the original.
	let listed: Record<string, unknown> = { ...root, rootRef: "@w1" };
	const command = vi.spyOn(windowsHelper, "command").mockImplementation(async (name, args) => {
		switch (name) {
			case "listRoots":
				return { roots: [listed], complete: true };
			case "look":
				return {
					lookId: `look-${String(args?.rootRef)}`,
					window: { rootRef: args?.rootRef, framePoints: { x: 0, y: 0, w: 100, h: 100 }, scaleFactor: 1 },
					outline: { ref: "native-window", role: "window", title: "Notes", children: [] },
					readText: { requested: false, executed: false },
				};
			default:
				throw new Error(`Unexpected helper command ${name}`);
		}
	});
	const ctx = {
		cwd,
		hasUI: false,
		ui: { notify() {} },
		sessionManager: { getBranch: () => [] },
	} as unknown as Parameters<typeof executeFind>[4];
	const observe = async (rootRef: string) =>
		await executeObserve("t", { root: rootRef, mode: "semantic" }, undefined, undefined, ctx);
	const originalRef = (await executeFind("t", {}, undefined, undefined, ctx)).details.windows[0].windowRef;
	await observe(originalRef);

	listed = { ...root, rootRef: "@w2" };
	await expect(observe(originalRef)).rejects.toMatchObject({
		code: "root_stale",
		message: expect.stringContaining("original owner and window instance"),
	});
	const looks = () => command.mock.calls.filter(([name]) => name === "look").map(([, args]) => args?.rootRef);
	expect(looks()).toEqual(["@w1"]);

	const replacement = (await executeFind("t", {}, undefined, undefined, ctx)).details.windows[0];
	expect(replacement.windowRef).not.toBe(originalRef);
	expect(replacement.nativeWindowRef).toBe("@w2");
	await observe(replacement.windowRef);
	expect(looks()).toEqual(["@w1", "@w2"]);
	// Rediscovery never revives the old ref onto the replacement.
	await expect(observe(originalRef)).rejects.toMatchObject({ code: "root_stale" });

	// A root the helper could not bind is listed as unbound and refused, distinctly from a stale one.
	listed = { ...root, rootRef: "@w3", instanceUnavailable: true };
	const unbound = await executeFind("t", {}, undefined, undefined, ctx);
	expect(unbound.details.windows[0]).toMatchObject({ nativeWindowRef: "@w3", instanceUnavailable: true });
	expect(JSON.stringify(unbound.content)).toContain("unbound");
	await expect(observe(unbound.details.windows[0].windowRef)).rejects.toMatchObject({
		code: "root_stale",
		message: expect.stringContaining("could not be admitted"),
	});
	expect(looks()).toEqual(["@w1", "@w2"]);
});

test("A Windows root ref from an earlier helper lifetime never observes a same-HWND replacement", async ({
	onTestFinished,
}) => {
	const original = { ...currentPlatformBackend };
	const cwd = makeTestTempDir("cu-observation-restart-", onTestFinished);
	onTestFinished(() => {
		Object.assign(currentPlatformBackend, original);
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});
	vi.stubEnv("PI_CODING_AGENT_DIR", cwd);
	vi.stubEnv("PI_COMPUTER_USE_BLOCKED_APPS", undefined);
	vi.stubEnv("PI_COMPUTER_USE_CDP_PORT", undefined);
	Object.assign(currentPlatformBackend, platformBackendForRuntime("win32"), {
		ensureReady: async (_ctx: unknown, state: unknown) => state,
	});
	// Each helper lifetime numbers root refs under its own nonce in the high 32 bits (`RefStore::default`).
	const lifetimeRef = (nonce: number) => `@w${nonce * 2 ** 32 + 1}`;
	let listed: Record<string, unknown> = { ...root, rootRef: lifetimeRef(3) };
	const command = vi.spyOn(windowsHelper, "command").mockImplementation(async (name, args) => {
		switch (name) {
			case "listRoots":
				return { roots: [listed], complete: true };
			case "look":
				return {
					lookId: `look-${String(args?.rootRef)}`,
					window: { rootRef: args?.rootRef, framePoints: { x: 0, y: 0, w: 100, h: 100 }, scaleFactor: 1 },
					outline: { ref: "native-window", role: "window", title: "Notes", children: [] },
					readText: { requested: false, executed: false },
				};
			default:
				throw new Error(`Unexpected helper command ${name}`);
		}
	});
	const ctx = {
		cwd,
		hasUI: false,
		ui: { notify() {} },
		sessionManager: { getBranch: () => [] },
	} as unknown as Parameters<typeof executeFind>[4];
	const observe = async (rootRef: string) =>
		await executeObserve("t", { root: rootRef, mode: "semantic" }, undefined, undefined, ctx);
	const originalRef = (await executeFind("t", {}, undefined, undefined, ctx)).details.windows[0].windowRef;
	await observe(originalRef);

	// The helper exits and the window is replaced with the same HWND and PID and no tag; the
	// restarted helper tags it and lists it as its own first root.
	windowsHelper.dispose();
	listed = { ...root, rootRef: lifetimeRef(5) };
	await expect(observe(originalRef)).rejects.toMatchObject({ code: "root_stale" });
	const looks = () => command.mock.calls.filter(([name]) => name === "look").map(([, args]) => args?.rootRef);
	expect(looks()).toEqual([lifetimeRef(3)]);
	const replacement = (await executeFind("t", {}, undefined, undefined, ctx)).details.windows[0];
	expect(replacement.windowRef).not.toBe(originalRef);
	await observe(replacement.windowRef);
	await expect(observe(originalRef)).rejects.toMatchObject({ code: "root_stale" });
	expect(looks()).toEqual([lifetimeRef(3), lifetimeRef(5)]);
});

test("Windows root identity is the instance native ref, never the HWND", async ({ onTestFinished }) => {
	const original = { ...currentPlatformBackend };
	onTestFinished(() => {
		Object.assign(currentPlatformBackend, original);
		vi.restoreAllMocks();
	});
	Object.assign(currentPlatformBackend, platformBackendForRuntime("win32"));
	const target = {
		appName: "Notes",
		appId: "notes.exe",
		pid: root.pid,
		windowTitle: "Notes",
		windowId: root.windowId,
		windowRef: "@r1",
		nativeWindowRef: "@w1",
		framePoints: { x: 0, y: 0, w: 100, h: 100 },
		scaleFactor: 1,
	};
	// Outline reuse: a same-HWND replacement (another native ref) is a different root.
	const same = testing.sameRootIdentity;
	expect(same(target, { ...target })).toBe(true);
	expect(same(target, { ...target, nativeWindowRef: "@w2" })).toBe(false);
	expect(same({ ...target, nativeWindowRef: undefined }, { ...target, nativeWindowRef: undefined })).toBe(false);

	// Terminal probe: only the replacement is listed under the same HWND, so the target closed.
	let listed: Record<string, unknown>[] = [{ ...root, rootRef: "@w2" }];
	vi.spyOn(windowsHelper, "command").mockImplementation(async () => ({ roots: listed, complete: true }));
	const terminal = async () =>
		await testing.runInOperation(
			async () => await terminalDesktopActionResult(target, "s1", { strategy: "act", rootDelta: [] }, new Error("x")),
		);
	const replaced = await terminal();
	expect(terminalDetails(replaced).status).toBe("target_closed");
	expect(desktopDetails(replaced).execution.rootDelta).toContainEqual(
		expect.objectContaining({ change: "closed", ref: "@r1", metadata: { source: "post_action_identity_probe" } }),
	);
	listed = [{ ...root, rootRef: "@w1" }];
	expect((await terminal()).details.status).not.toBe("target_closed");
});

test("Windows partial listings and incomplete UIA waits fail closed instead of proving absence", async ({
	onTestFinished,
}) => {
	const original = { ...currentPlatformBackend };
	const cwd = makeTestTempDir("cu-windows-incomplete-", onTestFinished);
	onTestFinished(() => {
		Object.assign(currentPlatformBackend, original);
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});
	vi.stubEnv("PI_CODING_AGENT_DIR", cwd);
	vi.stubEnv("PI_COMPUTER_USE_BLOCKED_APPS", undefined);
	vi.stubEnv("PI_COMPUTER_USE_CDP_PORT", undefined);
	Object.assign(currentPlatformBackend, platformBackendForRuntime("win32"), {
		ensureReady: async (_ctx: unknown, state: unknown) => state,
	});
	let rootsReply: Record<string, unknown> = { roots: [root], complete: true };
	let waitReply: Record<string, unknown> = {
		found: false,
		timedOut: true,
		complete: false,
		incomplete: true,
		nodeCount: 200,
	};
	let pidScopedEmpty = false;
	let listCalls = 0;
	vi.spyOn(windowsHelper, "command").mockImplementation(async (name, args) => {
		switch (name) {
			case "listRoots":
				listCalls += 1;
				if (pidScopedEmpty && (args as { pid?: number } | undefined)?.pid === root.pid) {
					return { roots: [], complete: false };
				}
				return rootsReply;
			case "look":
				return {
					lookId: "notes-look",
					window: { rootRef: root.rootRef, framePoints: { x: 0, y: 0, w: 100, h: 100 }, scaleFactor: 1 },
					outline: {
						ref: "native-window",
						role: "window",
						title: "Notes",
						children: [{ ref: "native-save", role: "button", title: "Save", actions: ["press"] }],
					},
					readText: { requested: false, executed: false },
				};
			case "act":
				return { outcome: "worked", rootDelta: [] };
			case "actBatch":
				return { outcome: "worked", results: [{ outcome: "worked" }], rootDelta: [] };
			case "uiaWaitFor":
				return waitReply;
			default:
				throw new Error(`Unexpected helper command ${name}`);
		}
	});
	const ctx = {
		cwd,
		hasUI: false,
		ui: { notify() {} },
		sessionManager: { getBranch: () => [] },
	} as unknown as Parameters<typeof executeFind>[4];
	const found = await executeFind("t", {}, undefined, undefined, ctx);
	const rootRef = found.details.windows[0].windowRef;
	const observed = await executeObserve("t", { root: rootRef, mode: "semantic" }, undefined, undefined, ctx);
	const stateId = desktopDetails(observed).capture.stateId;

	// An incomplete wait_for (or an unconfirmed gone without complete: true) stays inconclusive.
	for (const reply of [
		{ found: false, timedOut: true, complete: false, incomplete: true, nodeCount: 200 },
		{ found: true, gone: true, nodeCount: 2 },
	]) {
		waitReply = reply;
		const waited = await executeWaitFor(
			"t",
			{ stateId, text: "Save", until: "absent", timeoutMs: 250 },
			undefined,
			undefined,
			ctx,
		);
		expect(waited.details).toMatchObject({ found: false, inconclusive: true });
		expect(waited.details.gone).toBeUndefined();
	}

	// A partial listing that still names the root resolves it; one that omits it fails with inventory_incomplete.
	rootsReply = { roots: [root], complete: false };
	await executeObserve("t", { root: rootRef, mode: "semantic" }, undefined, undefined, ctx);

	rootsReply = { roots: [], complete: false };
	await expect(
		executeObserve("t", { root: rootRef, mode: "semantic" }, undefined, undefined, ctx),
	).rejects.toMatchObject({
		code: "inventory_incomplete",
	});

	// Partial listings during frontmost lookup fail closed with inventory_incomplete unless an explicit focused root is present.
	for (const partialFirst of [
		{ roots: [], complete: false },
		{ roots: [{ ...root, isFocused: false }], complete: false },
	]) {
		rootsReply = partialFirst;
		await expect(executeObserve("t", { mode: "semantic" }, undefined, undefined, ctx)).rejects.toMatchObject({
			code: "inventory_incomplete",
		});
	}

	// An empty partial per-PID listing during frontmost observation also fails closed with inventory_incomplete.
	rootsReply = { roots: [root], complete: false };
	pidScopedEmpty = true;
	const callsBefore = listCalls;
	await expect(executeObserve("t", { mode: "semantic" }, undefined, undefined, ctx)).rejects.toMatchObject({
		code: "inventory_incomplete",
	});
	expect(listCalls - callsBefore).toBe(3);
	pidScopedEmpty = false;
	rootsReply = { roots: [], complete: false };

	// executeAct expect with until: "absent" also fails closed on incomplete or unconfirmed gone waits.
	rootsReply = { roots: [root], complete: true };
	for (const reply of [
		{ found: false, timedOut: true, complete: false, incomplete: true, nodeCount: 200 },
		{ found: true, gone: true, nodeCount: 2 },
	]) {
		const fresh = await executeObserve("t", { root: rootRef, mode: "semantic" }, undefined, undefined, ctx);
		waitReply = reply;
		const acted = await executeAct(
			"t",
			{
				stateId: desktopDetails(fresh).capture.stateId,
				actions: [{ action: "press", ref: "@e2" }],
				expect: { text: "Save", until: "absent", timeoutMs: 250 },
			},
			undefined,
			undefined,
			ctx,
		);
		expect(desktopDetails(acted).execution.verification?.status).toBe("inconclusive");
		expect(desktopDetails(acted).execution.error?.code).toBe("postcondition_inconclusive");
	}
	rootsReply = { roots: [], complete: false };

	// Authoritative closure probe refuses a partial listing rather than claiming target_closed.
	const target = {
		appName: "Notes",
		appId: "notes.exe",
		pid: root.pid,
		windowTitle: "Notes",
		windowId: root.windowId,
		windowRef: rootRef,
		nativeWindowRef: root.rootRef,
		framePoints: { x: 0, y: 0, w: 100, h: 100 },
		scaleFactor: 1,
	};
	const terminal = await testing.runInOperation(
		async () => await terminalDesktopActionResult(target, "s1", { strategy: "act", rootDelta: [] }, new Error("x")),
	);
	expect(terminalDetails(terminal).status).toBe("post_action_observation_failed");
});
