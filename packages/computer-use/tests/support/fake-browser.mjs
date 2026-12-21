// Scripted CDP browser pages for tools that observe or poll `browser:` contexts.
// The importing test file must `vi.mock("../src/cdp.ts", ...)` so `listCdpPageContexts` and
// `cdpSnapshotForContext` are `vi.fn()` mocks.
import { vi } from "vitest";
import { wireNode } from "./fake-desktop.mjs";

/** @typedef {import("./fake-desktop.mjs").FakeDesktop} FakeDesktop */
/** @typedef {import("./fake-desktop.mjs").WireNodeLike} WireNodeLike */
/** @typedef {import("../../src/cdp.ts").CdpPageSnapshot} CdpPageSnapshot */

/**
 * Build a CDP page snapshot whose outline is a web area holding `children`.
 * @param {string} id Snapshot id.
 * @param {WireNodeLike[]} children Wire child nodes.
 * @param {{ contextId?: string; role?: string }} [options] `contextId` and the web area `role` override.
 * @returns {Promise<CdpPageSnapshot>} Snapshot as `cdpSnapshotForContext` returns it.
 * @throws {Error} When the outline module cannot be imported.
 */
export async function browserSnapshot(id, children, options = {}) {
	const { parseLookResponse, serializeOutline } = await import("../../src/outline.ts");
	const outline = parseLookResponse({
		lookId: id,
		capturedAt: 1,
		window: {
			windowId: 0,
			framePoints: { x: 0, y: 0, w: 1, h: 1 },
			scaleFactor: 1,
			isModal: false,
			role: "document",
			subrole: "",
		},
		outline: wireNode("doc", options.role ?? "AXWebArea", "Page", { children }),
		timings: {},
	}).parsedOutline;
	if (!outline) throw new Error("parseLookResponse returned no outline");
	return {
		contextId: options.contextId ?? "browser:page1",
		snapshotId: id,
		targetId: "page1",
		title: "Page",
		url: "https://example.test/",
		capturedAt: 1,
		text: "",
		targets: children.map((child) => ({
			ref: child.ref,
			source: "browser_ax",
			role: child.role,
			name: child.title,
			actions: [],
		})),
		outline: serializeOutline(outline),
		diagnostics: { cdp: "connected", targetCount: children.length },
	};
}

/**
 * @typedef {object} CdpMocks
 * @property {import("vitest").MockedFunction<typeof import("../../src/cdp.ts").listCdpPageContexts>} listCdpPageContexts Page listing mock.
 * @property {import("vitest").MockedFunction<typeof import("../../src/cdp.ts").cdpSnapshotForContext>} cdpSnapshotForContext Snapshot mock.
 */

/**
 * Expose one browser page through `find_roots` and observe it.
 * @param {FakeDesktop} fake Controls from `installFakeDesktop`.
 * @param {WireNodeLike[]} children Wire children of the page's base snapshot.
 * @returns {Promise<{ cdp: CdpMocks; root: string; stateId: string; observed: unknown }>} `cdp` holds the mocks.
 * @throws {Error} When the page is not offered as a root.
 */
export async function observeBrowser(fake, children) {
	const module = await import("../../src/cdp.ts");
	if (!vi.isMockFunction(module.cdpSnapshotForContext) || !vi.isMockFunction(module.listCdpPageContexts))
		throw new Error('observeBrowser needs the caller to vi.mock("../src/cdp.ts") with vi.fn() page functions.');
	const cdp = {
		listCdpPageContexts: vi.mocked(module.listCdpPageContexts),
		cdpSnapshotForContext: vi.mocked(module.cdpSnapshotForContext),
	};
	cdp.listCdpPageContexts.mockResolvedValue([
		{ contextId: "browser:page1", targetId: "page1", title: "Page", url: "https://example.test/" },
	]);
	cdp.cdpSnapshotForContext.mockResolvedValue(await browserSnapshot("base", children));
	const found = await fake.call(fake.bridge.executeFind, { app: "Browser" });
	const foundDetails = /** @type {{ windows: Array<{ kind: string; windowRef: string }> }} */ (
		/** @type {unknown} */ (found.details)
	);
	const page = foundDetails.windows.find((window) => window.kind === "browser_page");
	if (!page) throw new Error("observeBrowser: the browser page was not offered as a root.");
	const root = page.windowRef;
	const observed = await fake.call(fake.bridge.executeObserve, { root });
	const observedDetails = /** @type {{ stateId: string }} */ (/** @type {unknown} */ (observed.details));
	return { cdp, root, stateId: observedDetails.stateId, observed };
}
