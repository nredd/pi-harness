import type { Theme } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { InspectorView } from "../../src/inspector/view.ts";

it("switches tab pages and copies the complete unwrapped report", async () => {
	const onCopy = vi.fn().mockResolvedValue(undefined);
	const requestRender = vi.fn();
	const theme = {
		fg: (_: string, text: string) => text,
		bg: (_: string, text: string) => text,
		bold: (text: string) => text,
	} as unknown as Theme;
	const view = new InspectorView({
		state: {
			report: {
				title: "Report",
				body: "complete",
				copyText: "all pages with absolute resets",
				tabs: [
					{ label: "Providers", body: "quota in 3h" },
					{ label: "Forecast", body: "forecast" },
					{ label: "Decisions", body: "decisions" },
				],
			},
		},
		theme,
		rows: () => 12,
		requestRender,
		onClose: vi.fn(),
		onCopy,
	});
	expect(view.render(40).join("\n")).toContain("quota in 3h");
	view.handleInput("\t");
	expect(view.render(40).join("\n")).toContain("forecast");
	view.handleInput("\x1b[Z");
	expect(view.render(40).join("\n")).toContain("quota in 3h");
	view.handleInput("\x1b[Z");
	expect(view.render(40).join("\n")).toContain("decisions");
	const narrow = view.render(20).join("\n");
	expect(narrow).toContain("Tab: Decisions");
	expect(narrow).toContain("Tab switch");
	expect(view.render(5).length).toBeGreaterThan(2);
	view.handleInput("y");
	await vi.waitFor(() => expect(onCopy).toHaveBeenCalledWith("all pages with absolute resets"));
	expect(requestRender).toHaveBeenCalled();
	view.reset();
	expect(view.render(40).join("\n")).toContain("quota in 3h");
});
