import type { Theme } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { cooldownRows, providerRows, relativeReset, renderRouterSections } from "../src/status-view.ts";

it("rounds relative reset times up and never displays a negative duration", () => {
	expect(relativeReset(-1, 0)).toBe("in 0m");
	expect(relativeReset(60_001, 0)).toBe("in 2m");
	expect(relativeReset(60 * 60_000, 0)).toBe("in 1h");
	expect(relativeReset(25 * 60 * 60_000, 0)).toBe("in 2d");
});

it("retains absolute reset times in the full plain-text report", () => {
	const snapshots = [
		{
			provider: "sample",
			status: "available" as const,
			retrievedAt: 0,
			expiresAt: 1,
			windows: [{ name: "weekly", scope: "provider" as const, usedPercent: 42, resetAt: 3_600_000 }],
		},
	];
	const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
	const report = renderRouterSections(theme, [
		{
			title: "PROVIDERS",
			tab: "Providers",
			lines: providerRows(snapshots, 0),
			copyLines: providerRows(snapshots),
		},
		{ title: "COOLDOWNS", tab: "Providers", lines: ["None"] },
		{ title: "DECISIONS", tab: "Decisions", lines: ["sample decision"] },
	]);
	expect(report.body).toContain("in 1h");
	expect(report.body).not.toContain("1970");
	expect(report.copyText).toContain("1970-01-01T01:00:00Z");
	expect(report.copyText).toContain("sample decision");
	expect(report.tabs?.map(({ label }) => label)).toEqual(["Providers", "Decisions"]);
	expect(report.tabs?.map(({ body }) => body).join("\n\n")).toBe(report.body);
	expect(renderRouterSections(theme, [{ title: "DETAILS", lines: ["{}"] }])).toEqual({
		body: "DETAILS\n{}",
		copyText: "DETAILS\n{}",
	});
});

it("builds cooldown rows with the caller's reset format", () => {
	const cooldowns = [
		{ provider: "sample-a", resetAt: undefined },
		{ provider: "sample-b", resetAt: 3_600_000 },
	];
	expect(cooldownRows(cooldowns, (resetAt) => relativeReset(resetAt, 0))).toEqual([
		"sample-a: default cooldown",
		"sample-b: in 1h",
	]);
});
