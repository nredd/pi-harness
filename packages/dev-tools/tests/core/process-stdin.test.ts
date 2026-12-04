import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { run } from "../../src/core/process.ts";

vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawn: vi.fn(),
}));

it("returns the child close result after a stdin error", async () => {
	const stdin = new EventEmitter();
	// Emit during end() so an unhandled error rejects run(), without a pipe scheduling race.
	const end = vi.fn(() => {
		stdin.emit("error", Object.assign(new Error("fixture stdin write failed"), { code: "EPIPE" }));
	});
	const child = Object.assign(new EventEmitter(), { stdin: Object.assign(stdin, { end }) });
	vi.mocked(spawn).mockImplementationOnce(() => {
		// Deliver close even on the negative control, so run() clears its default deadline.
		queueMicrotask(() => child.emit("close", 0, null));
		return child as unknown as ChildProcess;
	});

	await expect(run({ cmd: "fixture", args: [], stdin: "hello" })).resolves.toMatchObject({
		exitCode: 0,
		termSignal: null,
		spawnError: undefined,
		timedOut: false,
		aborted: false,
	});
	expect(end).toHaveBeenCalledWith("hello");
});
