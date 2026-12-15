import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { onTestFinished, test } from "vitest";
import { CLEANUP_SCOPE, diagnosticDump, reapOwned } from "./fixtures/stock-pi-smoke-cleanup.mjs";
import { createSmokeHooks } from "./fixtures/stock-pi-smoke-hooks.mjs";

const textOf = (event: { content?: { text?: string }[] }) => (event.content ?? []).map((part) => part.text).join("");
const result = (toolName: string) => ({ toolName, isError: false, content: [{ type: "text", text: "ok" }] });

test("hooks allow input while ownership holds and record both checks", async () => {
	const logs: object[] = [];
	const hooks = createSmokeHooks(
		async () => {},
		(record) => logs.push(record),
		textOf,
	);
	assert.equal(await hooks.onToolCall({ toolName: "observe_ui" }), undefined);
	assert.equal(await hooks.onToolCall({ toolName: "act_ui" }), undefined);
	await hooks.onToolResult({ ...result("act_ui"), content: [{ type: "image" }, { type: "text", text: "ok" }] });
	assert.deepEqual(logs[0], { guard: "before", tool: "act_ui" });
	assert.equal((logs[1] as { guardAfter: boolean }).guardAfter, true);
	assert.equal((logs[1] as { images: number }).images, 1);
});

test("a failed after-batch check latches: no later act_ui call is allowed", async () => {
	let healthy = true;
	const logs: object[] = [];
	const hooks = createSmokeHooks(
		async () => {
			if (!healthy) throw new Error("listener lost");
		},
		(record) => logs.push(record),
		textOf,
	);
	assert.equal(await hooks.onToolCall({ toolName: "act_ui" }), undefined);
	healthy = false;
	await hooks.onToolResult(result("act_ui"));
	assert.equal((logs.at(-1) as { guardAfter: string }).guardAfter, "listener lost");
	// Even a probe that recovers must not re-enable input.
	healthy = true;
	const verdict = await hooks.onToolCall({ toolName: "act_ui" });
	assert.equal(verdict?.block, true);
	assert.match(verdict?.reason ?? "", /disabled after an earlier failed check/);
	assert.equal(await hooks.onToolCall({ toolName: "observe_ui" }), undefined);
});

test("a failed before-batch check blocks and latches", async () => {
	let healthy = false;
	const hooks = createSmokeHooks(
		async () => {
			if (!healthy) throw new Error("foreign");
		},
		() => {},
		textOf,
	);
	assert.deepEqual(await hooks.onToolCall({ toolName: "act_ui" }), { block: true, reason: "foreign" });
	healthy = true;
	assert.equal((await hooks.onToolCall({ toolName: "act_ui" }))?.block, true);
	await hooks.onToolResult(result("read_text"));
});

/** Spawn a node child with the given body, resolving once it reports readiness on stdout. */
async function spawnNode(body: string, ...args: string[]): Promise<ChildProcess> {
	return await spawnWith(process.execPath, body, args);
}

/** Spawn `command` (as `argv[0]`) running the given node body. */
async function spawnWith(command: string, body: string, args: string[]): Promise<ChildProcess> {
	const child = spawn(command, ["-e", `console.log("ready"); ${body}`, ...args], {
		stdio: ["ignore", "pipe", "ignore"],
	});
	await new Promise((resolve) => child.stdout?.once("data", resolve));
	return child;
}

const linux = test.skipIf(process.platform !== "linux");

linux("cleanup terminates cooperative children without SIGKILL and verifies", async () => {
	const child = await spawnNode("setInterval(() => {}, 1000)");
	const outcome = await reapOwned([child], undefined, 2000);
	assert.deepEqual(outcome, { survivors: [], killed: [] });
	assert.equal(child.signalCode, "SIGTERM");
	assert.deepEqual(await reapOwned([child], undefined, 100), { survivors: [], killed: [] });
});

linux("cleanup SIGKILLs a child that ignores SIGTERM after the grace period", async () => {
	const child = await spawnNode("process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)");
	const outcome = await reapOwned([child], undefined, 300);
	assert.deepEqual(outcome.killed, [child.pid]);
	assert.deepEqual(outcome.survivors, []);
	assert.equal(child.signalCode, "SIGKILL");
});

linux("cleanup kills an unowned process executing the helper, not one that merely names its path", async () => {
	const dir = makeTestTempDir("pi-cu-smoke-helper-", onTestFinished);
	const helper = path.join(dir, "linux-bridge");
	await fs.symlink(process.execPath, helper);
	const executing = await spawnWith(helper, "setInterval(() => {}, 1000)", []);
	const naming = await spawnNode("setInterval(() => {}, 1000)", helper);
	try {
		const outcome = await reapOwned([], helper, 300);
		assert.deepEqual(outcome.killed, [executing.pid]);
		assert.deepEqual(outcome.survivors, []);
		await new Promise((resolve) => (executing.signalCode ? resolve(undefined) : executing.once("exit", resolve)));
		assert.equal(executing.signalCode, "SIGKILL");
		assert.equal(naming.signalCode, null);
	} finally {
		naming.kill("SIGKILL");
		executing.kill("SIGKILL");
	}
});

linux("cleanup reports a survivor that cannot be reaped", async () => {
	// A stand-in whose kill is ignored and whose pid stays alive: this process itself, never signalled.
	const stuck = { pid: process.pid, exitCode: null, signalCode: null, kill: () => true, once: () => {} };
	const outcome = await reapOwned([stuck as unknown as ChildProcess], undefined, 50);
	assert.deepEqual(outcome.survivors, [process.pid]);
});

test("the cleanup claim names what it does not cover", () => {
	assert.match(CLEANUP_SCOPE, /spawned children and helper-binary processes/);
	assert.match(CLEANUP_SCOPE, /AT-SPI dbus-daemon and registryd are out of scope/);
});

linux("the diagnostic dump reports display, children, listeners and the log tail", async () => {
	const dir = makeTestTempDir("pi-cu-smoke-dump-", onTestFinished);
	const logPath = path.join(dir, "log.jsonl");
	await fs.writeFile(logPath, `${["a", "b", "c"].map((tool) => JSON.stringify({ tool })).join("\n")}\n`);
	const child = await spawnNode("setInterval(() => {}, 1000)");
	try {
		const dump = await diagnosticDump({ owned: [child], display: ":91", logPath, piOutput: "pi said hi" }, 2);
		assert.match(dump, /display: :91;/);
		assert.match(dump, new RegExp(`child pid=${child.pid} .*alive=true`));
		assert.match(dump, /X11 listeners:/);
		assert.match(dump, /tool log \(last 2\):\n\{"tool":"b"\}\n\{"tool":"c"\}/);
		assert.doesNotMatch(dump, /\{"tool":"a"\}/);
		assert.match(dump, /pi said hi/);
		const bare = await diagnosticDump({ owned: [], display: undefined, logPath: undefined });
		assert.match(bare, /none published/);
		assert.match(bare, /tool log \(last 0\)/);
		const missing = await diagnosticDump({ owned: [], display: ":1", logPath: path.join(dir, "absent") });
		assert.match(missing, /unreadable: ENOENT/);
	} finally {
		child.kill("SIGKILL");
	}
});
