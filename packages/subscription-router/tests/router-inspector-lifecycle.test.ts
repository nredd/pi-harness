import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { openRouterInspector } from "../src/router-inspector.ts";

it("replaces the previous standalone overlay and ignores stale handles", async () => {
	const callbacks: Array<() => void> = [];
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: {
			custom: (factory: (tui: unknown, theme: unknown, keys: unknown, finish: () => void) => unknown) =>
				new Promise<void>((resolve) => {
					const finish = vi.fn(resolve);
					callbacks.push(finish);
					factory(
						{ terminal: { rows: 10 }, requestRender: vi.fn() },
						{ fg: (_: string, text: string) => text },
						{},
						finish,
					);
				}),
		},
	} as unknown as ExtensionContext;
	const pi = { events: { emit: vi.fn() } } as unknown as ExtensionAPI;
	const first = openRouterInspector(pi, ctx, { title: "First", body: "body" });
	const second = openRouterInspector(pi, ctx, { title: "Second", body: "body" });
	expect(callbacks[0]).toHaveBeenCalledOnce();
	first?.update({ body: "stale" });
	first?.close();
	expect(callbacks[0]).toHaveBeenCalledOnce();
	second?.close();
	expect(callbacks[1]).toHaveBeenCalledOnce();
	await Promise.all([first?.closed, second?.closed]);
});

it.each(["close", "replace"])("ignores a mount rejection after %s", async (reason) => {
	const rejectors: Array<(error: Error) => void> = [];
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: { custom: () => new Promise<void>((_resolve, reject) => rejectors.push(reject)) },
	} as unknown as ExtensionContext;
	const pi = { events: { emit: vi.fn() } } as unknown as ExtensionAPI;
	const first = openRouterInspector(pi, ctx, { title: "First", body: "body" });
	const failure = vi.fn();
	first?.onFailure?.(failure);
	const second = reason === "replace" ? openRouterInspector(pi, ctx, { title: "Second", body: "body" }) : undefined;
	if (!second) first?.close();
	rejectors[0]?.(new Error("stale"));
	await first?.closed;
	expect(failure).not.toHaveBeenCalled();
	if (second) {
		second.close();
		rejectors[1]?.(new Error("cleanup"));
		await second.closed;
	}
});

it("clears a prior failure status when a retry mounts", async () => {
	const setStatus = vi.fn();
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: {
			setStatus,
			custom: (factory: (tui: unknown, theme: unknown, keys: unknown, finish: () => void) => unknown) => {
				factory(
					{ terminal: { rows: 10 }, requestRender: vi.fn() },
					{ fg: (_: string, text: string) => text },
					{},
					vi.fn(),
				);
				return Promise.resolve();
			},
		},
	} as unknown as ExtensionContext;
	const pi = { events: { emit: vi.fn() } } as unknown as ExtensionAPI;
	const handle = openRouterInspector(pi, ctx, { title: "Retry", body: "body" });
	await handle?.closed;
	expect(setStatus).toHaveBeenCalledWith("subscription-router-inspector", undefined);
});
