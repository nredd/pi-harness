import { describe, expect, it, vi } from "vitest";
import type { MonitorManager } from "../../src/monitor/manager.ts";
import { createMonitorControls, mapMonitorStatus, monitorToTaskSnapshot } from "../../src/monitor/snapshot.ts";
import type { MonitorInfo } from "../../src/monitor/types.ts";

function info(overrides: Partial<MonitorInfo> = {}): MonitorInfo {
	return {
		id: "m1",
		name: "logs",
		argv: ["tail"],
		pid: 123,
		status: "running",
		startedAt: 100,
		exitCode: null,
		signal: null,
		lines: 3,
		matches: 0,
		wake: false,
		timeoutMs: 60_000,
		...overrides,
	};
}

describe("monitor snapshot adapter", () => {
	it("maps all monitor statuses and summary shapes", () => {
		expect(mapMonitorStatus(info({ status: "running", matches: 0 }))).toBe("running");
		expect(mapMonitorStatus(info({ status: "running", matches: 2 }))).toBe("matched");
		expect(mapMonitorStatus(info({ status: "stopped" }))).toBe("stopped");
		expect(mapMonitorStatus(info({ status: "exited", exitCode: 0 }))).toBe("completed");
		expect(mapMonitorStatus(info({ status: "exited", exitCode: 1 }))).toBe("failed");
		expect(mapMonitorStatus(info({ status: "timeout" }))).toBe("failed");

		expect(monitorToTaskSnapshot(info({ lastLine: "hi" })).summary).toBe("hi");
		expect(monitorToTaskSnapshot(info({ lastLine: undefined, lines: 4 })).summary).toBe("4 lines");
		expect(monitorToTaskSnapshot(info({ status: "stopped", signal: "SIGTERM", endedAt: 200 }))).toMatchObject({
			status: "stopped",
			endedAt: 200,
			summary: "stopped (SIGTERM)",
		});
		expect(monitorToTaskSnapshot(info({ status: "exited", exitCode: 0, endedAt: 200 })).summary).toBe(
			"exited (code 0)",
		);
		expect(monitorToTaskSnapshot(info({ status: "exited", exitCode: null, endedAt: 200 })).summary).toBe(
			"exited (code ?)",
		);
	});

	it("builds controls and handles unknown or evicted monitors", async () => {
		const stop = vi.fn(async () => undefined);
		const read = vi.fn(() => ({
			lines: [
				{ n: 1, text: "a" },
				{ n: 2, text: "b" },
			],
			missed: 0,
			info: info(),
			lastLine: 2,
		}));
		const mgr = {
			info: (id: string) => (id === "m1" ? info() : undefined),
			read,
			stop,
		} as unknown as MonitorManager;

		expect(createMonitorControls(mgr, "missing")).toBeUndefined();
		const controls = createMonitorControls(mgr, "m1");
		if (!controls) throw new Error("expected controls");
		expect(controls.readOutput().lines).toEqual(["a", "b"]);
		expect(controls.readOutput(1).lines).toEqual(["b"]);
		await controls.stop();
		expect(stop).toHaveBeenCalledWith("m1");

		// When read returns undefined (e.g., pruned), falls back to initial snapshot
		read.mockReturnValueOnce(undefined as never);
		expect(controls.readOutput().lines).toEqual([]);
	});
});
