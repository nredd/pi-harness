// Drives `WindowsHelperClient` against `support/fake-helper.mjs` stdio children: no Windows helper runs.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { Writable } from "node:stream";
import { afterEach, describe, test, vi } from "vitest";
import {
	createFakeChild,
	createFakeSpawn,
	createHelperEngine,
	drop,
	effect,
	fail,
	ok,
	silent,
	withProtocol,
} from "../tests/support/fake-helper.mjs";

const clients = [];
const CAPABILITIES = ["fail-closed-live-target-v1", "request-deadline-v1", "effect-time-blocklist-v1"];

afterEach(() => {
	for (const client of clients.splice(0)) client.dispose();
	vi.useRealTimers();
	vi.doUnmock("node:child_process");
	vi.resetModules();
});

async function clientFor(handlers) {
	const engine = createHelperEngine({
		profile: "envelope",
		protocolVersion: 7,
		handlers,
		platform: "Windows",
		diagnostics: { capabilities: CAPABILITIES },
	});
	const children = [];
	const spawn = createFakeSpawn({
		"*": () => {
			const child = createFakeChild({ engine });
			children.push(child);
			return child;
		},
	});
	vi.resetModules();
	vi.doMock("node:child_process", async (original) => ({ ...(await original()), spawn }));
	const { WindowsHelperClient } = await import("../src/platform/windows/helper.ts");
	const client = new WindowsHelperClient();
	clients.push(client);
	vi.spyOn(client, "ensureInstalled").mockResolvedValue(undefined);
	return { client, spawn, children, engine };
}

test("Windows session diagnostics capability is available to transport clients", async () => {
	const { WINDOWS_SESSION_DIAGNOSTICS_CAPABILITY } = await import("../src/platform/windows/helper.ts");
	assert.equal(WINDOWS_SESSION_DIAGNOSTICS_CAPABILITY, "read-only-session-diagnostics-v1");
});

describe("Windows physical-input admission", () => {
	// The last is a helper built before `request-deadline-v1`, which would post with no deadline.
	for (const capabilities of [
		undefined,
		[],
		["fail-closed-live-target-v1"],
		["effect-time-blocklist-v1"],
		["fail-closed-live-target-v1", "effect-time-blocklist-v1"],
	]) {
		test(`refuses missing capability ${JSON.stringify(capabilities)}`, async () => {
			const { client, engine } = await clientFor({ diagnostics: ok({ capabilities }), act: ok() });
			await assert.rejects(client.command("act", {}), {
				code: "helper_capability_missing",
				message: /Update the helper/,
			});
			assert.deepEqual(
				engine.requests.map((request) => request.cmd),
				["diagnostics"],
			);
		});
	}

	test("treats a command it does not list as read-only like input", async () => {
		const { client, engine } = await clientFor({ madeUpCommand: ok(1) });
		await client.command("madeUpCommand");
		assert.deepEqual(
			engine.requests.map((request) => request.cmd),
			["diagnostics", "madeUpCommand"],
		);
		assert.equal(engine.requests[1].raw.budgetMs, 13_500);
		assert.ok(Array.isArray(engine.requests[1].args.blockedApps));
	});

	for (const diagnostics of [null, "invalid", {}]) {
		test(`refuses malformed diagnostics ${JSON.stringify(diagnostics)}`, async () => {
			const { client, engine } = await clientFor({ diagnostics: ok(diagnostics), act: ok() });
			await assert.rejects(client.command("act", {}), (error) => error.code === "helper_capability_missing");
			assert.equal(
				engine.requests.some((request) => request.cmd === "act"),
				false,
			);
		});
	}

	test("refuses when the helper exits while diagnostics is in flight", async () => {
		const { client, children, engine } = await clientFor({ act: ok() });
		engine.script(
			"diagnostics",
			effect(() => children[0].emit("exit", 0, null), ok({ capabilities: CAPABILITIES })),
		);
		await assert.rejects(client.command("act", {}), (error) => error.code === "helper_capability_missing");
		assert.equal(
			engine.requests.some((request) => request.cmd === "act"),
			false,
		);
	});

	test("an abort while the capability probe is in flight is not a lost reply: the input was never sent", async () => {
		const { client, engine } = await clientFor({ diagnostics: silent(), act: ok() });
		const controller = new AbortController();
		const pending = client.command("act", {}, { signal: controller.signal });
		await vi.waitFor(() => assert.equal(engine.requests.length, 1));
		controller.abort();
		await assert.rejects(pending, (error) => error.message === "Operation aborted." && error.code === undefined);
		assert.deepEqual(
			engine.requests.map((request) => request.cmd),
			["diagnostics"],
		);
	});

	test("refuses if the helper changes after admission", async () => {
		const { client, engine } = await clientFor({ act: ok() });
		vi.spyOn(client, "requireInputCapabilities").mockImplementation(async () => {
			client.child = undefined;
		});
		await assert.rejects(client.command("act", {}), (error) => error.code === "helper_capability_missing");
		assert.equal(engine.requests.length, 0);
	});

	test("honours cancellation during admission before sending input", async () => {
		const { client, engine } = await clientFor({ act: ok() });
		const controller = new AbortController();
		vi.spyOn(client, "requireInputCapabilities").mockImplementation(async () => controller.abort());
		await assert.rejects(client.command("act", {}, { signal: controller.signal }), /Operation aborted/);
		assert.equal(engine.requests.length, 0);
	});

	test("forwards the effective list and does not trust caller overrides", async () => {
		const { client, engine } = await clientFor({ act: ok({ done: true }) });
		const { effectiveWindowsBlockedApps } = await import("../src/config.ts");
		assert.deepEqual(await client.command("act", { blockedApps: ["forged.exe"] }), { done: true });
		assert.deepEqual(
			engine.requests.map((request) => request.cmd),
			["diagnostics", "act"],
		);
		assert.deepEqual(engine.requests[1].args.blockedApps, effectiveWindowsBlockedApps());
		await client.command("act", {});
		assert.deepEqual(
			engine.requests.map((request) => request.cmd),
			["diagnostics", "act", "act"],
		);
	});
});

