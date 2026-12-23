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
				return { roots: ownerPresent ? [root] : [] };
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
				return { roots: [listed] };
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
				return { roots: [listed] };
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
	vi.spyOn(windowsHelper, "command").mockImplementation(async () => ({ roots: listed }));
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

test("Windows root_stale after a delivered step stops the transaction instead of losing the prefix", async ({
	onTestFinished,
}) => {
	const original = { ...currentPlatformBackend };
	const cwd = makeTestTempDir("cu-windows-step-stale-", onTestFinished);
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
	let actCalls = 0;
	let listed: Record<string, unknown>[] = [{ ...root, rootRef: "@w1" }];
	vi.spyOn(windowsHelper, "command").mockImplementation(async (name, args) => {
		switch (name) {
			case "listRoots":
				return { roots: listed };
			case "look":
				if (listed[0]?.rootRef !== (args as { rootRef?: string } | undefined)?.rootRef) {
					throw Object.assign(
						new Error("Target window is no longer the admitted instance; rediscover it with find_roots"),
						{ code: "root_stale" },
					);
				}
				return {
					lookId: "notes-look",
					window: { rootRef: "@w1", framePoints: { x: 0, y: 0, w: 100, h: 100 }, scaleFactor: 1 },
					outline: {
						ref: "native-window",
						role: "window",
						title: "Notes",
						children: [{ ref: "native-save", role: "button", title: "Save", actions: ["press"] }],
					},
					readText: { requested: false, executed: false },
				};
			case "act":
				actCalls += 1;
				if (actCalls === 1) {
					listed = [{ ...root, rootRef: "@w2" }];
					return { outcome: "worked", performed: { grounding: "description", delivery: "hid" } };
				}
				throw Object.assign(
					new Error("Target window is no longer the admitted instance; rediscover it with find_roots"),
					{ code: "root_stale" },
				);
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
	const ref = search.details.matches?.[0].ref ?? "";

	// Step 1 succeeds and step 2 throws root_stale -> stopped transaction preserves step 1 as unknown.
	const result = await executeAct(
		"t",
		{
			stateId,
			actions: [
				{ action: "press", ref },
				{ action: "press", ref },
			],
		},
		undefined,
		undefined,
		ctx,
	);
	expect(actCalls).toBe(2);
	expect(terminalDetails(result).status).toBe("target_closed");
	expect(desktopDetails(result).execution).toMatchObject({
		outcome: "unknown",
		stoppedAt: 1,
		error: { code: "root_stale" },
	});
	expect(desktopDetails(result).execution.steps).toHaveLength(2);
	expect(result.content[0]).toMatchObject({
		type: "text",
		text: expect.stringContaining("Do not replay the transaction"),
	});
});

test("Windows uncertain capture and step-0 root_stale preserve reply_lost vs clean refusal", async ({
	onTestFinished,
}) => {
	const original = { ...currentPlatformBackend };
	const cwd = makeTestTempDir("cu-windows-uncertain-", onTestFinished);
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
	let lookAttempt = 0;
	vi.spyOn(windowsHelper, "command").mockImplementation(async (name) => {
		switch (name) {
			case "listRoots":
				return { roots: [{ ...root, rootRef: "@w1" }] };
			case "look":
				lookAttempt += 1;
				if (lookAttempt === 1) {
					return {
						lookId: "notes-look",
						window: { rootRef: "@w1", framePoints: { x: 0, y: 0, w: 100, h: 100 }, scaleFactor: 1 },
						outline: {
							ref: "native-window",
							role: "window",
							title: "Notes",
							children: [{ ref: "native-save", role: "button", title: "Save", actions: ["press"] }],
						},
						readText: { requested: false, executed: false },
					};
				}
				throw Object.assign(new Error("Windows helper exited before replying."), { code: "reply_lost" });
			case "act":
				throw Object.assign(
					new Error("Target window is no longer the admitted instance; rediscover it with find_roots"),
					{ code: "root_stale" },
				);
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
	const ref = search.details.matches?.[0].ref ?? "";

	// Step 0 root_stale with nothing posted still rejects cleanly.
	await expect(
		executeAct("t", { stateId, actions: [{ action: "press", ref }] }, undefined, undefined, ctx),
	).rejects.toMatchObject({
		code: "root_stale",
	});

	// Post-focus uncertain exit during observe_ui surfaces as reply_lost, not collapsed to root_stale.
	await expect(
		executeObserve("t", { root: found.details.windows[0].windowRef, mode: "fused" }, undefined, undefined, ctx),
	).rejects.toMatchObject({ code: "reply_lost" });
});
