// Edge cases for the agent-cache outline store: stray files, bad shapes, failed writes (#702).
import assert from "node:assert/strict";
import fs from "node:fs";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, test } from "vitest";

const outlineOf = () => {
	const node = {
		ref: "@e1",
		wireRef: "w1",
		role: "AXGroup",
		subrole: "",
		identifier: "",
		title: "t",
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
	};
	return { lookId: "look", root: node, nodes: [node], refToWireRef: new Map(), wireRefToRef: new Map() };
};

async function modules() {
	const store = await import("../src/outline-store.ts");
	const { revocation } = await import("../src/revocation.ts");
	const { serializeOutline } = await import("../src/outline.ts");
	return { ...store, revocation, serializeOutline };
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

test("a missing store directory, stray files and unreadable states are all tolerated", async () => {
	const { saveStoredOutline, loadStoredOutline, outlineStoreDir, revocation, serializeOutline } = await modules();
	assert.equal(loadStoredOutline("anything"), undefined, "no directory yet");
	const outline = serializeOutline(outlineOf());
	assert.equal(saveStoredOutline("real", outline, revocation.currentDesktopProvenance({ pid: 1 }, "real")), true);
	const dir = outlineStoreDir();
	const [entry] = fs.readdirSync(dir);
	const strays = ["README", "0-1-abc.json", `.tmp-${"0".repeat(32)}.json`, `.${entry}.tmp`];
	for (const stray of strays) fs.writeFileSync(`${dir}/${stray}`, "x");
	assert.equal(
		saveStoredOutline("other", outline, revocation.currentDesktopProvenance({ pid: 1 }, "other"), { limit: 1 }),
		true,
	);
	assert.equal(
		fs.readdirSync(dir).filter((name) => /^\d{16}-/.test(name)).length,
		1,
		"only well-formed entries are counted and evicted",
	);
	for (const stray of strays) assert.ok(fs.existsSync(`${dir}/${stray}`), `${stray} is never deleted`);
	assert.ok(loadStoredOutline("other"));
	assert.equal(loadStoredOutline("real"), undefined);
});

test("shape-invalid entries load as missing", async () => {
	const { saveStoredOutline, loadStoredOutline, outlineStoreDir, revocation, serializeOutline } = await modules();
	const outline = serializeOutline(outlineOf());
	const prov = revocation.currentDesktopProvenance({ pid: 1 }, "x");
	assert.equal(saveStoredOutline("x", outline, prov), true);
	const dir = outlineStoreDir();
	const [file] = fs.readdirSync(dir);
	for (const body of [
		{ version: 1, ledgerId: prov.ledgerId, stateId: "x", provenance: prov },
		{ version: 1, ledgerId: prov.ledgerId, stateId: "x", provenance: prov, outline: { lookId: "l" } },
		{ version: 1, ledgerId: prov.ledgerId, stateId: "x", provenance: prov, outline: { root: outline.root, lookId: 4 } },
	]) {
		fs.writeFileSync(`${dir}/${file}`, JSON.stringify(body));
		assert.equal(loadStoredOutline("x"), undefined, JSON.stringify(Object.keys(body)));
	}
});

test("a save that cannot serialize is swallowed and leaves nothing loadable", async () => {
	const { saveStoredOutline, loadStoredOutline, revocation } = await modules();
	const circular = {};
	circular.self = circular;
	assert.equal(
		saveStoredOutline("bad", { lookId: "l", root: circular }, revocation.currentDesktopProvenance({ pid: 1 }, "bad")),
		false,
	);
	assert.equal(loadStoredOutline("bad"), undefined);
});

test("load returns the newest entry when two copies of a state exist", async () => {
	const { loadStoredOutline, outlineStoreDir, revocation, serializeOutline } = await modules();
	const prov = revocation.currentDesktopProvenance({ pid: 1 }, "dup");
	const dir = outlineStoreDir();
	fs.mkdirSync(dir, { recursive: true });
	const { createHash } = await import("node:crypto");
	const key = createHash("sha256").update("dup").digest("hex").slice(0, 32);
	const outline = serializeOutline(outlineOf());
	for (const [stamp, lookId] of [
		["0000000000000001", "older"],
		["0000000000000002", "newer"],
	]) {
		fs.writeFileSync(
			`${dir}/${stamp}-000000-${key}.json`,
			JSON.stringify({
				version: 1,
				ledgerId: prov.ledgerId,
				stateId: "dup",
				provenance: prov,
				outline: { ...outline, lookId },
			}),
		);
	}
	assert.equal(loadStoredOutline("dup")?.lookId, "newer");
});

test("eviction drops the oldest states and keeps the newest", async () => {
	const { saveStoredOutline, loadStoredOutline, revocation, serializeOutline } = await modules();
	const outline = serializeOutline(outlineOf());
	for (const id of ["a", "b", "c"]) {
		assert.equal(
			saveStoredOutline(id, outline, revocation.currentDesktopProvenance({ pid: 1 }, id), { limit: 2 }),
			true,
		);
	}
	assert.equal(loadStoredOutline("a"), undefined);
	assert.ok(loadStoredOutline("b"));
	assert.ok(loadStoredOutline("c"));
});
