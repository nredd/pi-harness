// Fake desktop backend for driving the public observe/query tools without a native helper.
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";

/**
 * @typedef {object} WireNode One outline node as the native helper sends it: a loose record, since tests
 * override arbitrary wire fields.
 * @property {string} ref Wire ref.
 * @property {string} [wireRef] Native ref.
 * @property {string} role Accessibility role.
 * @property {string} title Node title.
 * @property {WireNode[]} children Child nodes.
 */
/** @typedef {WireNode & Record<string, unknown>} WireNodeLike */
/** @typedef {import("../../src/platform/types.ts").PlatformRoot} PlatformRoot */
/** @typedef {import("../../src/platform/types.ts").ComputerUsePlatformBackend} Backend */
/** @typedef {import("../../src/platform/types.ts").PlatformObserveRequest} ObserveRequest */
/** @typedef {import("../../src/platform/types.ts").PlatformActRequest} ActRequest */
/** @typedef {import("../../src/platform/types.ts").HelperActResult} ActResult */
/** @typedef {import("../../src/platform/types.ts").PlatformReadTextRequest} ReadTextRequest */
/** @typedef {import("../../src/platform/types.ts").PlatformReadTextResponse} ReadTextResponse */
/** @typedef {import("../../src/platform/types.ts").PlatformWaitForRequest} WaitForRequest */
/** @typedef {import("../../src/platform/types.ts").PlatformWaitForResponse} WaitForResponse */
/** @typedef {import("../../src/platform/types.ts").PlatformRootQuery} RootQuery */
/** @typedef {import("../../src/platform/types.ts").PlatformApp} PlatformApp */
/** @typedef {import("../../src/platform/types.ts").PlatformFrontmostResult} Frontmost */
/** @typedef {import("../../src/outline.ts").ParseLookOptions} ParseLookOptions */
/** @typedef {{ cwd: string; hasUI: false; ui: { notify(): void }; sessionManager: { getBranch(): never[] } }} FakeContext */

/**
 * @typedef {object} LookPayloadOptions
 * @property {string} [lookId] Look id.
 * @property {WireNodeLike[]} [children] Window children.
 * @property {boolean} [image] False for an outline-only root.
 * @property {Record<string, unknown>} [window] Window field overrides.
 */

/**
 * @typedef {object} FakeDesktop
 * @property {PlatformRoot[]} roots Live root listing.
 * @property {number} frontmostPid Frontmost root pid.
 * @property {WireNodeLike[]} tree Children of the next look's window node.
 * @property {string} windowTitle Window node title.
 * @property {unknown} readText Wire `readText` block of the next look.
 * @property {unknown} image Wire image of the next look.
 * @property {PlatformApp[] | undefined} apps Listing override.
 * @property {Frontmost | undefined} frontmost Frontmost override.
 * @property {Set<string>} browserApps Browser-family app names.
 * @property {Set<string>} chromeApps Chrome-family app names.
 * @property {import("../../src/platform/types.ts").PlatformDiagnostics | undefined} diagnostics Helper diagnostics reported by `ensureReady`.
 * @property {number} readyCalls `ensureReady` call count.
 * @property {boolean[]} activity `setActivity` calls.
 * @property {ObserveRequest[]} looks Recorded look requests.
 * @property {{ request: WaitForRequest; options: unknown }[]} waits Recorded waits.
 * @property {ActRequest[]} actCalls Recorded act requests.
 * @property {ActResult} actResult Default act result.
 * @property {((request: ActRequest, options: unknown) => ActResult | undefined | Promise<ActResult | undefined>) | undefined} actHook Replaceable act backend.
 * @property {ReadTextRequest[]} readTexts Recorded `readText` requests.
 * @property {(request: ReadTextRequest) => Promise<ReadTextResponse>} readTextResult Replaceable `readText` backend.
 * @property {ActRequest[][]} actBatchCalls Recorded batches.
 * @property {ActResult} actBatchResult Batch result.
 * @property {number} lookSeq Look counter.
 * @property {((query: RootQuery) => PlatformRoot[] | undefined | Promise<PlatformRoot[] | undefined>) | undefined} listRootsHook Replaceable listing.
 * @property {((request: ObserveRequest) => unknown) | undefined} lookPayload Replaceable look builder.
 * @property {(request: WaitForRequest, options: unknown) => Promise<WaitForResponse>} waitFor Replaceable wait backend.
 * @property {ParseLookOptions | undefined} parseOptions `parseLookResponse` options.
 * @property {FakeContext} ctx Extension context handed to executors.
 * @property {<P, D>(
 *   executor: (id: string, params: P, signal: AbortSignal | undefined, onUpdate: undefined, ctx: import("@earendil-works/pi-coding-agent").ExtensionContext) => Promise<import("@earendil-works/pi-coding-agent").AgentToolResult<D>>,
 *   params: P,
 *   signal?: AbortSignal,
 * ) => Promise<import("@earendil-works/pi-coding-agent").AgentToolResult<D>>} call Run a tool executor.
 * @property {(result: { content: { type: string; text?: string }[] }) => string} text Join the text content.
 * @property {(params?: Record<string, unknown>) => Promise<{ result: import("@earendil-works/pi-coding-agent").AgentToolResult<import("./tool-details.ts").DesktopDetails>; stateId: string; text: string }>} observe Observe the frontmost root.
 * @property {typeof import("../../src/bridge.ts")} bridge The bridge module.
 */

