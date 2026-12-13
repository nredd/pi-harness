import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { onTestFinished, test, vi } from "vitest";
import planMode from "../src/plan-mode.ts";
import * as settings from "../src/settings.ts";
import { createPlanContext, createPlanPi } from "./fixtures/support.ts";

/** Public debounce expectation, deliberately independent of the implementation constant. */
const expectedDebounceWindowMs = 75;

const watchFixture = vi.hoisted(() => ({
	callback: undefined as undefined | ((event: string, name: string) => void),
	watcher: undefined as undefined | (EventEmitter & { close: () => void }),
}));
vi.mock("node:fs", async (original) => ({
	...(await original<typeof import("node:fs")>()),
	watch: (_directory: string, _options: unknown, callback: typeof watchFixture.callback) => {
		watchFixture.callback = callback;
		return watchFixture.watcher;
	},
}));

/** Exercise the real debounce and error callbacks with an explicitly ready watch boundary. */
test("watch bursts cancel older reloads and watcher errors cancel pending work", async () => {
	const directory = makeTestTempDir("plan-watch-lifecycle-", onTestFinished);
	const settingsPath = join(directory, "settings.json");
	const watcher = new EventEmitter();
	let closed = 0;
	watchFixture.watcher = Object.assign(watcher, {
		close: () => {
			closed += 1;
		},
	});
	const readSettings = settings.readPlanModeSettings;
	const reads: ReturnType<typeof readSettings>[] = [];
	const readSpy = vi.spyOn(settings, "readPlanModeSettings").mockImplementation((...args) => {
		const read = readSettings(...args);
		reads.push(read);
		return read;
	});
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		await writeFile(settingsPath, JSON.stringify({ thinkingLevel: "low" }));
		const mock = createPlanPi({ activeTools: ["read"], thinkingLevel: "off" });
		planMode(mock.pi, { settingsPath });
		const context = createPlanContext();
		await mock.handlers.get("session_start")?.[0]?.({ reason: "startup" }, context.ctx);
		assert.ok(watchFixture.callback, "session startup must install the watcher before events are delivered");
		await writeFile(settingsPath, JSON.stringify({ thinkingLevel: "high" }));
		watchFixture.callback("change", "settings.json");
		await vi.advanceTimersByTimeAsync(50);
		watchFixture.callback("rename", "settings.json");
		await vi.advanceTimersByTimeAsync(expectedDebounceWindowMs - 1);
		await mock.commands.get("plan")?.handler("start", context.ctx);
		assert.equal(mock.thinkingLevel, "low", "the superseded deadline must not reload settings");
		await mock.commands.get("plan")?.handler("off", context.ctx);
		await vi.advanceTimersByTimeAsync(1);
		assert.equal(reads.length, 2, "only the surviving deadline may start a settings read");
		await reads.at(-1);
		await vi.advanceTimersByTimeAsync(0);
		await mock.commands.get("plan")?.handler("start", context.ctx);
		assert.equal(mock.thinkingLevel, "high", "the surviving reload must apply the real file contents");
		await mock.commands.get("plan")?.handler("off", context.ctx);
		await writeFile(settingsPath, JSON.stringify({ thinkingLevel: "medium" }));
		watchFixture.callback("change", "settings.json");
		watcher.emit("error", new Error("watch backend closed"));
		assert.equal(closed, 1);
		await vi.advanceTimersByTimeAsync(expectedDebounceWindowMs + 25);
		await mock.commands.get("plan")?.handler("start", context.ctx);
		assert.equal(mock.thinkingLevel, "high", "an errored watch must cancel its pending reload");
		assert.equal(reads.length, 2, "cancelled reload must not start another filesystem read");
		await mock.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, context.ctx);
		assert.equal(closed, 1, "shutdown must not close an already stopped watcher twice");
	} finally {
		// A failed assertion can leave reads in flight. Drain them before test cleanup deletes the fixture.
		await Promise.allSettled(reads);
		vi.useRealTimers();
		readSpy.mockRestore();
		watchFixture.callback = undefined;
		watchFixture.watcher = undefined;
	}
});

test("reload debounce is unreferenced and canceled on shutdown", async () => {
	const directory = makeTestTempDir("plan-watch-unref-", onTestFinished);
	const settingsPath = join(directory, "settings.json");
	watchFixture.watcher = Object.assign(new EventEmitter(), { close: () => undefined });
	const timeout = vi.spyOn(globalThis, "setTimeout");
	const clear = vi.spyOn(globalThis, "clearTimeout");
	const mock = createPlanPi({ activeTools: ["read"] });
	const context = createPlanContext();
	try {
		planMode(mock.pi, { settingsPath });
		await mock.handlers.get("session_start")?.[0]?.({ reason: "startup" }, context.ctx);
		assert.ok(watchFixture.callback);
		watchFixture.callback("change", "settings.json");
		const timer = timeout.mock.results.at(-1)?.value as NodeJS.Timeout;
		assert.equal(timer.hasRef(), false);
		await mock.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, context.ctx);
		assert.ok(clear.mock.calls.some(([handle]) => handle === timer));
	} finally {
		await mock.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, context.ctx);
		timeout.mockRestore();
		clear.mockRestore();
		watchFixture.callback = undefined;
		watchFixture.watcher = undefined;
	}
});

/** Directory watchers also report sibling files and, on some platforms, no file name at all. */
test("watch events for other files or without a file name never reload settings", async () => {
	const directory = makeTestTempDir("plan-watch-siblings-", onTestFinished);
	const settingsPath = join(directory, "settings.json");
	watchFixture.watcher = Object.assign(new EventEmitter(), { close: () => undefined });
	const readSpy = vi.spyOn(settings, "readPlanModeSettings");
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		await writeFile(settingsPath, JSON.stringify({ thinkingLevel: "low" }));
		const mock = createPlanPi({ activeTools: ["read"], thinkingLevel: "off" });
		planMode(mock.pi, { settingsPath });
		const context = createPlanContext();
		await mock.handlers.get("session_start")?.[0]?.({ reason: "startup" }, context.ctx);
		assert.ok(watchFixture.callback, "session startup must install the watcher before events are delivered");
		const startupReads = readSpy.mock.calls.length;

		await writeFile(settingsPath, JSON.stringify({ thinkingLevel: "high" }));
		watchFixture.callback("change", "settings.json.tmp");
		watchFixture.callback("rename", null as unknown as string);
		await vi.advanceTimersByTimeAsync(expectedDebounceWindowMs + 25);
		assert.equal(readSpy.mock.calls.length, startupReads, "unrelated events must not start a settings read");

		watchFixture.callback("change", "settings.json");
		await vi.advanceTimersByTimeAsync(expectedDebounceWindowMs);
		assert.equal(readSpy.mock.calls.length, startupReads + 1, "an event for the settings file still reloads");
	} finally {
		// The debounce callback starts an async read without awaiting it.
		await Promise.allSettled(readSpy.mock.results.map(({ value }) => value));
		vi.useRealTimers();
		readSpy.mockRestore();
		watchFixture.callback = undefined;
		watchFixture.watcher = undefined;
	}
});
