import { expect, it, vi } from "vitest";
import { register } from "../src/diagnostics/index.ts";
import { DIAGNOSTICS_EMIT_EVENT, emitDiagnostic } from "../src/diagnostics-client.ts";
import { createGoalHost } from "./fixtures/goal-host.ts";

it("keeps concurrent diagnostics inspectable, coalesces duplicates and resets on session replacement", async () => {
	const host = createGoalHost();
	Object.defineProperty(host.ctx.ui, "theme", { value: undefined });
	const status = vi.fn();
	const widget = vi.fn();
	host.ctx.ui.setStatus = status;
	host.ctx.ui.setWidget = widget;
	register(host.pi, () => 0);
	await host.emit("session_start");
	const warning = {
		source: "test",
		level: "warning" as const,
		message: "warning",
		detail: "details",
		recovery: "retry",
	};
	emitDiagnostic(host.pi, host.ctx, warning);
	emitDiagnostic(host.pi, host.ctx, warning);
	emitDiagnostic(host.pi, host.ctx, { source: "other", level: "error", message: "failure" });
	expect(widget.mock.lastCall?.[1]).toEqual(expect.arrayContaining([expect.stringContaining("failure")]));
	let report = "";
	host.pi.events.on("pi-harness:inspector:v1:open", (value) => {
		report = (value as { body: string }).body;
	});
	await host.recording.shortcuts.get("ctrl+alt+d")?.handler(host.ctx);
	expect(report).toContain("failure");
	expect(report).toContain("warning");
	expect(report).toContain("(x2)");
	expect(report).toContain("details");
	expect(report).toContain("Recovery: retry");
	await host.emit("session_start");
	await host.recording.shortcuts.get("ctrl+alt+d")?.handler(host.ctx);
	expect(report).toBe("No active diagnostics for this session.");
	await host.emit("session_shutdown");
	expect(status).toHaveBeenLastCalledWith("diagnostics", undefined);
});

it("rejects malformed bus messages, does not claim RPC, and preserves concurrent diagnostics", async () => {
	const host = createGoalHost();
	register(host.pi, () => 0);
	for (const value of [null, {}, { version: 1 }, { version: 1, source: "x", level: "bad", message: "m", claim() {} }]) {
		host.pi.events.emit(DIAGNOSTICS_EMIT_EVENT, value);
	}
	await host.emit("session_start");
	for (let i = 0; i < 51; i++) {
		emitDiagnostic(host.pi, host.ctx, { source: "test", level: "info", message: `entry ${i}`, dedupeKey: false });
	}
	let report = "";
	host.pi.events.on("pi-harness:inspector:v1:open", (value) => {
		report = (value as { body: string }).body;
	});
	await host.recording.shortcuts.get("ctrl+alt+d")?.handler(host.ctx);
	expect(report).toContain("entry 50");
	expect(report).toContain("entry 0");
	await host.emit("session_start", {}, { ...host.ctx, mode: "rpc" });
	let claimed = false;
	host.pi.events.emit(DIAGNOSTICS_EMIT_EVENT, {
		version: 1,
		source: "x",
		level: "info",
		message: "m",
		claim() {
			claimed = true;
		},
	});
	expect(claimed).toBe(false);
});

it("retains the highest severity and recovery when later diagnostics arrive", async () => {
	const host = createGoalHost();
	const widget = vi.fn();
	const fg = vi.fn((_color, value) => value);
	host.ctx.ui.setWidget = widget;
	Object.defineProperty(host.ctx.ui, "theme", { value: { fg } });
	register(host.pi);
	await host.emit("session_start");
	emitDiagnostic(host.pi, host.ctx, { source: "", level: "info", message: "info" });
	emitDiagnostic(host.pi, host.ctx, { source: "", level: "info", message: "info" });
	emitDiagnostic(host.pi, host.ctx, { source: "test", level: "warning", message: "warning", dedupeKey: "w" });
	emitDiagnostic(host.pi, host.ctx, {
		source: "test",
		level: "warning",
		message: "warning",
		detail: "detail",
		recovery: "retry",
		dedupeKey: "w",
	});
	emitDiagnostic(host.pi, host.ctx, { source: "test", level: "error", message: "error" });
	emitDiagnostic(host.pi, host.ctx, { source: "test", level: "info", message: "last" });
	expect(widget.mock.lastCall?.[1][0]).toContain("error");
	expect(fg.mock.calls.map(([color]) => color)).toEqual(expect.arrayContaining(["dim", "warning", "error"]));
	let report = "";
	host.pi.events.on("pi-harness:inspector:v1:open", (value) => {
		report = (value as { body: string }).body;
	});
	await host.recording.shortcuts.get("ctrl+alt+d")?.handler(host.ctx);
	expect(report).toContain("[INFO] extension");
	expect(report).toContain("Recovery: retry");
	await host.emit("session_shutdown");
});

it("writes the failure to stderr if the surface becomes unavailable", async () => {
	const host = createGoalHost();
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	register(host.pi);
	await host.emit("session_start");
	host.ctx.ui.setStatus = () => {
		throw new Error("disposed");
	};
	emitDiagnostic(host.pi, host.ctx, { source: "test", level: "error", message: "failed" });
	expect(stderr).toHaveBeenCalledWith("[test] failed\n");
	await host.emit("session_shutdown");
	stderr.mockRestore();
});
