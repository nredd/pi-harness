import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { emitDiagnostic, formatDiagnosticLine } from "../src/diagnostics-client.ts";

const entry = { source: "session-kit", level: "warning" as const, message: "configuration failed" };

afterEach(() => vi.restoreAllMocks());

it("writes diagnostics to stderr without a UI or after disposal", () => {
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	const headless = { hasUI: false } as ExtensionContext;
	expect(emitDiagnostic(undefined, headless, entry)).toBe(false);
	expect(emitDiagnostic(undefined, undefined, entry)).toBe(false);
	expect(stderr.mock.calls.map(([text]) => text)).toEqual(["configuration failed\n", "configuration failed\n"]);
});

it("renders standalone warnings with recovery without a transcript notification", () => {
	const setStatus = vi.fn();
	const setWidget = vi.fn();
	const ctx = { hasUI: true, mode: "tui", ui: { setStatus, setWidget } } as unknown as ExtensionContext;
	expect(emitDiagnostic(undefined, ctx, { ...entry, recovery: "retry" })).toBe(true);
	expect(setStatus).toHaveBeenCalledWith("diagnostics", "WARN: session-kit");
	expect(setWidget).toHaveBeenCalledWith(
		"diagnostics",
		["[WARN] session-kit: configuration failed", "Recovery: retry"],
		{ placement: "aboveEditor" },
	);
	emitDiagnostic(undefined, ctx, { ...entry, source: "", recovery: "retry" });
	expect(setStatus).toHaveBeenLastCalledWith("diagnostics", "WARN: diagnostic");
	emitDiagnostic(undefined, ctx, { ...entry, recovery: "configuration failed" });
	expect(setWidget).toHaveBeenLastCalledWith("diagnostics", ["[WARN] [session-kit] configuration failed"], {
		placement: "aboveEditor",
	});
	expect(formatDiagnosticLine({ ...entry, source: "", recovery: "retry" })).toBe("configuration failed (retry)");
});

it("falls back to stderr when no standalone surface is available or when it throws", () => {
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	const empty = { hasUI: true, ui: {} } as unknown as ExtensionContext;
	emitDiagnostic(undefined, empty, entry);
	const broken = {
		hasUI: true,
		ui: {
			setStatus() {
				throw new Error("disposed");
			},
		},
	} as unknown as ExtensionContext;
	emitDiagnostic(undefined, broken, entry);
	expect(stderr).toHaveBeenCalledTimes(2);
});

it("renders when only one standalone surface is available", () => {
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	for (const ui of [{ setStatus: vi.fn() }, { setWidget: vi.fn() }]) {
		emitDiagnostic(undefined, { hasUI: true, ui } as unknown as ExtensionContext, entry);
	}
	expect(stderr).not.toHaveBeenCalled();
});

it("preserves the RPC notification message and severity", () => {
	const notify = vi.fn();
	const ctx = { hasUI: true, mode: "rpc", ui: { notify } } as unknown as ExtensionContext;
	expect(emitDiagnostic(undefined, ctx, entry)).toBe(false);
	expect(notify).toHaveBeenCalledWith("configuration failed", "warning");
});
