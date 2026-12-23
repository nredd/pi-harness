/** The router's transient inspector presentation; the command's plain-text output stays separate. */
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { InspectorReport } from "./inspector-client.ts";
import type { UsageSnapshot } from "./usage.ts";

/** One named section in the router inspector. */
export interface RouterSection {
	title: string;
	lines: string[];
	/** Lines for the copied report when they differ from the screen, e.g. absolute reset times. */
	copyLines?: string[];
	/** Inspector tab showing this section; consecutive sections may share one. */
	tab?: string;
}

/** One provider cooling down; `resetAt` is absent when no reset time is known. */
export interface CooldownRow {
	provider: string;
	resetAt: number | undefined;
}

/** One row per cooldown, with known reset times written by `formatReset`. */
export function cooldownRows(cooldowns: readonly CooldownRow[], formatReset: (resetAt: number) => string): string[] {
	return cooldowns.map(
		({ provider, resetAt }) => `${provider}: ${resetAt === undefined ? "default cooldown" : formatReset(resetAt)}`,
	);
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

/** Render one section list as the screen body, the plain copied report and, when sections name them, the tabs. */
export function renderRouterSections(
	theme: Pick<Theme, "fg" | "bold">,
	sections: readonly RouterSection[],
): Omit<InspectorReport, "title"> {
	const tabs = new Map<string, string[]>();
	const body: string[] = [];
	const plain: string[] = [];
	for (const { title, lines, copyLines = lines, tab } of sections) {
		const text = [theme.fg("accent", theme.bold(title)), ...lines].join("\n");
		body.push(text);
		plain.push([title, ...copyLines].join("\n"));
		if (tab !== undefined) tabs.set(tab, [...(tabs.get(tab) ?? []), text]);
	}
	return {
		body: body.join("\n\n"),
		copyText: plain.join("\n\n"),
		...(tabs.size ? { tabs: [...tabs].map(([label, texts]) => ({ label, body: texts.join("\n\n") })) } : {}),
	};
}
