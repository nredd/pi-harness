/** Root changes of the Windows helper, which names roots by `@wN` refs, as `act_ui` reports them. */
import { expect, test, vi } from "vitest";
import { executeAct, executeFind, executeObserve } from "../src/bridge.ts";
import { windowsHelper } from "../src/platform/windows/helper.ts";
import { desktopDetails, terminalDetails } from "./support/tool-details.ts";
import { setupWindowsTestContext } from "./support/windows-context.ts";

// `listRoots` and `rootDelta` name a root by one ref, numbered from the helper's per-lifetime nonce.
const source = {
	kind: "window",
	rootRef: "@w7337260247150493697",
	windowId: 232,
	pid: 101,
	title: "Notes",
	processName: "notes.exe",
	isFocused: true,
};
const next = { ...source, rootRef: "@w7337260247150493698", windowId: 233, title: "Save", isModal: true };
const metadata = { browserFamily: null, className: "#32770", exStyle: 393, isBrowser: false };

/** A `rootDelta` item of a root a snapshot listed, as the Windows helper replies. */
function delta(change: "appeared" | "closed", root: typeof source & { isModal?: boolean }) {
	const { kind, rootRef: ref, title, pid, isModal = false } = root;
	return { change, kind, ref, title, pid, isModal, metadata };
}

// Items with no `ref`: a window only its window event saw, and another process taking the foreground.
const eventOnly = { change: "appeared", kind: "dialog", title: "Flash", pid: source.pid, isModal: true, metadata };
const foreground = { change: "focused", kind: "app", title: "Foreground app", pid: 303 };

/**
 * Act once on the observed `source` root against a scripted Windows helper.
 * @param onTestFinished Test cleanup hook.
 * @param appeared The root the action brought up.
 * @param closes Whether the action also closed `source`, so no successor look of it succeeds.
 * @returns The act result, its text, and an `observe_ui` of a ref it reported.
 */
async function actOnce(onTestFinished: (fn: () => void) => void, appeared: typeof next, closes: boolean) {
	const ctx = setupWindowsTestContext(onTestFinished, "cu-windows-replaced-");
	let listed = [source];
	vi.spyOn(windowsHelper, "command").mockImplementation(async (name, args) => {
		switch (name) {
			case "listRoots":
				return { roots: listed.filter((root) => !args?.pid || root.pid === args.pid), complete: true };
			case "look": {
				const root = listed.find((candidate) => candidate.rootRef === args?.rootRef);
				if (!root) throw Object.assign(new Error("Window closed"), { code: "root_stale" });
				return {
					lookId: `look-${root.windowId}`,
					window: { rootRef: root.rootRef, framePoints: { x: 0, y: 0, w: 100, h: 100 }, scaleFactor: 1 },
					outline: {
						ref: "native-window",
						role: "window",
						title: root.title,
						children: [{ ref: "native-save", role: "button", title: "Save", actions: ["press"] }],
					},
					readText: { requested: false, executed: false },
				};
			}
			case "act":
				listed = closes ? [appeared] : [source, appeared];
				return {
					outcome: "worked",
					rootDelta: [delta("appeared", appeared), ...(closes ? [delta("closed", source)] : []), eventOnly, foreground],
				};
			default:
				throw new Error(`Unexpected helper command ${name}`);
		}
	});
	const observe = async (root: string) =>
		await executeObserve("t", { root, mode: "semantic" }, undefined, undefined, ctx);
	const found = await executeFind("t", {}, undefined, undefined, ctx);
	const rootRef = found.details.windows[0].windowRef;
	const stateId = desktopDetails(await observe(rootRef)).capture.stateId;
	const result = await executeAct(
		"t",
		{ stateId, actions: [{ action: "press", ref: "@e2" }] },
		undefined,
		undefined,
		ctx,
	);
	const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
	return { result, text, rootRef, observe };
}

for (const kind of ["dialog", "window"]) {
	test(`A Windows ${kind} that replaces the closed root is named, by a ref observe_ui accepts`, async ({
		onTestFinished,
	}) => {
		const { result, text, rootRef, observe } = await actOnce(onTestFinished, { ...next, kind }, true);
		const details = terminalDetails(result);
		expect(details.cause).toBe("replaced");
		expect(details.successors).toEqual([{ ref: expect.stringMatching(/^@r\d+$/), kind, title: "Save", isModal: true }]);
		const ref = details.successors?.[0]?.ref ?? "";
		expect(text).toBe(
			`The action was delivered, and its source root notes.exe \u2014 Notes closed before a successor observation could be captured. It was replaced by ${kind} "Save" (modal) (${ref}).\nNo successor state was created. Call observe_ui on ${ref} to continue.`,
		);
		// Both root changes name extension refs, so the identity probe adds no second `closed` one.
		expect(details.execution.rootDelta?.map((item) => [item.change, item.ref])).toEqual([
			["appeared", ref],
			["closed", rootRef],
			["appeared", undefined],
			["focused", undefined],
		]);
		const observed = desktopDetails(await observe(ref));
		expect(observed.target).toMatchObject({ windowRef: ref, nativeWindowRef: next.rootRef });
	});
}

test("A Windows replacement that reuses the closed root's HWND is named too", async ({ onTestFinished }) => {
	// Its own native ref, as the helper numbers each window instance; `next` names another HWND above.
	const reused = { ...next, windowId: source.windowId, rootRef: "@w7337260247150493699" };
	const { result, observe } = await actOnce(onTestFinished, reused, true);
	const details = terminalDetails(result);
	expect(details.cause).toBe("replaced");
	const ref = details.successors?.[0]?.ref ?? "";
	expect(ref).not.toBe(details.target.windowRef);
	const observed = desktopDetails(await observe(ref));
	expect(observed.target).toMatchObject({ windowRef: ref, nativeWindowRef: reused.rootRef });
});

for (const [name, appeared] of [
	["a popover", { ...next, kind: "popover" }],
	["a menu", { ...next, kind: "menu" }],
	["a dialog of another process", { ...next, kind: "dialog", pid: 202 }],
] as const) {
	test(`${name} does not replace a closed Windows root`, async ({ onTestFinished }) => {
		const { result, text } = await actOnce(onTestFinished, appeared, true);
		const details = terminalDetails(result);
		expect(details.cause).toBe("closed");
		expect(details.successors).toEqual([]);
		expect(text).toMatch(
			/captured\.\nNo successor state was created\. Call find_roots, then observe_ui to continue\.$/,
		);
	});
}

test("A Windows New root line names a ref observe_ui accepts, and a root no listing names has none", async ({
	onTestFinished,
}) => {
	const { text, observe } = await actOnce(onTestFinished, { ...next, kind: "dialog" }, false);
	const ref = /^New root: dialog "Save" \(modal\) \((@r\d+)\)$/m.exec(text)?.[1];
	expect(ref, text).toBeDefined();
	expect(text).toMatch(/^New root: dialog "Flash" \(modal\)$/m);
	expect(text).toMatch(/^Root focused: app "Foreground app"$/m);
	const observed = desktopDetails(await observe(ref ?? ""));
	expect(observed.target).toMatchObject({ nativeWindowRef: next.rootRef });
});
