import assert from "node:assert/strict";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { expect, test, vi } from "vitest";
import extension from "../src/index.ts";
import { INSPECTOR_OPEN_EVENT, type InspectorOpenPayload } from "../src/inspector-client.ts";

test("computer-use inspection claims the report or preserves the host fallback", async () => {
	const recording = createRecordingPi();
	extension(recording.pi);
	const handler = recording.commands.get("computer-use")?.handler;
	assert.ok(handler);
	const notify = vi.fn();
	const editor = vi.fn(async () => undefined);
	const ctx = {
		cwd: process.cwd(),
		hasUI: true,
		mode: "tui",
		ui: { notify, editor },
		sessionManager: { getSessionId: () => "test" },
	};
	let report: InspectorOpenPayload | undefined;
	const unsubscribe = recording.bus.on(INSPECTOR_OPEN_EVENT, (value) => {
		report = value as InspectorOpenPayload;
		report.claim({ update() {}, close() {}, closed: Promise.resolve() });
	});
	await handler("", ctx as never);
	assert.equal(report?.title, "Computer use configuration");
	assert.ok(report?.body);
	assert.equal(notify.mock.calls.length, 0);
	await handler("", { ...ctx, mode: "rpc" } as never);
	assert.deepEqual(notify.mock.calls[0], [report.body, "info"]);
	notify.mockClear();
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	for (const mode of ["print", "json"]) await handler("", { ...ctx, hasUI: false, mode } as never);
	expect(stderr.mock.calls).toEqual([[`${report.body}\n`], [`${report.body}\n`]]);
	expect(notify).not.toHaveBeenCalled();
	stderr.mockRestore();
	unsubscribe();
	await handler("", ctx as never);
	expect(editor).toHaveBeenCalledExactlyOnceWith("Computer use configuration (inspector unavailable)", report.body);
	expect(notify).not.toHaveBeenCalled();
});
