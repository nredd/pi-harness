import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { expect, it, vi } from "vitest";
import { InspectorView } from "../src/inspector-view.ts";

it("handles scroll boundaries, page-up and unknown keys", () => {
	const requestRender = vi.fn();
	const onClose = vi.fn();
	const view = new InspectorView({
		state: { report: { title: "report", body: "a\n\nb\nc\nd\ne\nf", copyText: "body" } },
		theme: { fg: (_color: string, text: string) => text } as Theme,
		rows: () => 4,
		requestRender,
		onClose,
		onCopy: async () => {},
	});
	view.invalidate();
	view.render(40);
	view.handleInput("k");
	expect(requestRender).not.toHaveBeenCalled();
	view.handleInput("\x1b[F");
	view.handleInput("G");
	view.handleInput("\x1b[5~");
	view.handleInput("\x1b[6~");
	expect(requestRender).toHaveBeenCalledTimes(3);
	view.handleInput("unrecognized");
	expect(onClose).not.toHaveBeenCalled();
	view.handleInput("q");
	expect(onClose).toHaveBeenCalledOnce();
});

it("reports copy failure and ignores an older completion after a newer copy", async () => {
	const first = deferred<void>();
	let rejectSecond!: (reason: Error) => void;
	const second = new Promise<void>((_resolve, reject) => {
		rejectSecond = reject;
	});
	const onCopy = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second);
	const requestRender = vi.fn();
	const view = new InspectorView({
		state: { report: { title: "report", body: "body", copyText: "full text" } },
		theme: { fg: (_color: string, text: string) => text } as Theme,
		rows: () => 8,
		requestRender,
		onClose: vi.fn(),
		onCopy,
	});
	view.handleInput("y");
	view.handleInput("y");
	first.resolve();
	await first.promise;
	await Promise.resolve();
	expect(requestRender).not.toHaveBeenCalled();
	rejectSecond(new Error("clipboard unavailable"));
	await second.catch(() => {});
	await Promise.resolve();
	expect(requestRender).toHaveBeenCalledOnce();
	expect(view.render(80).join("\n")).toContain("Copy failed: clipboard unavailable");
	expect(onCopy).toHaveBeenCalledWith("full text");
});

it("does not let an older rejection overwrite a newer copy's flash", async () => {
	let rejectFirst!: (reason: Error) => void;
	const first = new Promise<void>((_resolve, reject) => {
		rejectFirst = reject;
	});
	const second = deferred<void>();
	const onCopy = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second.promise);
	const requestRender = vi.fn();
	const view = new InspectorView({
		state: { report: { title: "report", body: "body", copyText: "full text" } },
		theme: { fg: (_color: string, text: string) => text } as Theme,
		rows: () => 8,
		requestRender,
		onClose: vi.fn(),
		onCopy,
	});
	view.handleInput("y");
	view.handleInput("y");
	second.resolve();
	await second.promise;
	await Promise.resolve();
	expect(requestRender).toHaveBeenCalledOnce();
	expect(view.render(80).join("\n")).toContain("Copied");
	rejectFirst(new Error("stale failure"));
	await first.catch(() => {});
	await Promise.resolve();
	expect(requestRender).toHaveBeenCalledOnce();
	expect(view.render(80).join("\n")).toContain("Copied");
	expect(view.render(80).join("\n")).not.toContain("stale failure");
});

it("invalidates an in-flight copy when reset() switches to a new report", async () => {
	const first = deferred<void>();
	const requestRender = vi.fn();
	const state = { report: { title: "first", body: "one", copyText: "one" } };
	const view = new InspectorView({
		state,
		theme: { fg: (_color: string, text: string) => text } as Theme,
		rows: () => 8,
		requestRender,
		onClose: vi.fn(),
		onCopy: () => first.promise,
	});
	view.handleInput("y");
	state.report = { title: "second", body: "two", copyText: "two" };
	view.reset();
	first.resolve();
	await first.promise;
	await Promise.resolve();
	expect(requestRender).not.toHaveBeenCalled();
	expect(view.render(80).join("\n")).not.toContain("Copied");
});

it("formats non-Error copy rejections without throwing", async () => {
	const requestRender = vi.fn();
	const view = new InspectorView({
		state: { report: { title: "report", body: "body", copyText: "text" } },
		theme: { fg: (_color: string, text: string) => text } as Theme,
		rows: () => 8,
		requestRender,
		onClose: vi.fn(),
		onCopy: () => Promise.reject(null),
	});
	view.handleInput("y");
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(requestRender).toHaveBeenCalledOnce();
	expect(view.render(80).join("\n")).toContain("Copy failed: null");
});

it("wraps to width minus prefix, simplifies borders, and scrolls to last row at 16 columns", () => {
	const view = new InspectorView({
		state: {
			report: {
				title: "Narrow diagnostic report",
				body: "0123456789ABCDEFGH\nsecond line with trailing marker END-TAIL",
				copyText: "body",
			},
		},
		theme: { fg: (_color: string, text: string) => text } as Theme,
		rows: () => 5,
		requestRender: vi.fn(),
		onClose: vi.fn(),
		onCopy: async () => {},
	});
	const top = view.render(16);
	for (const row of top) expect(visibleWidth(row)).toBeLessThanOrEqual(16);
	expect(top[0]).not.toContain("╭");
	expect(top.at(-1)).not.toContain("╰");

	view.handleInput("G");
	const bottom = view.render(16);
	for (const row of bottom) expect(visibleWidth(row)).toBeLessThanOrEqual(16);
	expect(bottom.join("\n")).toContain("END-TAIL");

	// Reassemble every wrapped body line across the full scroll range: nothing is clipped.
	const allBody: string[] = [];
	view.handleInput("g");
	for (let step = 0; step < 20; step++) {
		const lines = view.render(16).slice(1, -1);
		for (const line of lines) {
			const text = line.replace(/^│ /, "");
			if (allBody.at(-1) !== text) allBody.push(text);
		}
		view.handleInput("j");
	}
	expect(allBody.join("")).toContain("0123456789ABCDEFGH");
});

it("keeps every row within ultra-narrow sub-4-column widths", () => {
	const view = new InspectorView({
		state: { report: { title: "Tiny", body: "ABCDEF", copyText: "ABCDEF" } },
		theme: { fg: (_color: string, text: string) => text } as Theme,
		rows: () => 4,
		requestRender: vi.fn(),
		onClose: vi.fn(),
		onCopy: async () => {},
	});
	const top = view.render(3);
	for (const row of top) expect(visibleWidth(row)).toBeLessThanOrEqual(3);
	view.handleInput("G");
	const bottom = view.render(3);
	for (const row of bottom) expect(visibleWidth(row)).toBeLessThanOrEqual(3);
	expect(bottom.join("\n")).toContain("DEF");
});