describe("Windows request deadline (#2094)", () => {
	test("every command that can post or write carries the timeout less the margin as `budgetMs`", async () => {
		const commands = ["look", "screenshot", "focusWindow", "act", "actBatch", "openBrowserLocation"];
		const reads = ["listRoots", "uiaReadText", "uiaWaitFor"];
		const { client, engine } = await clientFor(Object.fromEntries([...commands, ...reads].map((cmd) => [cmd, ok(1)])));
		const { WINDOWS_REQUEST_DEADLINE_MARGIN_MS } = await import("../src/platform/windows/helper.ts");
		assert.equal(WINDOWS_REQUEST_DEADLINE_MARGIN_MS, 1_500);
		for (const cmd of [...commands, ...reads]) await client.command(cmd);
		const sent = engine.requests.filter((request) => request.cmd !== "diagnostics");
		assert.deepEqual(
			sent.map((request) => request.raw.budgetMs),
			[...commands.map(() => 13_500), ...reads.map(() => undefined)],
		);
		for (const request of sent.slice(commands.length)) assert.equal("budgetMs" in request.raw, false);
		// The caller's own timeout, in whole milliseconds and never negative.
		for (const timeoutMs of [30_000.5, 500]) await client.command("actBatch", {}, { timeoutMs });
		assert.deepEqual(
			engine.requests.slice(-2).map((request) => request.raw.budgetMs),
			[28_500, 0],
		);
	});
});

describe("Windows command timeout (#2099)", () => {
	for (const timeoutMs of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 0.5, 2 ** 31]) {
		test(`refuses a timeout of ${timeoutMs} before the helper starts`, async () => {
			const { client, spawn } = await clientFor({ act: ok() });
			await assert.rejects(client.command("act", {}, { timeoutMs }), /timeout .*ms is outside 1 to 2147483647ms/);
			assert.equal(spawn.calls.length, 0);
		});
	}
});

