// `find_roots` page on Windows: windows that draw nothing are omitted and counted, shell surfaces rank last.
import assert from "node:assert/strict";
import { onTestFinished, test, vi } from "vitest";
import type { PlatformRoot } from "../src/platform/types.ts";
import { createWindowsBackend, type WindowsHelperTransport } from "../src/platform/windows/backend.ts";
import { shouldPreferForegroundModalWindow } from "../src/root-selection.ts";
import { desktopRoot, installFakeDesktop } from "./support/fake-desktop.mjs";

/** One helper reply row for `listRoots`. */
const wire = (pid: number, fields: Record<string, unknown> = {}) => ({
	kind: "window",
	rootRef: `@w${pid}`,
	windowId: pid * 10,
	pid,
	appName: `app${pid}`,
	processName: `app${pid}.exe`,
	title: `Window ${pid}`,
	bounds: { x: 0, y: 0, width: 100, height: 100 },
	...fields,
});

function windowsBackend(rows: unknown[], complete = true) {
	return createWindowsBackend({
		ensureInstalled: vi.fn(),
		command: vi.fn(async () => ({ roots: rows, complete })),
		dispose: vi.fn(),
	} as unknown as WindowsHelperTransport);
}

test("the Windows listing keeps windows that draw nothing and carries why", async () => {
	const backend = windowsBackend([
		wire(1, { notDrawn: "cloaked" }),
		wire(2, { notDrawn: "zero_area", bounds: { x: 0, y: 0, width: 0, height: 0 } }),
		wire(3, { notDrawn: null }),
		wire(4, { notDrawn: "unheard_of" }),
		wire(5),
	]);
	const roots = await backend.listRoots({});
	// Every row stays listed, so a complete listing still never proves a hidden window closed.
	assert.notEqual(roots.complete, false);
	assert.deepEqual(
		roots.map((root) => [root.pid, root.notDrawn]),
		[
			[1, "cloaked"],
			[2, "zero_area"],
			[3, undefined],
			[4, undefined],
			[5, undefined],
		],
	);
});

test("a window that draws nothing is never onscreen, so it takes over no target as a modal", async () => {
	const dialog = { kind: "dialog", isModal: true, isFocused: true, zOrder: 0, isOnscreen: true };
	const [current, drawn, undrawn] = await windowsBackend([
		wire(1, { zOrder: 1 }),
		wire(2, dialog),
		wire(3, { ...dialog, notDrawn: "cloaked" }),
	]).listRoots({});
	assert.equal(undrawn.isOnscreen, false);
	assert.equal(shouldPreferForegroundModalWindow(current, drawn), true);
	assert.equal(shouldPreferForegroundModalWindow(current, undrawn), false);
});

test("the frontmost fallback skips windows that draw nothing, but keeps a focused one", async () => {
	const rows = [wire(1, { notDrawn: "cloaked" }), wire(2)];
	assert.equal((await windowsBackend(rows).getFrontmost()).pid, 2);
	const focused = [wire(2), wire(1, { notDrawn: "zero_area", isFocused: true })];
	assert.equal((await windowsBackend(focused).getFrontmost()).pid, 1);
	await assert.rejects(windowsBackend([rows[0]]).getFrontmost(), /No frontmost window was available/);
});

test("blocked and unadmitted roots stay listed as blocked when drawn, and are counted when not", async () => {
	const terminal = { appName: "cmd", appId: "cmd.exe" };
	const roots = [
		desktopRoot({ pid: 1, ...terminal }),
		desktopRoot({ pid: 2, instanceUnavailable: true }),
		hidden(3, "zero_area", terminal),
		hidden(4, "cloaked", { instanceUnavailable: true }),
	];
	const fake = await installFakeDesktop(onTestFinished, { platform: "windows", roots });
	const found = await fake.call(fake.bridge.executeFind, {});
	assert.deepEqual(
		found.details.windows.map((window) => [window.pid, window.blocked, window.instanceUnavailable]),
		[
			[1, true, undefined],
			[2, true, true],
		],
	);
	assert.deepEqual(found.details.omitted, { cloaked: 1, zeroArea: 1 });
});

