/** The router's transient inspector presentation; the command's plain-text output stays separate. */
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { UsageSnapshot } from "./usage.ts";

/** One named section in the router inspector. */
export interface RouterSection {
	title: string;
	lines: string[];
}

/** Build a compact fixed-width usage bar, with the percentage clamped to the truthful display range. */
export function quotaBar(percent: number): string {
	const filled = Math.round(Math.max(0, Math.min(100, percent)) / 10);
	return `${"█".repeat(filled)}${"░".repeat(10 - filled)} ${Math.round(percent)}%`;
}

/** Present snapshots as provider and quota-window rows, retaining status and reset information. */
export function providerRows(snapshots: readonly UsageSnapshot[], now?: number): string[] {
	if (!snapshots.length) return ["No cached provider usage. Use /router refresh."];
	return snapshots.flatMap((snapshot) => [
		`${snapshot.provider}  ·  ${snapshot.status}`,
		...snapshot.windows.map(
			(window) =>
				`  ${window.name}  ${quotaBar(window.usedPercent)}${window.resetAt === undefined ? "  reset unknown" : now === undefined ? `  resets ${new Date(window.resetAt).toISOString().replace(/\.\d{3}Z$/, "Z")}` : `  · ${relativeReset(window.resetAt, now)}`}`,
		),
		...(snapshot.windows.length ? [] : ["  No measured quota windows"]),
		...(snapshot.message ? [`  ${snapshot.message}`] : []),
	]);
}

/** Round a reset duration up so the display never promises an early reset. */
export function relativeReset(resetAt: number, now: number): string {
	const minutes = Math.max(0, Math.ceil((resetAt - now) / 60_000));
	if (minutes < 60) return `in ${minutes}m`;
	if (minutes < 24 * 60) return `in ${Math.ceil(minutes / 60)}h`;
	return `in ${Math.ceil(minutes / (24 * 60))}d`;
}

/** Apply the host theme to headings while leaving report contents selectable and copyable as plain text. */
export function renderRouterSections(
	theme: Pick<Theme, "fg" | "bold">,
	sections: readonly RouterSection[],
): { body: string; copyText: string } {
	const body: string[] = [];
	const plain: string[] = [];
	for (const section of sections) {
		if (body.length) {
			body.push("");
			plain.push("");
		}
		body.push(theme.fg("accent", theme.bold(section.title)), ...section.lines);
		plain.push(section.title, ...section.lines);
	}
	return { body: body.join("\n"), copyText: plain.join("\n") };
}
