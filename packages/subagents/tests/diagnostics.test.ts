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
} {
	const notify = vi.fn(notifyImpl ?? (() => {}));
	return { hasUI, ui: { notify }, notify };
}

describe("diagnostics", () => {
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

	it("routes through ctx.ui.notify for interactive sinks and stderr for headless sinks", () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const uiSink = makeSink(true);
		const headlessSink = makeSink(false);

		emitDiagnostic("interactive warning", { ctx: uiSink, level: "warning" });
		emitDiagnostic("interactive info", { ctx: uiSink, level: "info" });
		emitDiagnostic("headless warning", { ctx: headlessSink, level: "error" });

		expect(uiSink.notify.mock.calls).toEqual([
			["interactive warning", "warning"],
			["interactive info", "info"],
		]);
		expect(headlessSink.notify).not.toHaveBeenCalled();
		expect(stderr.mock.calls).toEqual([["[pi-subagents] headless warning\n"]]);
	});

	it("falls back to stderr when ctx.ui.notify throws", () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const broken = makeSink(true, () => {
			throw new Error("ctx is stale");
		});

		emitDiagnostic("stale notify fallback", { ctx: broken });

		expect(broken.notify).toHaveBeenCalledOnce();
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
		expect(uiSink.notify).toHaveBeenCalledWith("startup malformed settings", "warning");
		expect(stderr).not.toHaveBeenCalled();

		// Re-attaching the same owner updates its sink in place without duplicating entries.
		const replacement = makeSink(true);
		attachDiagnosticContext(owner, replacement);
		emitDiagnostic("after replace");
		expect(replacement.notify).toHaveBeenCalledWith("after replace", "warning");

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
		expect(uiSink.notify).toHaveBeenCalledWith("with both sinks", "warning");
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
		expect(fresh.notify).toHaveBeenCalledWith("after stale pruned", "warning");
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