/**
 * Build one wire outline node.
 * @param {string} ref Wire ref.
 * @param {string} role Accessibility role.
 * @param {string} title Node title.
 * @param {Record<string, unknown>} [extra] Wire field overrides, including `children`.
 * @returns {WireNodeLike} Wire node.
 * @throws {never} Fixed construction cannot fail.
 */
export const wireNode = (ref, role, title, extra = {}) => ({
	ref,
	wireRef: ref,
	role,
	subrole: "",
	title,
	label: title,
	value: "",
	actions: [],
	rect: { x: 10, y: 10, w: 50, h: 20 },
	children: [],
	...extra,
});

/**
 * Build a pressable wire button.
 * @param {string} ref Wire ref.
 * @param {string} title Button title.
 * @param {Record<string, unknown>} [extra] Wire field overrides.
 * @returns {WireNodeLike} Wire node.
 * @throws {never} Fixed construction cannot fail.
 */
export const wireButton = (ref, title, extra = {}) =>
	wireNode(ref, "AXButton", title, { actions: ["AXPress"], ...extra });

/**
 * Build a desktop root listing entry.
 * @param {Partial<PlatformRoot>} [fields] Overrides; `pid` defaults to 1.
 * @returns {PlatformRoot} Platform root.
 * @throws {never} Fixed construction cannot fail.
 */
export const desktopRoot = (fields = {}) => {
	const pid = fields.pid ?? 1;
	return {
		kind: "window",
		rootRef: `ax:w${pid}`,
		windowRef: `ax:w${pid}`,
		windowId: pid * 100,
		pid,
		appName: `App${pid}`,
		bundleId: `com.example.app${pid}`,
		title: "Main",
		zOrder: pid,
		framePoints: { x: 0, y: 0, w: 300, h: 200 },
		scaleFactor: 1,
		isOnscreen: true,
		isFocused: pid === 1,
		isMinimized: false,
		isMain: true,
		isModal: false,
		...fields,
	};
};

const BACKEND_KEYS = [
	"name",
	"ensureReady",
	"listApps",
	"listRoots",
	"listRootsOfPids",
	"getFrontmost",
	"observe",
	"act",
	"actBatch",
	"readText",
	"waitFor",
	"isBrowserApp",
	"isChromeFamilyApp",
	"setActivity",
	"shutdown",
	"emptyRootsHint",
];

/**
 * Build a complete wire look, independent of the fake's own tree.
 * @param {LookPayloadOptions} [opts] `lookId`, `children`, `image` (false for an outline-only root) and `window` overrides.
 * @returns {{ lookId: string; capturedAt: number; window: Record<string, unknown>; image?: { jpegBase64: string; mimeType: string; width: number; height: number }; outline: WireNodeLike; timings: Record<string, unknown> }} Wire look.
 * @throws {never} Fixed construction cannot fail.
 */
export const lookPayload = ({ lookId = "look1", children, image = true, window = {} } = {}) => ({
	lookId,
	capturedAt: 1,
	window: {
		windowId: 11,
		rootRef: "ax:w11",
		kind: "window",
		framePoints: { x: 0, y: 0, w: 300, h: 200 },
		scaleFactor: 1,
		isModal: false,
		role: "AXWindow",
		subrole: "",
		...window,
	},
	...(image ? { image: { jpegBase64: "AAAA", mimeType: "image/jpeg", width: 300, height: 200 } } : {}),
	outline: wireNode("w", "AXWindow", "Main", {
		label: "",
		rect: { x: 0, y: 0, w: 300, h: 200 },
		children: children ?? ["a", "b", "c"].map((ref) => wireButton(ref, ref)),
	}),
	timings: { captureMs: 0 },
});

