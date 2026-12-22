import { writeSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	attachDiagnosticContext,
	beginDiagnosticBuffering,
	type DiagnosticSink,
	detachDiagnosticContext,
	emitDiagnostic,
	resetDiagnostics,
} from "../src/diagnostics.ts";

vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()), writeSync: vi.fn() }));

function makeSink(hasUI: boolean, notifyImpl?: DiagnosticSink["ui"]["notify"]) {
	const notify = vi.fn(notifyImpl ?? (() => {}));
	const setWidget = vi.fn<DiagnosticSink["ui"]["setWidget"]>();
	return { hasUI, mode: "tui", ui: { notify, setWidget }, notify, setWidget };
}

describe("diagnostics", () => {
	it("keeps both diagnostics visible when a tool receives a distinct context object", () => {
		const sink = makeSink(true);
		const owner = Symbol("session");
		attachDiagnosticContext(owner, sink);
		emitDiagnostic("startup warning");
		emitDiagnostic("could not persist workflow script", { ctx: { ...sink } });
		const widgets = new Map(sink.setWidget.mock.calls);
		expect([...widgets.values()].flat()).toEqual([
			"[WARN] subagents: startup warning",
			"[WARN] subagents: could not persist workflow script",
		]);
	});

	it("notifies an RPC sink", () => {
		const sink = makeSink(true);
		emitDiagnostic("receipt", { ctx: { ...sink, mode: "rpc" } });
		expect(sink.notify).toHaveBeenCalledWith("receipt", "warning");
		expect(sink.setWidget).not.toHaveBeenCalled();
	});

	it("writes buffered diagnostics to stderr when the process exits unbound", () => {
		const before = process.listeners("exit");
		beginDiagnosticBuffering();
		emitDiagnostic("never bound");
		for (const flush of process.listeners("exit").filter((listener) => !before.includes(listener))) flush(0);
		expect(vi.mocked(writeSync).mock.calls).toEqual([[2, "[pi-subagents] never bound\n"]]);
	});

	it("uses stderr when an RPC notify sink throws", () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const sink = makeSink(true, () => {
			throw new Error("disposed");
		});
		emitDiagnostic("receipt", { ctx: { ...sink, mode: "rpc" } });
		expect(stderr).toHaveBeenCalledWith("[pi-subagents] receipt\n");
	});
	afterEach(() => {
		resetDiagnostics();
		vi.restoreAllMocks();
	});

	it("writes prefixed lines to stderr in standalone headless mode and strips duplicate prefix", () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

		expect(emitDiagnostic("first advisory")).toBe(true);
		expect(emitDiagnostic("[pi-subagents] second advisory")).toBe(true);

		expect(stderr.mock.calls).toEqual([["[pi-subagents] first advisory\n"], ["[pi-subagents] second advisory\n"]]);
	});

	it("deduplicates unchanged advisories by level and key unless dedupe is disabled", () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

		expect(emitDiagnostic("same message")).toBe(true);
		expect(emitDiagnostic("same message")).toBe(false);
		expect(emitDiagnostic("same message", { level: "info" })).toBe(true);
		expect(emitDiagnostic("same message", { dedupe: false })).toBe(true);
		expect(emitDiagnostic("variant a", { dedupeKey: "k" })).toBe(true);
		expect(emitDiagnostic("variant b", { dedupeKey: "k" })).toBe(false);

		expect(stderr).toHaveBeenCalledTimes(4);
	});

	it("routes interactive diagnostics to widgets and headless diagnostics to stderr", () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const uiSink = makeSink(true);
		const headlessSink = makeSink(false);

		emitDiagnostic("interactive warning", { ctx: uiSink, level: "warning" });
		emitDiagnostic("interactive info", { ctx: uiSink, level: "info" });
		emitDiagnostic("headless warning", { ctx: headlessSink, level: "error" });

		expect(uiSink.notify).not.toHaveBeenCalled();
		expect(uiSink.setWidget.mock.calls).toEqual([
			["subagents:diagnostic:1", ["[WARN] subagents: interactive warning"]],
			["subagents:diagnostic:2", ["[INFO] subagents: interactive info"]],
		]);
		expect(headlessSink.notify).not.toHaveBeenCalled();
		expect(stderr.mock.calls).toEqual([["[pi-subagents] headless warning\n"]]);
	});

	it("falls back to stderr when the TUI surface throws", () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const broken = makeSink(true);
		broken.setWidget.mockImplementation(() => {
			throw new Error("ctx is stale");
		});

		emitDiagnostic("stale notify fallback", { ctx: broken });

		expect(broken.setWidget).toHaveBeenCalledOnce();
		expect(broken.notify).not.toHaveBeenCalled();
		expect(stderr.mock.calls).toEqual([["[pi-subagents] stale notify fallback\n"]]);
	});

	it("buffers startup diagnostics until session_start attaches a context, then flushes to it", () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const owner = Symbol("root");
		const uiSink = makeSink(true);

		beginDiagnosticBuffering();
		emitDiagnostic("startup malformed settings");
		expect(stderr).not.toHaveBeenCalled();
		expect(uiSink.notify).not.toHaveBeenCalled();

		attachDiagnosticContext(owner, uiSink);
		expect(uiSink.setWidget).toHaveBeenCalledWith("subagents:diagnostic:1", [
			"[WARN] subagents: startup malformed settings",
		]);
		expect(stderr).not.toHaveBeenCalled();

		// Re-attaching the same owner updates its sink in place without duplicating entries.
		const replacement = makeSink(true);
		attachDiagnosticContext(owner, replacement);
		emitDiagnostic("after replace");
		expect(replacement.setWidget).toHaveBeenCalledWith("subagents:diagnostic:2", ["[WARN] subagents: after replace"]);

		detachDiagnosticContext(owner);
	});

	it("prefers an interactive sink over a headless sink and ignores unknown detach owners", () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const rootOwner = Symbol("root");
		const childOwner = Symbol("child");
		const uiSink = makeSink(true);
		const headlessSink = makeSink(false);

		attachDiagnosticContext(rootOwner, uiSink);
		// Starting buffering while a sink is already live must not clobber it.
		beginDiagnosticBuffering();
		attachDiagnosticContext(childOwner, headlessSink);

		emitDiagnostic("with both sinks");
		expect(uiSink.setWidget).toHaveBeenCalledWith("subagents:diagnostic:1", ["[WARN] subagents: with both sinks"]);
		expect(stderr).not.toHaveBeenCalled();

		detachDiagnosticContext(Symbol("unknown"));
		detachDiagnosticContext(rootOwner);

		emitDiagnostic("only headless remains");
		expect(stderr).toHaveBeenCalledWith("[pi-subagents] only headless remains\n");

		detachDiagnosticContext(childOwner);
	});

	it("prunes sinks whose hasUI getter throws stale-ctx and falls back cleanly", () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const stale: DiagnosticSink = {
			get hasUI(): boolean {
				throw new Error("ctx is stale");
			},
			ui: { notify: vi.fn(), setWidget: vi.fn() },
		};
		attachDiagnosticContext(Symbol("stale"), stale);
		beginDiagnosticBuffering();
		emitDiagnostic("after stale pruned");
		expect(stderr).not.toHaveBeenCalled();

		const fresh = makeSink(true);
		attachDiagnosticContext(Symbol("fresh"), fresh);
		expect(fresh.setWidget).toHaveBeenCalledWith("subagents:diagnostic:1", ["[WARN] subagents: after stale pruned"]);
		expect(stderr).not.toHaveBeenCalled();
	});

	it("flushes unattached buffered diagnostics to stderr on detach", () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const owner = Symbol("never-started");

		beginDiagnosticBuffering();
		emitDiagnostic("buffered before quit");
		expect(stderr).not.toHaveBeenCalled();

		detachDiagnosticContext(owner);
		expect(stderr.mock.calls).toEqual([["[pi-subagents] buffered before quit\n"]]);
	});
});
