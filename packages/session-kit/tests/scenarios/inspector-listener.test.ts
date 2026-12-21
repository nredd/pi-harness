import type { ExtensionContext, ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { expect, it, vi } from "vitest";
import { register } from "../../src/inspector/index.ts";
import { INSPECTOR_OPEN_EVENT, type InspectorHandle } from "../../src/inspector-client.ts";

it("rejects invalid payloads and valid reports when no interactive TUI is bound", async () => {
	const host = createRecordingPi();
	register(host.pi);
	const claim = vi.fn();
	const report = { version: 1, title: "title", body: "body", claim };
	host.pi.events.emit(INSPECTOR_OPEN_EVENT, null);
	host.pi.events.emit(INSPECTOR_OPEN_EVENT, report);
	const ctx = { hasUI: true, mode: "rpc" } as unknown as ExtensionContext;
	await host.dispatch("session_start", {}, ctx);
	host.pi.events.emit(INSPECTOR_OPEN_EVENT, report);
	expect(claim).not.toHaveBeenCalled();
	expect(host.bus.errors).toEqual([]);
});

it("updates an unmounted report and honors close requested before mount", async () => {
	const host = createRecordingPi();
	const overlay = deferred<void>();
	let mount: Parameters<ExtensionUIContext["custom"]>[0] | undefined;
	const custom: ExtensionUIContext["custom"] = (factory) => {
		mount = factory;
		return overlay.promise as never;
	};
	const ctx = { hasUI: true, mode: "tui", ui: { custom } } as unknown as ExtensionContext;
	const copy = vi.fn(async () => {});
	register(host.pi, copy);
	await host.dispatch("session_start", {}, ctx);
	let handle: InspectorHandle | undefined;
	host.pi.events.emit(INSPECTOR_OPEN_EVENT, {
		version: 1,
		title: "original",
		body: "original body",
		claim: (value: InspectorHandle) => {
			handle = value;
		},
	});
	if (!handle || !mount) throw new Error("inspector was not claimed");
	handle.update({ title: "updated" });
	handle.update({ body: "new body", copyText: "specific copy" });
	handle.update({ body: "latest body" });
	handle.close();
	const done = vi.fn(() => overlay.resolve());
	const theme = { fg: (_color: string, text: string) => text } as Theme;
	const view = mount({ terminal: { rows: 12 }, requestRender: vi.fn() } as never, theme, {} as never, done);
	if (view instanceof Promise) throw new Error("unexpected asynchronous mount");
	expect(view.render(80).join("\n")).toContain("updated");
	expect(view.render(80).join("\n")).toContain("latest body");
	view.handleInput?.("y");
	expect(copy).toHaveBeenCalledExactlyOnceWith("specific copy");
	await handle.closed;
	expect(done).toHaveBeenCalledOnce();
	expect(host.bus.errors).toEqual([]);
});

it("releases the handle after the host rejects an overlay", async () => {
	const host = createRecordingPi();
	const custom = vi.fn(() => Promise.reject(new Error("overlay failed")));
	const ctx = { hasUI: true, mode: "tui", ui: { custom } } as unknown as ExtensionContext;
	register(host.pi, async () => {});
	await host.dispatch("session_start", {}, ctx);
	let handle: InspectorHandle | undefined;
	host.pi.events.emit(INSPECTOR_OPEN_EVENT, {
		version: 1,
		title: "title",
		body: "body",
		claim: (value: InspectorHandle) => {
			handle = value;
		},
	});
	if (!handle) throw new Error("inspector was not claimed");
	await handle.closed;
	expect(custom).toHaveBeenCalledOnce();
	expect(host.bus.errors).toEqual([]);
});
