import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { INSPECTOR_OPEN_EVENT, type InspectorOpenPayload } from "../src/inspector-client.ts";
import { report, reportDiagnostic } from "../src/report.ts";

describe("report fallback routing", () => {
	afterEach(() => vi.restoreAllMocks());

	it.each(["print", "json", "rpc", "tui"])("routes %s reports and warnings", (mode) => {
		const notify = vi.fn();
		const sendMessage = vi.fn();
		const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const pi = { events: { emit: vi.fn() }, sendMessage } as unknown as ExtensionAPI;
		const ctx = { mode, hasUI: false, ui: { notify } } as unknown as ExtensionContext;
		report(pi, ctx, "title", "body", "info");
		report(pi, ctx, "title", "usage", "warning");
		const headless = mode === "print" || mode === "json";
		expect(notify.mock.calls).toEqual(
			headless
				? []
				: [
						["body", "info"],
						["usage", "warning"],
					],
		);
		expect(sendMessage).not.toHaveBeenCalled();
		expect(stdout).not.toHaveBeenCalled();
		expect(stderr.mock.calls).toEqual(headless ? [["body\n"], ["usage\n"]] : []);
	});

	it.each(["tui", "rpc"])("routes an unclaimed multiline report in %s", (mode) => {
		const notify = vi.fn();
		const editor = vi.fn(async () => {
			throw new Error("stale UI");
		});
		const pi = { events: { emit: vi.fn() } } as unknown as ExtensionAPI;
		const ctx = { mode, hasUI: true, ui: { notify, editor } } as unknown as ExtensionContext;
		report(pi, ctx, "title", "first\nsecond", "warning");
		if (mode === "tui") {
			expect(editor).toHaveBeenCalledExactlyOnceWith("title (inspector unavailable)", "first\nsecond");
			expect(notify).not.toHaveBeenCalled();
		} else {
			expect(notify).toHaveBeenCalledExactlyOnceWith("first\nsecond", "warning");
			expect(editor).not.toHaveBeenCalled();
		}
	});

	it("routes print errors and warnings to stderr and writes ordered fallback lines", () => {
		const notify = vi.fn();
		const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const pi = { events: { emit: vi.fn() } } as unknown as ExtensionAPI;
		const ctx = { mode: "print", hasUI: false, ui: { notify } } as unknown as ExtensionContext;
		report(pi, ctx, "title", "error", "error");
		report(pi, ctx, "title", "warn", "warning");
		report(pi, ctx, "title", "combined", "warning", {
			fallback: [
				["first", "warning"],
				["second", "info"],
			],
		});
		expect(stderr.mock.calls).toEqual([["error\n"], ["warn\n"], ["first\n"], ["second\n"]]);
		expect(stdout).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
	});

	it("notifies an SDK host that binds a UI in print mode", () => {
		const notify = vi.fn();
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const pi = { events: { emit: vi.fn() } } as unknown as ExtensionAPI;
		report(pi, { mode: "print", hasUI: true, ui: { notify } } as unknown as ExtensionContext, "title", "body");
		expect(notify).toHaveBeenCalledExactlyOnceWith("body", "info");
		expect(stderr).not.toHaveBeenCalled();
	});

	it.each(["print", "json", "rpc", "tui"])("reportDiagnostic routes %s without ever calling sendMessage", (mode) => {
		const notify = vi.fn();
		const sendMessage = vi.fn();
		const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const pi = { events: { emit: vi.fn() }, sendMessage } as unknown as ExtensionAPI;
		const ctx = { mode, hasUI: mode === "tui" || mode === "rpc", ui: { notify } } as unknown as ExtensionContext;
		reportDiagnostic(pi, ctx, "Loops", "loops stopped: boom");
		expect(sendMessage).not.toHaveBeenCalled();
		expect(stdout).not.toHaveBeenCalled();
		if (mode === "print" || mode === "json") {
			expect(stderr).toHaveBeenCalledWith("loops stopped: boom\n");
			expect(notify).not.toHaveBeenCalled();
		} else {
			expect(notify).toHaveBeenCalledWith("loops stopped: boom", "error");
			expect(stderr).not.toHaveBeenCalled();
		}
	});

	it("reportDiagnostic opens inspector when claimed and falls back to stderr when UI throws", () => {
		const opened: Array<{ title: string; body: string }> = [];
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const claimPi = {
			events: {
				emit: (_event: string, raw: unknown) => {
					const payload = raw as InspectorOpenPayload;
					opened.push({ title: payload.title, body: payload.body });
					payload.claim({ update() {}, close() {}, closed: Promise.resolve() });
				},
			},
			sendMessage: vi.fn(),
		} as unknown as ExtensionAPI;
		const okCtx = { mode: "tui", hasUI: true, ui: { notify: vi.fn() } } as unknown as ExtensionContext;
		const handle = reportDiagnostic(claimPi, okCtx, "Loops", "loops stopped: boom", "error");
		expect(handle).toBeDefined();
		expect(opened).toEqual([{ title: "Loops", body: "loops stopped: boom" }]);
		expect(okCtx.ui.notify).not.toHaveBeenCalled();
		expect(stderr).not.toHaveBeenCalled();

		const brokenPi = { events: { emit: vi.fn() }, sendMessage: vi.fn() } as unknown as ExtensionAPI;
		const brokenCtx = {
			mode: "tui",
			hasUI: true,
			ui: {
				notify: () => {
					throw new Error("stale ui");
				},
			},
		} as unknown as ExtensionContext;
		expect(INSPECTOR_OPEN_EVENT).toBeTruthy();
		expect(reportDiagnostic(brokenPi, brokenCtx, "Loops", "loops stopped: boom")).toBeUndefined();
		expect(stderr).toHaveBeenCalledWith("loops stopped: boom\n");
	});

	it("reportDiagnostic falls back to stderr when reading ctx.mode throws on a stale context", () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const pi = { events: { emit: vi.fn() }, sendMessage: vi.fn() } as unknown as ExtensionAPI;
		const staleCtx = Object.defineProperty({ hasUI: true, ui: { notify: vi.fn() } }, "mode", {
			get() {
				throw new Error("session disposed");
			},
		}) as unknown as ExtensionContext;
		expect(reportDiagnostic(pi, staleCtx, "Loops", "loops stopped: stale")).toBeUndefined();
		expect(stderr).toHaveBeenCalledExactlyOnceWith("loops stopped: stale\n");
		expect(pi.sendMessage).not.toHaveBeenCalled();
	});
});
