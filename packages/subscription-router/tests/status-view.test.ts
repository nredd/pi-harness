import type { Theme } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { providerRows, relativeReset, renderRouterSections } from "../src/status-view.ts";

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
	const screen = renderRouterSections(theme, [{ title: "PROVIDERS", lines: providerRows(snapshots, 0) }]);
	const copy = renderRouterSections(theme, [
		{ title: "PROVIDERS", lines: providerRows(snapshots) },
		{ title: "DECISIONS", lines: ["sample decision"] },
	]);
	expect(screen.body).toContain("in 1h");
	expect(copy.copyText).toContain("1970-01-01T01:00:00Z");
	expect(copy.copyText).toContain("sample decision");
});