describe("Windows helper post-write cancellation (#750)", () => {
	for (const completion of [
		"success",
		"error",
		"protocol",
		"timeout",
		"close",
		"dispose",
		"write-callback",
		"write-throw",
		"non-error-throw",
		"serialize",
	]) {
		test(`${completion} removes the command abort listener and timer`, async () => {
			const { client, children, engine } = await clientFor({ listRoots: ok(), uiaReadText: silent() });
			await client.command("listRoots");
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const controller = new AbortController();
			const expected = new Error(completion);
			if (completion === "success") engine.script("uiaReadText", ok("done"));
			if (completion === "error") engine.script("uiaReadText", fail("denied", "permission_denied"));
			if (completion === "protocol") engine.script("uiaReadText", withProtocol(3));
			if (completion === "write-callback")
				vi.spyOn(children[0].stdin, "write").mockImplementation((_line, callback) => {
					callback(expected);
					return false;
				});
			if (completion === "write-throw" || completion === "non-error-throw")
				vi.spyOn(children[0].stdin, "write").mockImplementation(() => {
					throw completion === "write-throw" ? expected : "write failed";
				});
			const args =
				completion === "serialize"
					? {
							toJSON() {
								throw expected;
							},
						}
					: {};
			const outcome = client.command("uiaReadText", args, { signal: controller.signal, timeoutMs: 30_000 }).then(
				(value) => ({ value }),
				(error) => ({ error }),
			);
			if (["timeout", "close", "dispose"].includes(completion)) {
				await vi.waitFor(() => assert.equal(engine.requests.length, 2));
				assert.equal(getEventListeners(controller.signal, "abort").length, 1);
				if (completion === "timeout") await vi.advanceTimersByTimeAsync(30_000);
				if (completion === "close") children[0].emit("close", 1, null);
				if (completion === "dispose") client.dispose();
			}
			const result = await outcome;
			if (completion === "success") assert.equal(result.value, "done");
			else {
				assert.ok(result.error instanceof Error);
				if (["write-callback", "write-throw", "serialize"].includes(completion)) assert.equal(result.error, expected);
				if (completion === "non-error-throw") assert.equal(result.error.message, "write failed");
				if (completion === "error") assert.equal(result.error.code, "permission_denied");
				if (completion === "protocol") assert.match(result.error.message, /protocol mismatch/);
				if (completion === "timeout") {
					assert.match(result.error.message, /timed out after 30000ms/);
					assert.equal(result.error.code, "reply_lost");
				}
				if (completion === "close") {
					assert.equal(result.error.code, "reply_lost");
					assert.equal(result.error.cause.code, "helper_disconnected");
				}
				if (completion === "dispose") {
					assert.match(result.error.message, /session ended/);
					assert.equal(result.error.code, "reply_lost");
				}
				if (completion === "protocol") assert.equal(result.error.code, "reply_lost");
			}
			assert.equal(client.pending.size, 0);
			assert.equal(vi.getTimerCount(), 0);
			assert.equal(getEventListeners(controller.signal, "abort").length, 0);
			controller.abort();
			assert.equal(await outcome, result, "a later abort cannot replace the settled outcome");
		});
	}

	test("aborting one request leaves a concurrent request and its listener alive", async () => {
		const { client, children, engine } = await clientFor({ uiaReadText: silent(), uiaWaitFor: silent() });
		const controller = new AbortController();
		const other = new AbortController();
		const aborted = client.command("uiaReadText", {}, { signal: controller.signal }).catch((error) => error);
		const pending = client.command("uiaWaitFor", {}, { signal: other.signal });
		await vi.waitFor(() => assert.equal(engine.requests.length, 2));
		controller.abort();
		const lost = await aborted;
		assert.equal(lost.message, "Operation aborted.");
		assert.equal(lost.code, "reply_lost", "an abort after the write leaves delivery unknown");
		assert.equal(client.pending.size, 1);
		assert.equal(getEventListeners(other.signal, "abort").length, 1);
		children[0].stdout.write(
			`${JSON.stringify({ protocolVersion: 7, id: engine.requests[1].id, ok: true, result: "B" })}\n`,
		);
		assert.equal(await pending, "B");
		assert.equal(getEventListeners(other.signal, "abort").length, 0);
	});

	test("post-write abort clears pending, timer and listener immediately and drops a late reply", async () => {
		const { client, children, engine } = await clientFor({ uiaWaitFor: silent(), listRoots: ok("listRoots") });
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const controller = new AbortController();
		const outcome = client
			.command("uiaWaitFor", {}, { signal: controller.signal, timeoutMs: 30_000 })
			.catch((error) => error);
		await vi.waitFor(() => assert.equal(engine.requests.length, 1));
		assert.equal(vi.getTimerCount(), 1);
		controller.abort();
		assert.equal(client.pending.size, 0, "post-write abort must remove the pending request immediately");
		assert.equal(vi.getTimerCount(), 0);
		assert.equal(getEventListeners(controller.signal, "abort").length, 0);
		const lost = await outcome;
		assert.equal(lost.message, "Operation aborted.");
		assert.equal(lost.code, "reply_lost");
		const next = client.command("listRoots", {}, { signal: new AbortController().signal });
		children[0].stdout.write(
			`${JSON.stringify({ protocolVersion: 7, id: engine.requests[0].id, ok: true, result: "late" })}\n`,
		);
		assert.equal(await next, "listRoots");
		assert.equal(client.pending.size, 0);
		assert.equal(vi.getTimerCount(), 0);
		assert.equal(children[0].killed, false, "abort cancels the local wait, not the helper process or native work");
	});
});

describe("Windows helper abort before the write (#1379)", () => {
	test("an abort while the helper starts is a plain abort and nothing is written", async () => {
		const { client, engine } = await clientFor({ request: silent() });
		const controller = new AbortController();
		vi.spyOn(client, "ensureInstalled").mockImplementation(async () => controller.abort());
		await assert.rejects(client.command("request", {}, { signal: controller.signal }), (error) => {
			assert.equal(error.message, "Operation aborted.");
			assert.equal(error.code, undefined);
			return true;
		});
		assert.equal(engine.requests.length, 0);
	});
});

