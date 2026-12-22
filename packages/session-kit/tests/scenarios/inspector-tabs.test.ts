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
	expect(narrow).toContain("Decisions");
	expect(narrow).toContain("Tab switch");
	expect(view.render(5).length).toBeGreaterThan(2);
	view.handleInput("y");
	await vi.waitFor(() => expect(onCopy).toHaveBeenCalledWith("all pages with absolute resets"));
	expect(requestRender).toHaveBeenCalled();
	view.reset();
	expect(view.render(40).join("\n")).toContain("quota in 3h");
	const rows = [view.render(11)[1]];
	view.handleInput("\t");
	rows.push(view.render(11)[1]);
	view.handleInput("\t");
	rows.push(view.render(11)[1]);
	expect(new Set(rows).size).toBe(3);
});

it("uses compact indices when narrow labels collide", () => {
	const theme = {
		fg: (_: string, text: string) => text,
		bg: (_: string, text: string) => text,
		bold: (text: string) => text,
	} as unknown as Theme;
	const view = new InspectorView({
		state: {
			report: {
				title: "Report",
				body: "",
				copyText: "",
				tabs: [
					{ label: "Provider one", body: "one" },
					{ label: "Provider two", body: "two" },
				],
			},
		},
		theme,
		rows: () => 10,
		requestRender: vi.fn(),
		onClose: vi.fn(),
		onCopy: async () => {},
	});
	expect(view.render(11)[1]).toContain("1/2");
	view.handleInput("\t");
	expect(view.render(11)[1]).toContain("2/2");
});
