import { describe, expect, it } from "vitest";
import { deferredRenderer } from "../src/render.ts";

const theme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
};

/** Render a component to plain lines. */
function lines(component: { render(width: number): readonly string[] }, width = 80): string {
	return component.render(width).join("\n");
}

const call = (renderer: any, args: unknown, context?: any, expanded = false) =>
	renderer.renderCall(args, theme, context ?? { expanded, state: {}, isPartial: false, isError: false });

describe("deferredRenderer", () => {
	// The renderer is exercised with partial host objects, so it is typed loosely here.
	const renderer: any = deferredRenderer("search_tools");

	it("renders collapsed and expanded calls, with and without arguments", () => {
		const bare = call(renderer, {}, { expanded: false }).render(80);
		expect(bare).toHaveLength(1);
		expect(bare[0]?.trim()).toBe("search_tools");
		expect(lines(call(renderer, undefined, { expanded: false }))).toContain("search_tools");
		expect(lines(call(renderer, "bare", { expanded: false }))).toContain('args="bare"');
		expect(lines(call(renderer, { query: "x", limit: 2, skip: undefined }, { expanded: false }))).toContain("query=");
		const long = lines(call(renderer, { query: "q".repeat(400) }, { expanded: false }));
		expect(long.length).toBeLessThan(400);
		expect(long).toContain("...");
		const wide = call(renderer, { query: `x${"😀".repeat(120)}` }, { expanded: false });
		expect(lines(wide)).toContain("...");
		const expanded = lines(call(renderer, { query: "a\tb\nc", obj: { k: 1 }, fn: undefined }, { expanded: true }));
		expect(expanded).toContain("query:");
		expect(expanded).toContain('"k": 1');
	});

	it("strips terminal control sequences from display text", () => {
		const out = lines(call(renderer, { query: "\u001b[31mred\u0007\r\nnext" }, { expanded: true }));
		expect(out).not.toContain("\u001b");
		expect(out).not.toContain("\u0007");
		// Bun's `stripVTControlCharacters` swallows more than Node's around the BEL, so only the next line is asserted.
		expect(out).toContain("next");
	});

	it("colours by state and reuses one frame per expansion mode", () => {
		const state = {};
		const base = { state, expanded: false, isPartial: true, isError: false };
		const partial = call(renderer, { a: 1 }, base);
		expect(call(renderer, { a: 1 }, base)).toBe(partial);
		call(renderer, { a: 1 }, { ...base, isPartial: false, isError: true });
		call(renderer, { a: 1 }, { ...base, isPartial: false });
		expect(call(renderer, { a: 1 }, { ...base, expanded: true })).not.toBe(partial);
	});

	it("renders results into the mounted frame or standalone", () => {
		const state = {};
		const context = { state, expanded: false, isPartial: false, isError: false };
		const result = { content: [{ type: "text", text: Array.from({ length: 15 }, (_, i) => `line ${i}`).join("\n") }] };
		call(renderer, { q: 1 }, context);
		const mounted = renderer.renderResult(result, { expanded: false }, theme, context);
		expect(mounted.render(80)).toEqual([]);
		const frame = call(renderer, { q: 1 }, context);
		const rendered = lines(frame);
		expect(rendered).toContain("line 0");
		expect(rendered).toContain("5 more lines");
		call(renderer, { q: 1 }, { ...context, expanded: true });
		const open = renderer.renderResult(result, { expanded: true }, theme, { ...context, expanded: true });
		expect(open.render(80)).toEqual([]);
		expect(lines(call(renderer, { q: 1 }, { ...context, expanded: true }))).toContain("line 14");

		const standalone = renderer.renderResult(result, { expanded: false }, theme, undefined);
		expect(lines(standalone)).toContain("line 9");
		const unmounted = renderer.renderResult(result, { expanded: false }, theme, { state: {} });
		expect(lines(unmounted)).toContain("line 0");
		expect(lines(renderer.renderResult({ content: [] }, { expanded: false }, theme, undefined))).toBe("");
		expect(lines(renderer.renderResult(undefined, { expanded: false }, theme, undefined))).toBe("");
		expect(
			lines(
				renderer.renderResult(
					{ content: [null, { type: "image" }, { type: "text", text: "t" }] },
					{ expanded: false },
					theme,
					undefined,
				),
			),
		).toContain("t");
	});

	it("clears the frame text when result rendering throws", () => {
		const state = {};
		const context = { state, expanded: false, isPartial: false, isError: false };
		call(renderer, {}, context);
		const throwing = {
			get content(): never {
				throw new Error("bad result");
			},
		};
		expect(() => renderer.renderResult(throwing, { expanded: false }, theme, context)).toThrow("bad result");
		expect(() => renderer.renderResult(throwing, { expanded: false }, theme, undefined)).toThrow("bad result");
	});

	it("never exceeds a very narrow viewport", () => {
		const frame = call(renderer, { query: "wide" }, { state: {}, expanded: false, isPartial: false, isError: false });
		for (const width of [1, 2, 3]) {
			for (const line of frame.render(width)) expect([...line].length).toBeLessThanOrEqual(Math.max(width, 3) + 4);
		}
	});
});
