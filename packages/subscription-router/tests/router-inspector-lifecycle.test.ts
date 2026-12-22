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

it("closes an owned legacy inspector before mounting a tabbed fallback", async () => {
	let resolveShared = () => {};
	const closeShared = vi.fn();
	const shared = {
		closed: new Promise<void>((resolve) => {
			resolveShared = resolve;
		}),
		close: closeShared,
		update: vi.fn(),
	};
	const emit = vi.fn((name: string, payload: { claim?: (handle: unknown) => void }) => {
		if (name.endsWith(":open")) payload.claim?.(shared);
	});
	const custom = vi.fn(() => {
		expect(closeShared).toHaveBeenCalledOnce();
		return Promise.resolve();
	});
	const ctx = { hasUI: true, mode: "tui", ui: { custom } } as unknown as ExtensionContext;
	const pi = { events: { emit } } as unknown as ExtensionAPI;
	const first = openRouterInspector(pi, ctx, { title: "First", body: "body" });
	expect(first).toBe(shared);
	const second = openRouterInspector(pi, ctx, {
		title: "Second",
		body: "body",
		tabs: [{ label: "One", body: "page" }],
	});
	resolveShared();
	await Promise.all([first?.closed, second?.closed]);
	expect(custom).toHaveBeenCalledOnce();
});

it.each([false, true])("handles a rejected shared handle after replacement=%s", async (replace) => {
	let rejectShared!: (error: Error) => void;
	let resolveLocal!: () => void;
	const shared = {
		closed: new Promise<void>((_resolve, reject) => {
			rejectShared = reject;
		}),
		close: vi.fn(),
		update: vi.fn(),
	};
	const pi = {
		events: {
			emit: (name: string, payload: { claim?: (handle: unknown) => void }) => {
				if (name.endsWith(":open")) payload.claim?.(shared);
			},
		},
	} as unknown as ExtensionAPI;
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: {
			custom: () =>
				new Promise<void>((resolve) => {
					resolveLocal = resolve;
				}),
		},
	} as unknown as ExtensionContext;
	const first = openRouterInspector(pi, ctx, { title: "First", body: "body" });
	const second = replace
		? openRouterInspector(pi, ctx, { title: "Second", body: "body", tabs: [{ label: "One", body: "page" }] })
		: undefined;
	rejectShared(new Error("closed"));
	await expect(first?.closed).rejects.toThrow("closed");
	if (second) {
		second.close();
		resolveLocal();
		await second.closed;
	}
});

it("does not send tabbed reports to a legacy inspector", async () => {
	const emit = vi.fn((name: string, payload: { claim?: (handle: unknown) => void }) => {
		if (name.endsWith(":open")) payload.claim?.({ closed: Promise.resolve(), close: vi.fn(), update: vi.fn() });
	});
	const custom = vi.fn(() => Promise.resolve());
	const ctx = { hasUI: true, mode: "tui", ui: { custom } } as unknown as ExtensionContext;
	const pi = { events: { emit } } as unknown as ExtensionAPI;
	const handle = openRouterInspector(pi, ctx, {
		title: "Report",
		body: "body",
		tabs: [{ label: "One", body: "page" }],
	});
	await handle?.closed;
	expect(emit.mock.calls.map(([name]) => name)).toEqual(["pi-harness:inspector:v1:tabs"]);
	expect(custom).toHaveBeenCalledOnce();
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
