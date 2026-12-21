import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { report } from "../src/report.ts";

describe("report fallback routing", () => {
	afterEach(() => vi.restoreAllMocks());

	it.each(["print", "json", "rpc", "tui"])("routes %s reports and preserves notify-only warnings", (mode) => {
		const notify = vi.fn();
		const sendMessage = vi.fn();
		const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const pi = { events: { emit: vi.fn() }, sendMessage } as unknown as ExtensionAPI;
		const ctx = { mode, hasUI: false, ui: { notify } } as unknown as ExtensionContext;
		report(pi, ctx, "title", "body", "info", undefined, "example");
		report(pi, ctx, "title", "usage", "warning");
		if (mode === "print") expect(stdout).toHaveBeenCalledWith("body\n");
		else if (mode === "json")
			expect(sendMessage).toHaveBeenCalledWith(
				{ customType: "example", content: "body", display: true },
				{ triggerTurn: false },
			);
		else expect(notify).toHaveBeenCalledWith("body", "info");
		expect(notify).toHaveBeenCalledWith("usage", "warning");
		expect(stderr).not.toHaveBeenCalled();
	});

	it("routes print errors and warnings to stderr and preserves ordered fallback notices", () => {
		const notify = vi.fn();
		const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const pi = { events: { emit: vi.fn() } } as unknown as ExtensionAPI;
		const ctx = { mode: "print", hasUI: false, ui: { notify } } as unknown as ExtensionContext;
		report(pi, ctx, "title", "error", "error", undefined, "example");
		report(pi, ctx, "title", "warn", "warning", undefined, "example");
		report(pi, ctx, "title", "combined", "warning", [
			["first", "warning"],
			["second", "info"],
		]);
		expect(stderr.mock.calls).toEqual([["error\n"], ["warn\n"]]);
		expect(stdout).not.toHaveBeenCalled();
		expect(notify.mock.calls).toEqual([
			["first", "warning"],
			["second", "info"],
		]);
	});
});
