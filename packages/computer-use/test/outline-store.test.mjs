// Outlines live in the agent-cache store, not the session file (#648).
import assert from "node:assert/strict";
import fs from "node:fs";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, test, vi } from "vitest";

const uiNode = (ref, title, fields = {}) => ({
	ref,
	wireRef: `w${ref}`,
	role: "AXGroup",
	subrole: "",
	identifier: `id-${ref}`,
	title,
	description: "An element description",
	value: "",
	actions: ["AXPress"],
	canPress: true,
	canFocus: false,
	canSetValue: false,
	canScroll: false,
	canIncrement: false,
	canDecrement: false,
	isTextInput: false,
	rect: { x: 1, y: 2, w: 30, h: 40 },
	focused: false,
	offscreen: false,
	pictureOnly: false,
	truncated: false,
	text: [],
	children: [],
	...fields,
});

/** Deep synthetic tree: `fan ** depth` leaves, like a browser or IDE window. */
function outlineOf(depth, fan, lookId = "look") {
	let count = 0;
	const build = (level) => {
		const node = uiNode(`@e${++count}`, `Node ${count} title text`);
		if (level) node.children = Array.from({ length: fan }, () => build(level - 1));
		return node;
	};
	const root = build(depth);
	const nodes = [];
	const visit = (node, parent) => {
		node.parent = parent;
		nodes.push(node);
		for (const child of node.children) visit(child, node);
	};
	visit(root, undefined);
	return { lookId, root, nodes, refToWireRef: new Map(), wireRefToRef: new Map() };
}

const capture = (outline, stateId) => ({
	target: { appName: "App", pid: 7, windowTitle: "Doc", windowId: 5 },
	capture: { stateId, width: 800, height: 600, scaleFactor: 2, timestamp: 1000 },
	look: {
		lookId: outline.lookId,
		window: {
			windowId: 5,
			framePoints: { x: 0, y: 0, w: 800, h: 600 },
			scaleFactor: 2,
			isModal: false,
			role: "AXWindow",
			subrole: "",
		},
	},
	outline,
	activation: {},
});
const branchOf = (...details) => ({
	sessionManager: {
		getBranch: () =>
			details.map((d) => ({ type: "message", message: { role: "toolResult", toolName: "observe_ui", details: d } })),
	},
});

async function modules() {
	const store = await import("../src/outline-store.ts");
	const bridge = await import("../src/bridge.ts");
	const { revocation } = await import("../src/revocation.ts");
	const { serializeOutline } = await import("../src/outline.ts");
	return { ...store, ...bridge, revocation, serializeOutline };
}

// Vitest overlaps test files, and every file shares the run's HOME. Other suites write outlines through the bridge into the
// default store, which breaks exact-count assertions and races `rmSync` (#930). Give each test its own agent directory.
let savedAgentDir;
let agentDir;

beforeEach(({ onTestFinished }) => {
	savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	agentDir = makeTestTempDir("cu-outline-store-", onTestFinished);
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
	if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
});

test("store round-trips, replaces a state, and evicts past the newest limit", async () => {
	const { saveStoredOutline, loadStoredOutline, outlineStoreDir, revocation, serializeOutline } = await modules();
	const outline = serializeOutline(outlineOf(1, 2));
	const prov = (id) => revocation.currentDesktopProvenance({ pid: 1 }, id);
	for (const id of ["a", "b", "c", "d"]) assert.equal(saveStoredOutline(id, outline, prov(id), { limit: 3 }), true);
	assert.equal(loadStoredOutline("a"), undefined, "oldest entry is evicted past the limit");
	for (const id of ["b", "c", "d"]) assert.deepEqual(loadStoredOutline(id), outline);
	assert.equal(saveStoredOutline("b", { ...outline, lookId: "newer" }, prov("b"), { limit: 3 }), true);
	assert.equal(loadStoredOutline("b")?.lookId, "newer", "re-saving a state replaces it");
	assert.equal(loadStoredOutline("c")?.lookId, "look", "a replacement does not evict a live entry");
	assert.equal(fs.readdirSync(outlineStoreDir()).length, 3, "one file per state, capped");
	assert.equal(loadStoredOutline("never-saved"), undefined);
});

