import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { afterEach, expect, it, vi } from "vitest";
import { STEPS_CHANGED_EVENT } from "../../../subagents/src/events.ts";
import { loadExtension } from "../../../subagents/tests/host/support.ts";
import type { ContextReport } from "../../src/context/report.ts";
import { type ContextViewSource, openContextView } from "../../src/context/view.ts";
import { register as registerInspector } from "../../src/inspector/index.ts";
import { report as showReport } from "../../src/report.ts";

const initial: ContextReport = {
	version: 1,
	source: "live",
	model: "demo/model",
	window: 1_000_000,
	compaction: { by: "session-kit", tokens: 367_000 },
	used: 147_000,
	exact: true,
	unexplained: 0,
	rows: [{ category: "results", tokens: 147_000, count: 30 }],
	sources: Array.from({ length: 30 }, (_, i) => ({
		category: "results",
		name: `tool-${String(i + 1).padStart(2, "0")}`,
		tokens: 4_900,
		count: 1,
	})),
	largest: [],
};

let host: InteractiveHarness;
const releases: (() => void)[] = [];
afterEach(async () => {
	for (const release of releases.splice(0)) release();
	await host?.dispose();
});

async function start({ columns = 100, rows = 26, fleet = false } = {}) {
	let reading = initial;
	const listeners = new Set<(report: ContextReport) => void>();
	let latest: ((report: ContextReport) => void) | undefined;
	const source: ContextViewSource = {
		getReport: () => reading,
		subscribe(listener) {
			latest = listener;
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
	};
	let current: { api: ExtensionAPI; ctx: ExtensionContext } | undefined;
	host = await createInteractiveHarness({
		allowNewSession: true,
		columns,
		rows,
		extensionFactories: [
			...(fleet ? [await loadExtension("subagents")] : []),
			registerInspector,
			(api) => {
				api.on("session_start", (_event, ctx) => {
					current = { api, ctx };
				});
				api.registerCommand("context", {
					async handler(_args, ctx) {
						if (!(await openContextView(api, ctx, source)))
							showReport(api, ctx, "Context", "Plain context\n147k of 367k");
					},
				});
				api.registerCommand("replace-fixture", {
					async handler(_args, ctx) {
						await ctx.newSession();
					},
				});
			},
		],
	});
	return {
		get binding() {
			if (!current) throw new Error("Missing session context");
			return current;
		},
		open() {
			const { api, ctx } = this.binding;
			return openContextView(api, ctx, source);
		},
		publish(next: ContextReport) {
			reading = next;
			for (const listener of listeners) listener(reading);
		},
		notifyLate() {
			latest?.(reading);
		},
		source,
		listeners,
	};
}

const screen = () => host.viewport().join("\n");
async function press(...keys: string[]) {
	for (const key of keys) host.input(key);
	await host.settle();
}

it("takes the real terminal keys without losing the editor draft or aborting a held turn", async () => {
	const view = await start();
	const started = deferred<void>();
	const held = deferred<void>();
	releases.push(held.resolve);
	host.harness.setResponses([
		async () => {
			started.resolve();
			await held.promise;
			return fauxAssistantMessage("still working above the prompt");
		},
	]);
	const turn = host.harness.session.prompt("hold the turn");
	await started.promise;
	const ui = host.harness.session.extensionRunner.getUIContext();
	await press("/context", "\r");
	expect(screen()).toContain("147k of 367k");
	expect(screen()).toContain("Tab Sources");
	await press("\t");
	expect(screen()).toContain("tool-01");
	await press("\x1b[B");
	expect(screen()).not.toContain("Tool results\n");
	await press("j");
	expect(screen()).not.toContain("tool-01");
	await press("k");
	expect(screen()).toContain("tool-01");
	await press("\x1b[A");
	expect(screen()).toContain("Tool results\n");
	await press("\x1b[6~");
	expect(screen()).not.toContain("tool-01");
	await press("\x1b[5~");
	expect(screen()).toContain("tool-01");
	await press("\x1b[F");
	expect(screen()).toContain("tool-30");
	await press("\x1b[H");
	expect(screen()).toContain("tool-01");
	await press("G");
	expect(screen()).toContain("tool-30");
	await press("g");
	expect(screen()).toContain("tool-01");
	await press("\t");
	expect(screen()).not.toContain("tool-01");
	view.publish({ ...initial, used: 208_000, unexplained: 61_000 });
	await host.settle();
	expect(screen()).toContain("208k of 367k");
	await press("\x1b");
	expect(screen()).not.toContain("208k of 367k");
	expect(host.harness.session.isStreaming).toBe(true);
	expect(view.listeners.size).toBe(0);
	await press("draft");
	expect(await view.open()).toBe(true);
	await press("x", "q", "!");
	expect(ui.getEditorText()).toBe("draft!");
	expect(host.harness.session.isStreaming).toBe(true);
	held.resolve();
	await turn;
	await host.settle();
	expect(screen()).toContain("still working above the prompt");
	// The system prompt names the folder, which can hold any of these words.
	const entries = host.harness.sessionManager.getEntries();
	const saved = entries.filter((entry) => entry.type !== "message" || entry.message.role !== "system");
	expect(JSON.stringify(saved)).not.toMatch(/147k|208k|tool-01|\/context/);
});

it("leaves Fleet's empty-editor Down key alone only while the report has focus", async () => {
	const view = await start({ fleet: true });
	view.binding.api.events.emit(STEPS_CHANGED_EVENT, {
		version: 1,
		sessionId: host.harness.session.sessionId,
		updatedAt: 1,
		steps: [{ title: "One step", status: "pending" }],
	});
	await host.settle();
	await press("\x1b[B");
	expect(screen()).toContain("↑↓ select");
	await press("\x1b[A");
	expect(await view.open()).toBe(true);
	await press("\t", "\x1b[B", "j");
	expect(screen()).toContain("tool-02");
	expect(screen()).not.toContain("tool-01");
	expect(screen()).not.toContain("↑↓ select");
	await press("q", "\x1b[B");
	expect(screen()).toContain("↑↓ select");
});

it("dismounts on a real reload, new session, and quit, with no stale listeners", async () => {
	const view = await start();
	expect(await view.open()).toBe(true);
	await host.harness.session.reload({});
	await host.settle();
	expect(view.listeners.size).toBe(0);
	expect(screen()).not.toContain("147k of 367k");
	expect(await view.open()).toBe(true);
	await host.harness.session.prompt("/replace-fixture");
	await host.settle();
	expect(view.listeners.size).toBe(0);
	expect(screen()).not.toContain("147k of 367k");
	expect(await view.open()).toBe(true);
	await host.dispose();
	expect(view.listeners.size).toBe(0);
});

it("replaces rather than stacks a live view and dismounts on resume", async () => {
	const view = await start();
	expect(await view.open()).toBe(true);
	expect(await view.open()).toBe(true);
	expect(view.listeners.size).toBe(1);
	await host.harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "resume" });
	await host.settle();
	expect(view.listeners.size).toBe(0);
	const render = vi.spyOn(host.tui, "requestRender");
	view.notifyLate();
	expect(render).not.toHaveBeenCalled();
	expect(screen()).not.toContain("147k of 367k");
});