const hidden = (pid: number, notDrawn: PlatformRoot["notDrawn"], fields: Partial<PlatformRoot> = {}) =>
	desktopRoot({ pid, title: "", isFocused: false, notDrawn, ...fields });

test("find_roots omits windows that draw nothing, counts them and ranks shell surfaces last", async () => {
	const roots = [
		desktopRoot({ pid: 1, title: "", subrole: "Shell_TrayWnd", isFocused: true, zOrder: 0 }),
		...Array.from({ length: 10 }, (_, index) => hidden(index + 2, "cloaked", { zOrder: index + 1 })),
		hidden(12, "zero_area", { zOrder: 11, isFocused: true }),
		hidden(13, "zero_area", { zOrder: 12 }),
		...Array.from({ length: 11 }, (_, index) => desktopRoot({ pid: index + 14, isFocused: false, zOrder: index + 13 })),
		desktopRoot({ pid: 25, title: "Program Manager", subrole: "Progman", isFocused: false, zOrder: 24 }),
	];
	const fake = await installFakeDesktop(onTestFinished, { platform: "windows", roots });
	const found = await fake.call(fake.bridge.executeFind, {});

	// 11 ordinary windows, then the two shell surfaces: the focused taskbar no longer leads the page.
	assert.deepEqual(
		found.details.windows.map((window) => window.pid),
		[...Array.from({ length: 11 }, (_, index) => index + 14), 1],
	);
	assert.equal(found.details.totalMatches, 13);
	assert.equal(found.details.returned, 12);
	assert.equal(found.details.hasMore, true);
	assert.deepEqual(found.details.omitted, { cloaked: 10, zeroArea: 2 });
	assert.match(fake.text(found), /Omitted 12 matching windows that draw nothing \(10 cloaked, 2 zero-area\)\./);
});

test("an exact query still reaches a shell surface, and omissions count only matching windows", async () => {
	const roots = [
		desktopRoot({ pid: 1, title: "Program Manager", subrole: "Progman", isFocused: false }),
		desktopRoot({ pid: 2, title: "Program Manager help", isFocused: false }),
		hidden(3, "cloaked", { title: "Windows Input Experience" }),
	];
	const fake = await installFakeDesktop(onTestFinished, { platform: "windows", roots });

	const titled = await fake.call(fake.bridge.executeFind, { text: "Program Manager" });
	assert.deepEqual(
		titled.details.windows.map((window) => window.pid),
		[1, 2],
	);
	assert.equal(titled.details.omitted, undefined);
	assert.doesNotMatch(fake.text(titled), /Omitted/);

	const only = await fake.call(fake.bridge.executeFind, { pid: 3 });
	assert.deepEqual(only.details.windows, []);
	assert.equal(only.details.totalMatches, 0);
	assert.deepEqual(only.details.omitted, { cloaked: 1, zeroArea: 0 });
	assert.match(
		fake.text(only),
		/No roots matched the supplied filters\.[\s\S]*Omitted 1 matching window that draws nothing \(1 cloaked, 0 zero-area\)\./,
	);
});

test("observe_ui without a root never falls back to a window that draws nothing", async () => {
	// The frontmost window closed between the two listings, leaving only its process's other windows.
	const gone = { appName: "App1", appId: "app1.exe", pid: 1, windowId: 10, windowTitle: "Main" };
	const undrawn = hidden(1, "cloaked", {
		appId: "app1.exe",
		windowId: 12,
		title: "Main",
		isModal: true,
		isOnscreen: false,
	});
	const drawn = desktopRoot({ pid: 1, appId: "app1.exe", windowId: 11, title: "Other", isFocused: false });
	const fake = await installFakeDesktop(onTestFinished, { platform: "windows", roots: [undrawn, drawn] });
	fake.frontmost = gone;
	fake.apps = [gone];
	const observed = await fake.observe();
	assert.equal(observed.result.details.target.windowId, 11);

	const empty = await installFakeDesktop(onTestFinished, { platform: "windows", roots: [undrawn] });
	empty.frontmost = gone;
	empty.apps = [gone];
	await assert.rejects(empty.observe(), /No frontmost controllable root was found/);
});