test("default cap keeps the newest 512 states", async () => {
	const { saveStoredOutline, loadStoredOutline, outlineStoreDir, OUTLINE_STORE_LIMIT, revocation, serializeOutline } =
		await modules();
	assert.equal(OUTLINE_STORE_LIMIT, 512);
	const outline = serializeOutline(outlineOf(0, 0));
	const save = (id) =>
		assert.equal(saveStoredOutline(id, outline, revocation.currentDesktopProvenance({ pid: 1 }, id)), true);
	save("s0");
	save("s1");
	// Each save fsyncs, so filling the store through saves costs tens of seconds on disk. Eviction reads only
	// entry names, so plain files stand in for the 510 states between these two and the next.
	const stamp = String(Date.now()).padStart(16, "0");
	for (let i = 0; i < OUTLINE_STORE_LIMIT - 2; i++) {
		const name = `${stamp}-${String(100 + i).padStart(6, "0")}-${i.toString(16).padStart(32, "0")}.json`;
		fs.writeFileSync(`${outlineStoreDir()}/${name}`, "{}");
	}
	assert.ok(loadStoredOutline("s0"), "a full store has evicted nothing");
	save("s2");
	assert.equal(loadStoredOutline("s0"), undefined);
	assert.ok(loadStoredOutline("s1"));
	assert.ok(loadStoredOutline("s2"));
	assert.equal(fs.readdirSync(outlineStoreDir()).length, OUTLINE_STORE_LIMIT);
});

test("unreadable or mismatched entries load as missing", async () => {
	const { saveStoredOutline, loadStoredOutline, outlineStoreDir, revocation, serializeOutline } = await modules();
	assert.equal(
		saveStoredOutline("x", serializeOutline(outlineOf(0, 0)), revocation.currentDesktopProvenance({ pid: 1 }, "x")),
		true,
	);
	const dir = outlineStoreDir();
	const [file] = fs.readdirSync(dir);
	fs.writeFileSync(`${dir}/${file}`, "{not json");
	assert.equal(loadStoredOutline("x"), undefined);
	fs.writeFileSync(`${dir}/${file}`, JSON.stringify({ stateId: "other", outline: serializeOutline(outlineOf(0, 0)) }));
	assert.equal(loadStoredOutline("x"), undefined);
});

test("a look without a native window is normalized before building a tool result", async () => {
	const { testing } = await modules();
	const { parseLookResponse } = await import("../src/outline.ts");
	const outline = outlineOf(1, 2);
	const result = capture(outline, "S-missing-window");
	result.look = parseLookResponse({ lookId: outline.lookId, outline: outline.root });
	assert.equal(result.look.window.windowId, 0);
	const output = await testing.runInOperation(() =>
		testing.buildToolResult("observe_ui", "Observed.", result, {}, undefined, "never"),
	);
	assert.equal(output.details.capture.stateId, "S-missing-window");
});

function createDesktopDelivery(outline, stateId, revocation) {
	const cap = capture(outline, stateId);
	const provenance = revocation.currentDesktopProvenance({ pid: cap.target.pid }, stateId);
	const op = {
		currentTarget: cap.target,
		currentCapture: cap.capture,
		currentLook: cap.look,
		currentOutline: outline,
		delivery: { provenances: [provenance] },
	};
	op.delivery.desktopCommit = {
		state: op,
		stateId,
		resourceKey: `desktop-pid:${cap.target.pid}`,
		epoch: 0,
		provenance,
		previousProvenances: [provenance],
		saveOutline: false,
	};
	return { cap, op };
}

test("tool results keep only stateId and lookId; the outline goes to the store at final delivery", async () => {
	const { testing, loadStoredOutline, revocation } = await modules();
	const outline = outlineOf(4, 7);
	const { cap, op } = createDesktopDelivery(outline, "S-big", revocation);
	const result = await testing.runInOperation(
		() => testing.buildToolResult("observe_ui", "Observed.", cap, {}, undefined, "never"),
		op,
	);
	assert.equal(loadStoredOutline("S-big"), undefined, "outline-store write must wait until final delivery");
	testing.finalizeDelivery("observe_ui", result, op.delivery);
	const bytes = JSON.stringify(result.details).length;
	assert.equal(result.details.outline, undefined);
	assert.equal(result.details.capture.stateId, "S-big");
	assert.equal(result.details.lookId, "look");
	assert.ok(outline.nodes.length > 2000);
	assert.ok(bytes < 20_000, `details stay bounded: ${bytes} bytes for ${outline.nodes.length} nodes`);
	assert.equal(loadStoredOutline("S-big")?.root.children.length, 7);
});

async function buildAndFinalize(testing, outline, stateId, revocation) {
	const { cap, op } = createDesktopDelivery(outline, stateId, revocation);
	const result = await testing.runInOperation(
		() => testing.buildToolResult("observe_ui", "Observed.", cap, {}, undefined, "never"),
		op,
	);
	return testing.finalizeDelivery("observe_ui", result, op.delivery);
}