describe("Windows helper client disconnects (#725)", () => {
	test("a helper that exits mid-command rejects at once as reply_lost caused by helper_disconnected", async () => {
		const { client } = await clientFor({ crash: drop() });
		const timeoutMs = 30_000;
		const started = Date.now();
		await assert.rejects(client.command("crash", {}, { timeoutMs }), (error) => {
			assert.equal(error.code, "reply_lost");
			assert.equal(error.cause.code, "helper_disconnected");
			assert.match(error.message, /exited before replying/);
			assert.doesNotMatch(error.message, /timed out/);
			return true;
		});
		assert.ok(Date.now() - started < timeoutMs / 2, "the exit must not wait out the command timeout");
		assert.equal(client.pending.size, 0);
	});

	test("an uncertain exit names the command and step the helper reported", async () => {
		const { client, children, engine } = await clientFor({ uiaWaitFor: silent() });
		const pending = client.command("uiaWaitFor", {}, { timeoutMs: 30_000 });
		await vi.waitFor(() => assert.equal(engine.requests.length, 1));
		children[0].stderr.write(
			"Mutating input outcome uncertain; terminating without acknowledgement or replay: command=look code=capture_failed raised=capture.rs:1 marked=input.rs:2\n",
		);
		children[0].exit(3);
		await assert.rejects(pending, {
			code: "reply_lost",
			message:
				"Windows helper exited before replying. The helper reported an uncertain input outcome: command 'look', code capture_failed, raised at capture.rs:1, marked at input.rs:2.",
		});
	});

	test("replies still resolve, and a later exit leaves nothing pending", async () => {
		const { client, spawn } = await clientFor({ look: ok({ roots: [] }), hang: silent() });
		assert.deepEqual(await client.command("look"), { roots: [] });
		const pending = client.command("hang", {}, { timeoutMs: 30_000 });
		await vi.waitFor(() => assert.equal(client.pending.size, 1));
		client.child.emit("close", 1, null);
		await assert.rejects(pending, (error) => error.code === "reply_lost" && error.cause.code === "helper_disconnected");
		assert.equal(spawn.calls.length, 1);
	});

	test("a dead child's partial line is not glued onto its successor's first reply", async () => {
		const { client, children, engine } = await clientFor({});
		engine.script(
			"first",
			effect(() => {
				children.at(-1).stdout.write('{"id":"x"');
				children.at(-1).emit("exit", 1, null);
			}, silent()),
		);
		engine.script("second", ok({ fine: true }));
		const first = client.command("first", {}, { timeoutMs: 30_000 });
		await vi.waitFor(() => assert.ok(children.length === 1 && client.child === undefined));
		assert.deepEqual(await client.command("second"), { fine: true });
		assert.equal(children.length, 2);
		children[0].emit("close", 1, null);
		await assert.rejects(first, (error) => error.code === "reply_lost" && error.cause.code === "helper_disconnected");
		assert.deepEqual(await client.command("second"), { fine: true });
	});

	test("a complete reply still in stdout when the helper exits resolves the command", async () => {
		const { client, children, engine } = await clientFor({});
		engine.script(
			"last",
			effect(
				() => {
					const child = children.at(-1);
					child.emit("exit", 0, null);
					setTimeout(() => child.emit("close", 0, null), 20);
				},
				ok({ done: true }),
			),
		);
		assert.deepEqual(await client.command("last", {}, { timeoutMs: 30_000 }), { done: true });
		assert.equal(client.child, undefined, "exit forgets the child so the next command respawns");
	});

	test("stdin emits EPIPE: the write error rejects the command and the stream error is handled", async () => {
		// A helper that closed its end of the pipe: Node calls back with `EPIPE`, then the stream emits `error`.
		const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
		const stdin = new Writable({ write: (_chunk, _encoding, callback) => setImmediate(() => callback(epipe)) });
		// Record the listeners each `error` emit finds instead of letting an unhandled one escape the test process.
		const handled = [];
		const emit = stdin.emit.bind(stdin);
		stdin.emit = (event, ...rest) => {
			if (event !== "error") return emit(event, ...rest);
			handled.push(stdin.listenerCount("error"));
			return stdin.listenerCount("error") > 0 ? emit(event, ...rest) : false;
		};
		const spawn = createFakeSpawn({ "*": () => Object.assign(createFakeChild(), { stdin }) });
		vi.resetModules();
		vi.doMock("node:child_process", async (original) => ({ ...(await original()), spawn }));
		const { WindowsHelperClient } = await import("../src/platform/windows/helper.ts");
		const client = new WindowsHelperClient();
		clients.push(client);
		vi.spyOn(client, "ensureInstalled").mockResolvedValue(undefined);
		// A proven write failure keeps its own error: it is never relabeled `reply_lost`.
		await assert.rejects(client.command("request", {}, { timeoutMs: 30_000 }), (error) => error === epipe);
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(handled, [1], "the stream error found a listener");
		assert.equal(client.pending.size, 0);
	});
});
