import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test, vi } from "vitest";
import { freshImport } from "./fixtures/harness.ts";

const state = vi.hoisted(() => ({ code: "EACCES" as string | undefined }));

// Runtimes disagree on which errno a non-executable `curl` reports (Bun always says ENOENT), so the
// start-up failure is injected at the spawn boundary instead.
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawn: () => {
		const child = Object.assign(new EventEmitter(), {
			stdout: new EventEmitter(),
			stderr: new EventEmitter(),
			kill() {},
		});
		queueMicrotask(() => child.emit("error", Object.assign(new Error("spawn denied"), { code: state.code })));
		return child;
	},
}));

test("proxy fetch reports a curl that fails to start for a reason other than a missing binary", async () => {
	vi.stubGlobal("fetch", async () => new Response("native"));
	const utils = await freshImport<typeof import("../src/utils.ts")>("utils.ts");
	utils.installGlobalProxyFetch();
	await utils.runWithProxy("http://proxy.test:3128", async () => {
		await assert.rejects(fetch("https://a.example/"), /curl failed to start: spawn denied/);
		state.code = "ENOENT";
		await assert.rejects(fetch("https://a.example/"), /curl executable not found on PATH/);
	});
});