test("restore reads a new-format session from the store", async () => {
	const { testing, reconstructStateFromBranch, revocation } = await modules();
	const outline = outlineOf(2, 3, "look-new");
	const result = await buildAndFinalize(testing, outline, "S-new", revocation);
	reconstructStateFromBranch(branchOf(JSON.parse(JSON.stringify(result.details))));
	const restored = testing.savedState("S-new");
	assert.equal(restored?.value.kind, "desktop");
	assert.equal(restored?.value.outline.lookId, "look-new");
	assert.equal(restored?.value.outline.root.children.length, 3);
	assert.equal(restored?.value.look.lookId, "look-new");
});

test("restore refuses legacy sessions that embed the full outline without ledger provenance", async () => {
	const { testing, reconstructStateFromBranch, outlineStoreDir, revocation, serializeOutline } = await modules();
	const outline = outlineOf(2, 3, "look-old");
	const result = await buildAndFinalize(testing, outline, "S-old", revocation);
	fs.rmSync(outlineStoreDir(), { recursive: true, force: true });
	const legacy = {
		...JSON.parse(JSON.stringify(result.details)),
		outline: JSON.parse(JSON.stringify(serializeOutline(outline))),
	};
	reconstructStateFromBranch(branchOf(legacy));
	assert.equal(testing.savedState("S-old"), undefined);
});

test("restore with an evicted store entry skips the state instead of throwing", async () => {
	const { testing, reconstructStateFromBranch, outlineStoreDir, revocation } = await modules();
	const result = await buildAndFinalize(testing, outlineOf(1, 2), "S-gone", revocation);
	fs.rmSync(outlineStoreDir(), { recursive: true, force: true });
	assert.doesNotThrow(() => reconstructStateFromBranch(branchOf(JSON.parse(JSON.stringify(result.details)))));
	assert.equal(
		testing.savedState("S-gone"),
		undefined,
		"the state is unavailable, so tools report the stale-state error",
	);
	const { executeSearchUi } = await import("../src/bridge.ts");
	await assert.rejects(
		() => executeSearchUi("call", { stateId: "S-gone", text: "x" }, undefined, undefined, {}),
		/State 'S-gone' is unavailable or was evicted/,
	);
});

test("an evicted newest state does not fall back to an older inline one", async () => {
	const { testing, reconstructStateFromBranch, outlineStoreDir, revocation, serializeOutline } = await modules();
	const older = outlineOf(1, 2, "look-older");
	const legacy = {
		...JSON.parse(JSON.stringify((await buildAndFinalize(testing, older, "S-older", revocation)).details)),
		outline: JSON.parse(JSON.stringify(serializeOutline(older))),
	};
	const newer = (await buildAndFinalize(testing, outlineOf(1, 3, "look-newer"), "S-newer", revocation)).details;
	fs.rmSync(outlineStoreDir(), { recursive: true, force: true });
	reconstructStateFromBranch(branchOf(legacy, JSON.parse(JSON.stringify(newer))));
	assert.equal(testing.savedState("S-newer"), undefined);
	assert.equal(
		testing.savedState("S-older"),
		undefined,
		"the older legacy state must not be restored in place of the evicted newest one",
	);
});

test("a failed write removes its temporary file", async () => {
	const { saveStoredOutline, loadStoredOutline, outlineStoreDir, revocation, serializeOutline } = await modules();
	const outline = serializeOutline(outlineOf(0, 0));
	const prov = revocation.currentDesktopProvenance({ pid: 1 }, "w");
	const now = vi.spyOn(Date, "now").mockReturnValue(1);
	try {
		assert.equal(saveStoredOutline("w", outline, prov), true);
		const dir = outlineStoreDir();
		const [first] = fs.readdirSync(dir);
		// The next save reuses the timestamp with the next sequence number; block its final name with a non-empty directory so the rename fails.
		const blocked = first.replace(/-(\d{6})-/, (_, seq) => `-${String(Number(seq) + 1).padStart(6, "0")}-`);
		fs.mkdirSync(`${dir}/${blocked}`);
		fs.writeFileSync(`${dir}/${blocked}/keep`, "x");
		assert.equal(saveStoredOutline("w", outline, prov), false);
		assert.deepEqual(
			fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")),
			[],
		);
		fs.rmSync(`${dir}/${blocked}`, { recursive: true });
		assert.ok(loadStoredOutline("w"), "the earlier entry survives the failed write");
	} finally {
		now.mockRestore();
	}
});
