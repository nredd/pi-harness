import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { type OverlayAction, TextOverlayComponent } from "../../src/ergonomics/overlay.ts";

const fakeTheme = { fg: (_color: string, text: string) => text } as unknown as Theme;

describe("TextOverlayComponent", () => {
	it("renders dismiss mode, scrolls with keys, and dismisses on Esc/Enter/q", () => {
		const requestRender = vi.fn();
		const actions: OverlayAction[] = [];
		const body = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n");
		const comp = new TextOverlayComponent({
			title: "/btw: test",
			body,
			mode: "dismiss",
			maxBodyLines: 3,
			theme: fakeTheme,
			requestRender,
			onDone: (a) => actions.push(a),
		});
		comp.invalidate();
		const initial = comp.render(60);
		for (const row of initial) expect(visibleWidth(row)).toBeLessThanOrEqual(60);
		expect(initial[0]).toMatch(/^╭─ .*╮$/);
		expect(visibleWidth(initial[0] ?? "")).toBe(60);
		expect(initial.join("\n")).toContain("line 1");
		expect(initial.join("\n")).toContain("[1-3/10]");

		comp.handleInput("j");
		expect(requestRender).toHaveBeenCalledTimes(1);
		expect(comp.render(40).join("\n")).toContain("line 2");

		comp.handleInput("k");
		expect(comp.render(40).join("\n")).toContain("line 1");
		comp.handleInput("k"); // at top: no-op

		comp.handleInput("\x1b[6~"); // pageDown
		expect(comp.render(40).join("\n")).toContain("line 4");
		comp.handleInput("\x1b[6~"); // pageDown again
		comp.handleInput("\x1b[6~"); // at bottom
		comp.handleInput("j"); // at bottom: no-op
		comp.handleInput("\x1b[5~"); // pageUp
		comp.handleInput("\x1b[5~"); // pageUp
		comp.handleInput("\x1b[5~"); // pageUp
		expect(comp.render(40).join("\n")).toContain("line 1");

		comp.handleInput("x"); // ignored
		expect(actions).toEqual([]);
		comp.handleInput("q");
		expect(actions).toEqual(["dismiss"]);
	});

	it("renders confirm mode and emits confirm, edit (Ctrl+G/e), and cancel (Esc/n/q)", () => {
		const actions: OverlayAction[] = [];
		const comp = new TextOverlayComponent({
			title: "Confirm /handoff",
			body: "Brief\n\nNext",
			mode: "confirm",
			maxBodyLines: 10,
			theme: fakeTheme,
			requestRender: vi.fn(),
			onDone: (a) => actions.push(a),
		});
		const lines = comp.render(60);
		expect(lines.join("\n")).toContain("Enter confirm");
		expect(lines.join("\n")).toContain("Ctrl+G edit");

		comp.handleInput("x"); // ignored in confirm mode
		comp.handleInput("\x07"); // ctrl+g
		comp.handleInput("e");
		comp.handleInput("y");
		comp.handleInput("\r"); // enter
		comp.handleInput("n");
		comp.handleInput("\x1b"); // esc
		expect(actions).toEqual(["edit", "edit", "confirm", "confirm", "cancel", "cancel"]);
	});
});
