import type { ExtensionContext, ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { expect, it, vi } from "vitest";
import { register } from "../../src/inspector/index.ts";
import { INSPECTOR_OPEN_EVENT, INSPECTOR_TABS_EVENT, type InspectorHandle } from "../../src/inspector-client.ts";

it("advertises tabs only to valid probes in the interactive TUI", async () => {
	const host = createRecordingPi();
	register(host.pi, async () => {});
	const claim = vi.fn();
	host.pi.events.emit(INSPECTOR_TABS_EVENT, { claim });
	await host.dispatch("session_start", {}, { hasUI: true, mode: "rpc" } as ExtensionContext);
	host.pi.events.emit(INSPECTOR_TABS_EVENT, { claim });
	await host.dispatch("session_start", {}, { hasUI: true, mode: "tui" } as ExtensionContext);
	for (const payload of [null, "bad", {}, { claim: 1 }]) host.pi.events.emit(INSPECTOR_TABS_EVENT, payload);
	expect(claim).not.toHaveBeenCalled();
	host.pi.events.emit(INSPECTOR_TABS_EVENT, { claim });
	expect(claim).toHaveBeenCalledOnce();
});

it("validates tabbed reports and updates without replacing valid state with malformed tabs", async () => {
	const host = createRecordingPi();
	let finish = () => {};
	let view: { render(width: number): readonly string[] } | undefined;
	const custom: ExtensionUIContext["custom"] = (factory) =>
		new Promise<void>((resolve) => {
			finish = resolve;
			const theme = {
				fg: (_: string, text: string) => text,
				bg: (_: string, text: string) => text,
				bold: (text: string) => text,
			} as unknown as Theme;
			view = factory(
				{ terminal: { rows: 20 }, requestRender: vi.fn() } as never,
				theme,
				{} as never,
				(() => resolve()) as never,
			) as typeof view;
		}) as never;
	const ctx = { hasUI: true, mode: "tui", ui: { custom } } as unknown as ExtensionContext;
	register(host.pi, async () => {});
	await host.dispatch("session_start", {}, ctx);
	const claim = vi.fn();
	for (const tabs of [null, {}, [null], [{ label: 3, body: "body" }], [{ label: "bad", body: 3 }]]) {
		host.pi.events.emit(INSPECTOR_OPEN_EVENT, { version: 1, title: "Report", body: "all", tabs, claim });
	}
	expect(claim).not.toHaveBeenCalled();
	let handle: InspectorHandle | undefined;
	host.pi.events.emit(INSPECTOR_OPEN_EVENT, {
		version: 1,
		title: "Report",
		body: "all",
		tabs: [{ label: "One", body: "first" }],
		claim: (h: InspectorHandle) => {
			handle = h;
		},
	});
	if (!handle || !view) throw new Error("inspector not mounted");
	expect(view.render(40).join("\n")).toContain("first");
	for (const tabs of [null, {}, [null], [{ label: 3, body: "body" }], [{ label: "bad", body: 3 }]]) {
		handle.update({ tabs } as never);
	}
	expect(view.render(40).join("\n")).toContain("first");
	handle.update({ tabs: [{ label: "Two", body: "second" }] });
	expect(view.render(40).join("\n")).toContain("second");
	finish();
	await handle.closed;
});
