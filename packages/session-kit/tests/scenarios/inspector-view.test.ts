import type { Theme } from "@earendil-works/pi-coding-agent";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { expect, it, vi } from "vitest";
import { InspectorView } from "../../src/inspector/view.ts";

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
	view.handleInput("G");
	view.handleInput("\x1b[5~");
	expect(requestRender).toHaveBeenCalledTimes(2);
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