it("uses letters without color, keeps the narrow hints, and leaves non-TUI modes unclaimed", async () => {
	const view = await start({ columns: 40 });
	const { api, ctx } = view.binding;
	expect(await openContextView(api, { ...ctx, mode: "rpc" }, view.source)).toBe(false);
	expect(await openContextView(api, { ...ctx, hasUI: false }, view.source)).toBe(false);
	vi.stubEnv("NO_COLOR", "1");
	try {
		expect(await view.open()).toBe(true);
		host.tui.invalidate();
		await host.settle();
		expect(screen()).toContain("RRRRRRRR");
		expect(screen()).toContain("R Tool results");
		expect(screen()).toContain("Tab Sources Esc/q");
		await press("\t");
		expect(screen()).toContain("Tab Overview Esc/q");
		expect(host.wrappedRows()).toEqual([]);
	} finally {
		vi.unstubAllEnvs();
	}
});

it("falls back to the existing inspector when stock Pi rejects the view", async () => {
	const view = await start();
	const ui = view.binding.ctx.ui;
	vi.spyOn(ui, "custom").mockRejectedValueOnce(new Error("overlay unavailable"));
	await host.submit("/context");
	expect(screen()).toContain("Plain context");
	expect(screen()).not.toContain("Tab Sources");
	expect(view.listeners.size).toBe(0);
	await press("q");
	expect(screen()).not.toContain("Plain context");
});