/**
 * Install a scripted platform backend and return its controls.
 * `roots` is the live root listing, `tree` the children of the next look's window node, `frontmostPid`
 * picks the frontmost root, and `listRootsHook`, `lookPayload` and `waitFor` may be replaced to script
 * the backend. Every look, wait and act request is recorded. `apps` and `frontmost` override the listing
 * derived from `roots` and `frontmostPid`; `browserApps`/`chromeApps` name the browser-family apps.
 * @param {(fn: () => void | Promise<void>) => void} onTestFinished Vitest cleanup registrar.
 * @param {{ platform?: Backend["name"]; roots?: PlatformRoot[] }} [options] `platform` pins the host policy; `roots` seeds the listing without selecting the frontmost pid.
 * @returns {Promise<FakeDesktop>} Fake controls: `roots`, `tree`, `looks`, `waits`, `call`, `text`, `observe`, `bridge` and the hooks above.
 * @throws {Error} When the backend module cannot be imported.
 */
export async function installFakeDesktop(onTestFinished, options = {}) {
	const { currentPlatformBackend } = await import("../../src/platform/index.ts");
	const bridge = await import("../../src/bridge.ts");
	const { parseLookResponse } = await import("../../src/outline.ts");
	const cwd = makeTestTempDir("cu-fake-", onTestFinished);
	/** @type {Record<string, unknown>} */
	const backend = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (currentPlatformBackend));
	const saved = new Map(BACKEND_KEYS.map((key) => [key, Object.getOwnPropertyDescriptor(backend, key)]));
	onTestFinished(async () => {
		await bridge.shutdownComputerUseSession();
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(backend, key, descriptor);
			else delete backend[key];
		}
	});
	/** @type {Omit<FakeDesktop, "ctx" | "call" | "text" | "observe" | "bridge">} */
	const state = {
		roots: options.roots ?? [desktopRoot()],
		frontmostPid: 1,
		tree: [wireButton("b1", "Go")],
		windowTitle: "Main",
		readText: undefined,
		image: undefined,
		apps: undefined,
		frontmost: undefined,
		browserApps: new Set(),
		chromeApps: new Set(),
		diagnostics: undefined,
		readyCalls: 0,
		activity: [],
		looks: [],
		waits: [],
		actCalls: [],
		actResult: { outcome: "worked", performed: { delivery: "pid" } },
		/** Replaceable act backend: receives the request and the call options, returns a result, or undefined for `actResult`. */
		actHook: undefined,
		readTexts: [],
		/** Replaceable `readText` backend: receives the request and returns a native text page. */
		readTextResult: async () => ({ text: "", offset: 0, limit: 0, totalChars: 0, hasMore: false }),
		actBatchCalls: [],
		actBatchResult: {
			outcome: "worked",
			performed: { delivery: "pid", transaction: true, actionCount: 1 },
			steps: [{ outcome: "worked" }],
		},
		lookSeq: 0,
		/** Replaceable listing: receives the query, returns roots, or undefined for the default. */
		listRootsHook: undefined,
		/** Replaceable look builder: receives the request, returns a wire look. */
		lookPayload: undefined,
		/** Replaceable `waitFor` backend result: receives the request. */
		waitFor: async () => ({ found: true, nodeCount: 2 }),
		/** `parseLookResponse` options, e.g. the Linux backend's `{ unmarkedNodesUnread: true }`. */
		parseOptions: undefined,
	};
	/** @type {FakeDesktop} */
	const fake = /** @type {FakeDesktop} */ (state);
	/**
	 * @param {WireNodeLike[]} nodes Wire nodes.
	 * @param {string} ref Wire ref.
	 * @returns {WireNodeLike | undefined} The node.
	 */
	const findWire = (nodes, ref) => {
		for (const node of nodes) {
			/** @type {WireNodeLike | undefined} */
			const hit = node.wireRef === ref ? node : findWire(node.children, ref);
			if (hit) return hit;
		}
		return undefined;
	};
	/**
	 * @param {ObserveRequest} request Look request.
	 * @returns {Record<string, unknown>} Wire look.
	 */
	const defaultLook = (request) => {
		const root = fake.roots.find((candidate) => candidate.pid === fake.frontmostPid) ?? fake.roots[0];
		return {
			lookId: `look${++fake.lookSeq}`,
			capturedAt: 1,
			window: {
				windowId: root?.windowId ?? 0,
				rootRef: root?.rootRef,
				kind: "window",
				framePoints: root?.framePoints,
				scaleFactor: 1,
				isModal: false,
				role: "AXWindow",
				subrole: "AXStandardWindow",
				metadata: {},
			},
			// A scoped look returns the requested subtree as its root, like the native helper.
			outline:
				(request?.scopeRef && findWire(fake.tree, request.scopeRef)) ||
				wireNode("w", "AXWindow", fake.windowTitle, {
					subrole: "AXStandardWindow",
					truncated: false,
					rect: { x: 0, y: 0, w: 300, h: 200 },
					children: fake.tree,
				}),
			readText: fake.readText,
			image: fake.image,
			timings: { captureMs: 0, describeMs: 0, readTextMs: 0 },
		};
	};
	/** @type {Partial<Backend>} */
	const scripted = {
		// Pin a host-neutral fake to macOS policy so it behaves alike on every CI host; Linux and Windows
		// admit roots only by an executable identity the default roots do not carry.
		name: options.platform ?? "macos",
		ensureReady: async () => {
			fake.readyCalls++;
			return {
				permissionStatus: { accessibility: true, screenRecording: true },
				lastPermissionCheckAt: Date.now(),
				helperDiagnostics: fake.diagnostics,
			};
		},
		listApps: async () =>
			fake.apps ?? [
				...new Map(
					fake.roots.map((r) => [
						r.pid,
						{
							appName: r.appName ?? "",
							bundleId: r.bundleId,
							pid: r.pid ?? 0,
							isFrontmost: r.pid === fake.frontmostPid,
						},
					]),
				).values(),
			],
		listRoots: async (query) =>
			(await fake.listRootsHook?.(query)) ?? (query?.pid ? fake.roots.filter((r) => r.pid === query.pid) : fake.roots),
		getFrontmost: async () => {
			if (fake.frontmost) return fake.frontmost;
			const root = fake.roots.find((candidate) => candidate.pid === fake.frontmostPid) ?? fake.roots[0];
			return {
				appName: root?.appName ?? "",
				bundleId: root?.bundleId,
				pid: root?.pid ?? 0,
				windowId: root?.windowId,
			};
		},
		observe: async (request) => {
			fake.looks.push(request);
			return parseLookResponse((fake.lookPayload ?? defaultLook)(request), fake.parseOptions);
		},
		act: async (request, options) => {
			fake.actCalls.push(request);
			return (await fake.actHook?.(request, options)) ?? fake.actResult;
		},
		readText: async (request) => {
			fake.readTexts.push(request);
			return await fake.readTextResult(request);
		},
		actBatch: async (requests) => {
			fake.actBatchCalls.push(requests);
			return fake.actBatchResult;
		},
		isBrowserApp: ({ appName }) => fake.browserApps.has(appName),
		isChromeFamilyApp: ({ appName }) => fake.chromeApps.has(appName),
		setActivity: async (active) => {
			fake.activity.push(active);
		},
		shutdown: async () => {},
		emptyRootsHint: undefined,
		waitFor: async (request, options) => {
			fake.waits.push({ request, options });
			return await fake.waitFor(request, options);
		},
	};
	Object.assign(backend, scripted);
	// The fake answers per-PID `listRoots`; a Linux host's batched listing would bypass it and start the real helper.
	delete backend.listRootsOfPids;

	/** @type {FakeContext} */
	const ctx = { cwd, hasUI: false, ui: { notify() {} }, sessionManager: { getBranch: () => [] } };
	fake.ctx = ctx;
	const extensionContext = /** @type {import("@earendil-works/pi-coding-agent").ExtensionContext} */ (
		/** @type {unknown} */ (ctx)
	);
	fake.call = (executor, params, signal) => executor("t", params, signal, undefined, extensionContext);
	fake.text = (result) => result.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
	/** Observe the frontmost root and return `{ result, stateId, text }`. */
	fake.observe = async (params = {}) => {
		const raw = await fake.call(bridge.executeObserve, { mode: "semantic", ...params });
		const result =
			/** @type {import("@earendil-works/pi-coding-agent").AgentToolResult<import("./tool-details.ts").DesktopDetails>} */ (
				/** @type {unknown} */ (raw)
			);
		const details = /** @type {{ capture?: { stateId?: string }; stateId?: string } | undefined} */ (
			/** @type {unknown} */ (raw.details)
		);
		return { result, stateId: details?.capture?.stateId ?? details?.stateId ?? "", text: fake.text(raw) };
	};
	fake.bridge = bridge;
	return fake;
}
