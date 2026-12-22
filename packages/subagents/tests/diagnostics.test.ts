import { afterEach, describe, expect, it, vi } from "vitest";
import {
	attachDiagnosticContext,
	beginDiagnosticBuffering,
	type DiagnosticSink,
	detachDiagnosticContext,
	emitDiagnostic,
	resetDiagnostics,
} from "../src/diagnostics.ts";

function makeSink(
	hasUI: boolean,
	notifyImpl?: DiagnosticSink["ui"]["notify"],
): DiagnosticSink & {
	notify: ReturnType<typeof vi.fn>;
	setStatus: ReturnType<typeof vi.fn>;
	setWidget: ReturnType<typeof vi.fn>;
} {
	const notify = vi.fn(notifyImpl ?? (() => {}));
	const setStatus = vi.fn();
	const setWidget = vi.fn();
	return { hasUI, mode: "tui", ui: { notify, setStatus, setWidget }, notify, setStatus, setWidget };
}

describe("diagnostics", () => {
	it("supports standalone sinks with either public surface", () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		for (const ui of [
			{ notify: vi.fn(), setStatus: vi.fn() },
			{ notify: vi.fn(), setWidget: vi.fn() },
		]) {
			emitDiagnostic("single surface", { ctx: { hasUI: true, mode: "tui", ui }, dedupe: false });
		}
		expect(stderr).not.toHaveBeenCalled();
	});
	it("hands TUI diagnostics to the hub and falls back when the hub throws or declines", () => {
		const sink = makeSink(true);
		const owner = Symbol("hub");
		const events = { emit: vi.fn((_channel: string, value: unknown) => (value as { claim(): void }).claim()) };
		attachDiagnosticContext(owner, sink, events);
		emitDiagnostic("claimed");
		expect(sink.setWidget).not.toHaveBeenCalled();
		expect(events.emit).toHaveBeenCalledOnce();
		events.emit.mockImplementationOnce(() => {
			throw new Error("closed");
		});
		emitDiagnostic("failed hub");
		expect(sink.setWidget).toHaveBeenCalled();
		events.emit.mockImplementationOnce(() => {});
		emitDiagnostic("unclaimed");
		expect(sink.setWidget).toHaveBeenCalledTimes(2);
		detachDiagnosticContext(owner);
	});

	it("retains receipt delivery and uses stderr when its notify sink throws", () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const sink = makeSink(true, () => {
			throw new Error("disposed");
		});
		emitDiagnostic("receipt", { ctx: sink, legacy: true });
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

	it("routes interactive diagnostics to a status and widget and headless diagnostics to stderr", () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const uiSink = makeSink(true);
		const headlessSink = makeSink(false);

		emitDiagnostic("interactive warning", { ctx: uiSink, level: "warning" });
		emitDiagnostic("interactive info", { ctx: uiSink, level: "info" });
		emitDiagnostic("headless warning", { ctx: headlessSink, level: "error" });

		expect(uiSink.notify).not.toHaveBeenCalled();
		expect(uiSink.setStatus.mock.calls).toEqual([
			["diagnostics", "WARN: subagents"],
			["diagnostics", "INFO: subagents"],
		]);
		expect(uiSink.setWidget.mock.calls).toEqual([
			["diagnostics", ["[WARN] subagents: interactive warning"], { placement: "aboveEditor" }],
			["diagnostics", ["[INFO] subagents: interactive info"], { placement: "aboveEditor" }],
		]);
		expect(headlessSink.notify).not.toHaveBeenCalled();
		expect(stderr.mock.calls).toEqual([["[pi-subagents] headless warning\n"]]);
	});

	it("falls back to stderr when the TUI surface throws", () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const broken = makeSink(true);
		broken.setStatus.mockImplementation(() => {
			throw new Error("ctx is stale");
		});

		emitDiagnostic("stale notify fallback", { ctx: broken });

		expect(broken.setStatus).toHaveBeenCalledOnce();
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
		expect(uiSink.setWidget).toHaveBeenCalledWith("diagnostics", ["[WARN] subagents: startup malformed settings"], {
			placement: "aboveEditor",
		});
		expect(stderr).not.toHaveBeenCalled();

		// Re-attaching the same owner updates its sink in place without duplicating entries.
		const replacement = makeSink(true);
		attachDiagnosticContext(owner, replacement);
		emitDiagnostic("after replace");
		expect(replacement.setWidget).toHaveBeenCalledWith("diagnostics", ["[WARN] subagents: after replace"], {
			placement: "aboveEditor",
		});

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
		expect(uiSink.setWidget).toHaveBeenCalledWith("diagnostics", ["[WARN] subagents: with both sinks"], {
			placement: "aboveEditor",
		});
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
			ui: { notify: vi.fn() },
		};
		attachDiagnosticContext(Symbol("stale"), stale);
		beginDiagnosticBuffering();
		emitDiagnostic("after stale pruned");
		expect(stderr).not.toHaveBeenCalled();

		const fresh = makeSink(true);
		attachDiagnosticContext(Symbol("fresh"), fresh);
		expect(fresh.setWidget).toHaveBeenCalledWith("diagnostics", ["[WARN] subagents: after stale pruned"], {
			placement: "aboveEditor",
		});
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
