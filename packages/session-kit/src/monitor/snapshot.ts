/**
 * Shared adapter mapping `MonitorInfo` and `MonitorManager` to the frozen
 * `ExternalTaskSnapshot` / `ExternalTaskControls` contracts.
 */

import type { ExternalTaskControls, ExternalTaskSnapshot, ExternalTaskStatus } from "../contracts.ts";
import type { MonitorManager } from "./manager.ts";
import type { MonitorInfo } from "./types.ts";

/** Map a monitor lifecycle state to the unified external task status. */
export function mapMonitorStatus(info: MonitorInfo): ExternalTaskStatus {
	if (info.status === "running") return info.matches > 0 ? "matched" : "running";
	if (info.status === "stopped") return "stopped";
	if (info.status === "exited" && info.exitCode === 0) return "completed";
	return "failed";
}

/** Convert a {@link MonitorInfo} record into an {@link ExternalTaskSnapshot}. */
export function monitorToTaskSnapshot(info: MonitorInfo): ExternalTaskSnapshot {
	const status = mapMonitorStatus(info);
	const summary =
		status === "running" || status === "matched"
			? info.lastLine || `${info.lines} lines`
			: info.signal
				? `${info.status} (${info.signal})`
				: `${info.status} (code ${info.exitCode ?? "?"})`;
	return {
		id: info.id,
		kind: "monitor",
		title: info.name,
		status,
		startedAt: info.startedAt,
		...(info.endedAt === undefined ? {} : { endedAt: info.endedAt }),
		summary,
		stats: `${info.lines} lines`,
	};
}

/** Build {@link ExternalTaskControls} for a monitor managed by `mgr`, or `undefined` if unknown. */
export function createMonitorControls(mgr: MonitorManager, taskId: string): ExternalTaskControls | undefined {
	const mon = mgr.info(taskId);
	if (!mon) return undefined;
	return {
		readOutput: (maxLines = 50) => {
			const read = mgr.read(mon.id);
			const lines = read ? read.lines.slice(-maxLines).map((l) => l.text) : [];
			const snap = monitorToTaskSnapshot(read ? read.info : mon);
			return { lines, status: snap.status, summary: snap.summary };
		},
		stop: async () => {
			await mgr.stop(mon.id);
		},
	};
}
