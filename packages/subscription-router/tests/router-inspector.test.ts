import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { openRouterInspector } from "../src/router-inspector.ts";

it("updates and closes a standalone view before mount", async () => {
	let mount!: (tui: unknown, theme: unknown, keys: unknown, finish: () => void) => unknown;
	const finish = vi.fn();
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: {
			custom: (factory: typeof mount) => {
				mount = factory;
				return Promise.resolve();
			},
		},
	} as unknown as ExtensionContext;
	const pi = { events: { emit: vi.fn() } } as unknown as ExtensionAPI;
	const handle = openRouterInspector(pi, ctx, { title: "Report", body: "before" });
	expect(handle).toBeDefined();
	handle?.update({ body: "after" });
	handle?.close();
	const requestRender = vi.fn();
	const view = mount({ terminal: { rows: 10 }, requestRender }, { fg: (_: string, text: string) => text }, {}, finish);
	expect(view).toBeDefined();
	await Promise.resolve();
	expect(finish).toHaveBeenCalledOnce();
	handle?.update({ body: "again" });
	handle?.close();
	expect(requestRender).toHaveBeenCalledOnce();
	expect(finish).toHaveBeenCalledTimes(2);
	await handle?.closed;
});

it("reports a standalone mount failure", async () => {
	let reject!: (reason: Error) => void;
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: {
			custom: () =>
				new Promise<void>((_, fail) => {
					reject = fail;
				}),
		},
	} as unknown as ExtensionContext;
	const pi = { events: { emit: vi.fn() } } as unknown as ExtensionAPI;
	const handle = openRouterInspector(pi, ctx, { title: "Report", body: "body", copyText: "copy" });
	const failure = vi.fn();
	handle?.onFailure?.(failure);
	reject(new Error("mount failed"));
	await handle?.closed;
	expect(failure).toHaveBeenCalledOnce();
});
