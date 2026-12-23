import type { ExtensionContext, ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { expect, it, vi } from "vitest";
import { inspectorCloseReason, register } from "../../src/inspector/index.ts";
import { INSPECTOR_OPEN_EVENT, type InspectorHandle, openInspector } from "../../src/inspector-client.ts";
import { report, reportDiagnostic } from "../../src/report.ts";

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

it.each([false, true])("opens the latest full report on mount failure (fallback rejects: %s)", async (rejectEditor) => {
	const host = createRecordingPi();
	let rejectOverlay!: (error: Error) => void;
	const custom = vi.fn(
		() =>
			new Promise<void>((_resolve, reject) => {
				rejectOverlay = reject;
			}),
	);
	const notify = vi.fn();
	const editor = vi.fn(() => (rejectEditor ? Promise.reject(new Error("stale UI")) : new Promise<undefined>(() => {})));
	const ctx = { hasUI: true, mode: "tui", ui: { custom, notify, editor } } as unknown as ExtensionContext;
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
	handle.update({ title: "latest title", body: "latest body", copyText: "line one\nline two" });
	rejectOverlay(new Error("overlay failed"));
	await handle.closed;
	expect(custom).toHaveBeenCalledOnce();
	expect(editor).toHaveBeenCalledExactlyOnceWith("latest title (inspector unavailable)", "line one\nline two");
	expect(notify).not.toHaveBeenCalled();
	expect(inspectorCloseReason(handle)).toBe("failed");
	expect(host.bus.errors).toEqual([]);
});

it.each([false, true])("keeps the old mount-failure sink outside TUI (has UI: %s)", async (hasUI) => {
	const host = createRecordingPi();
	let rejectOverlay!: (error: Error) => void;
	const custom = vi.fn(
		() =>
			new Promise<void>((_resolve, reject) => {
				rejectOverlay = reject;
			}),
	);
	const notify = vi.fn();
	const ctx = { hasUI: true, mode: "tui", ui: { custom, notify } } as unknown as ExtensionContext;
	register(host.pi, async () => {});
	await host.dispatch("session_start", {}, ctx);
	let handle: InspectorHandle | undefined;
	host.pi.events.emit(INSPECTOR_OPEN_EVENT, {
		version: 1,
		title: "only title",
		body: "",
		claim: (value: InspectorHandle) => {
			handle = value;
		},
	});
	if (!handle) throw new Error("inspector was not claimed");
	Object.assign(ctx, { mode: "rpc", hasUI });
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	try {
		rejectOverlay(new Error("overlay failed"));
		await handle.closed;
		if (hasUI) {
			expect(notify).toHaveBeenCalledExactlyOnceWith("only title", "info");
			expect(stderr).not.toHaveBeenCalled();
		} else {
			expect(notify).not.toHaveBeenCalled();
			expect(stderr).toHaveBeenCalledExactlyOnceWith("only title\n");
		}
		expect(inspectorCloseReason(handle)).toBe("failed");
	} finally {
		stderr.mockRestore();
	}
});

it("reopening after pre-mount close() opens a fresh overlay without closing it", async () => {
	const host = createRecordingPi();
	const overlays: ReturnType<typeof deferred<void>>[] = [];
	const mounts: Parameters<ExtensionUIContext["custom"]>[0][] = [];
	const custom: ExtensionUIContext["custom"] = (factory) => {
		const d = deferred<void>();
		overlays.push(d);
		mounts.push(factory);
		return d.promise as never;
	};
	const ctx = { hasUI: true, mode: "tui", ui: { custom } } as unknown as ExtensionContext;
	register(host.pi, async () => {});
	await host.dispatch("session_start", {}, ctx);
	let first: InspectorHandle | undefined;
	host.pi.events.emit(INSPECTOR_OPEN_EVENT, {
		version: 1,
		title: "first",
		body: "first body",
		claim: (value: InspectorHandle) => {
			first = value;
		},
	});
	if (!first) throw new Error("first inspector was not claimed");
	first.close();
	let second: InspectorHandle | undefined;
	host.pi.events.emit(INSPECTOR_OPEN_EVENT, {
		version: 1,
		title: "second",
		body: "second body",
		claim: (value: InspectorHandle) => {
			second = value;
		},
	});
	if (!second) throw new Error("second inspector was not claimed");
	expect(mounts).toHaveLength(2);
	let secondClosed = false;
	void second.closed.then(() => {
		secondClosed = true;
	});
	const theme = { fg: (_color: string, text: string) => text } as Theme;
	const done1 = vi.fn(() => overlays[0]?.resolve());
	const done2 = vi.fn(() => overlays[1]?.resolve());
	mounts[0]?.({ terminal: { rows: 12 }, requestRender: vi.fn() } as never, theme, {} as never, done1);
	const view2 = mounts[1]?.({ terminal: { rows: 12 }, requestRender: vi.fn() } as never, theme, {} as never, done2);
	if (!view2 || view2 instanceof Promise) throw new Error("unexpected mount2");
	await first.closed;
	await Promise.resolve();
	expect(done1).toHaveBeenCalledOnce();
	expect(done2).not.toHaveBeenCalled();
	expect(secondClosed).toBe(false);
	expect(view2.render(80).join("\n")).toContain("second body");
	second.close();
	await second.closed;
	expect(done2).toHaveBeenCalledOnce();
	expect(host.bus.errors).toEqual([]);
});

it("synchronous reopen after Esc/q onClose keeps the new overlay open", async () => {
	const host = createRecordingPi();
	const overlays: ReturnType<typeof deferred<void>>[] = [];
	const dones: ReturnType<typeof vi.fn>[] = [];
	const views: { handleInput?: (data: string) => void; render: (w: number) => readonly string[] }[] = [];
	const theme = { fg: (_color: string, text: string) => text } as Theme;
	const custom: ExtensionUIContext["custom"] = (factory) => {
		const d = deferred<void>();
		overlays.push(d);
		const done = vi.fn(() => d.resolve());
		dones.push(done);
		const view = factory({ terminal: { rows: 12 }, requestRender: vi.fn() } as never, theme, {} as never, done);
		if (view instanceof Promise) throw new Error("unexpected async mount");
		views.push(view);
		return d.promise as never;
	};
	const ctx = { hasUI: true, mode: "tui", ui: { custom } } as unknown as ExtensionContext;
	register(host.pi, async () => {});
	await host.dispatch("session_start", {}, ctx);
	let first: InspectorHandle | undefined;
	host.pi.events.emit(INSPECTOR_OPEN_EVENT, {
		version: 1,
		title: "first",
		body: "first body",
		claim: (value: InspectorHandle) => {
			first = value;
		},
	});
	if (!first) throw new Error("first inspector was not claimed");
	// Press 'q' to trigger onClose, then synchronously reopen before custom()'s .finally() runs.
	views[0]?.handleInput?.("q");
	let second: InspectorHandle | undefined;
	host.pi.events.emit(INSPECTOR_OPEN_EVENT, {
		version: 1,
		title: "second",
		body: "second body",
		claim: (value: InspectorHandle) => {
			second = value;
		},
	});
	if (!second) throw new Error("second inspector was not claimed");
	let secondClosed = false;
	void second.closed.then(() => {
		secondClosed = true;
	});
	await first.closed;
	await Promise.resolve();
	expect(views).toHaveLength(2);
	expect(secondClosed).toBe(false);
	expect(dones[1]).not.toHaveBeenCalled();
	second.close();
	await second.closed;
	expect(dones[1]).toHaveBeenCalledOnce();
});

it("closes a late-mounting overlay when session_shutdown fires before mount", async () => {
	const host = createRecordingPi();
	const overlay = deferred<void>();
	let mount: Parameters<ExtensionUIContext["custom"]>[0] | undefined;
	const custom: ExtensionUIContext["custom"] = (factory) => {
		mount = factory;
		return overlay.promise as never;
	};
	const ctx = { hasUI: true, mode: "tui", ui: { custom } } as unknown as ExtensionContext;
	register(host.pi, async () => {});
	await host.dispatch("session_start", {}, ctx);
	let handle: InspectorHandle | undefined;
	host.pi.events.emit(INSPECTOR_OPEN_EVENT, {
		version: 1,
		title: "late",
		body: "late body",
		claim: (value: InspectorHandle) => {
			handle = value;
		},
	});
	if (!handle || !mount) throw new Error("inspector was not claimed");
	await host.dispatch("session_shutdown", {}, ctx);
	const done = vi.fn(() => overlay.resolve());
	const theme = { fg: (_color: string, text: string) => text } as Theme;
	mount({ terminal: { rows: 12 }, requestRender: vi.fn() } as never, theme, {} as never, done);
	await Promise.resolve();
	await handle.closed;
	expect(inspectorCloseReason(handle)).toBe("shutdown");
	expect(done).toHaveBeenCalledOnce();
	expect(host.bus.errors).toEqual([]);
});

it("distinguishes dismissed, closed and replaced close reasons", async () => {
	const host = createRecordingPi();
	const overlays: ReturnType<typeof deferred<void>>[] = [];
	const views: { handleInput?: (key: string) => void }[] = [];
	const custom: ExtensionUIContext["custom"] = (factory) => {
		const gate = deferred<void>();
		overlays.push(gate);
		const theme = { fg: (_color: string, text: string) => text } as Theme;
		const view = factory({ terminal: { rows: 12 }, requestRender: vi.fn() } as never, theme, {} as never, () =>
			gate.resolve(),
		);
		views.push(view as { handleInput?: (key: string) => void });
		return gate.promise as never;
	};
	const ctx = { hasUI: true, mode: "tui", ui: { custom } } as unknown as ExtensionContext;
	register(host.pi, async () => {});
	await host.dispatch("session_start", {}, ctx);

	const openOne = (title: string): InspectorHandle => {
		let handle: InspectorHandle | undefined;
		host.pi.events.emit(INSPECTOR_OPEN_EVENT, {
			version: 1,
			title,
			body: title,
			claim: (value: InspectorHandle) => {
				handle = value;
			},
		});
		if (!handle) throw new Error("not claimed");
		return handle;
	};

	const first = openOne("first");
	expect(inspectorCloseReason(first)).toBeUndefined();
	const second = openOne("second");
	await first.closed;
	expect(inspectorCloseReason(first)).toBe("replaced");
	expect(inspectorCloseReason(second)).toBeUndefined();
	views[0]?.handleInput?.("q");
	await second.closed;
	expect(inspectorCloseReason(second)).toBe("dismissed");

	const third = openOne("third");
	third.close();
	await third.closed;
	expect(inspectorCloseReason(third)).toBe("closed");

	const fourth = openOne("fourth");
	overlays.at(-1)?.resolve();
	await fourth.closed;
	expect(inspectorCloseReason(fourth)).toBe("closed");
});

it.each([false, true])(
	"opens the report outside chat on mount failure (fallback rejects: %s)",
	async (rejectEditor) => {
		const host = createRecordingPi();
		register(host.pi);
		const notify = vi.fn();
		const editor = vi.fn(async () => {
			if (rejectEditor) throw new Error("stale UI");
		});
		let rejectOverlay!: (error: Error) => void;
		const ctx = {
			hasUI: true,
			mode: "tui",
			ui: {
				notify,
				editor,
				custom: vi.fn(
					() =>
						new Promise<undefined>((_resolve, reject) => {
							rejectOverlay = reject;
						}),
				),
			} as unknown as ExtensionUIContext,
		} as unknown as ExtensionContext;
		await host.dispatch("session_start", {}, ctx);

		const handle = report(host.pi, ctx, "Problems", "first\nsecond", "error", {
			fallback: [
				["first", "error"],
				["second", "warning"],
			],
		});
		if (!handle) throw new Error("expected inspector claim");
		expect(notify).not.toHaveBeenCalled();

		rejectOverlay(new Error("overlay failed"));
		await handle.closed;
		expect(notify).not.toHaveBeenCalled();
		expect(editor.mock.calls).toEqual([["Problems (inspector unavailable)", "first\nsecond"]]);
		expect(inspectorCloseReason(handle)).toBe("failed");
	},
);

it("replays reportDiagnostic fallback with original severity and falls back to stderr if notify throws", async () => {
	const host = createRecordingPi();
	register(host.pi);
	const notify = vi.fn();
	let rejectOverlay!: (error: Error) => void;
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: {
			notify,
			custom: vi.fn(
				() =>
					new Promise<undefined>((_resolve, reject) => {
						rejectOverlay = reject;
					}),
			),
		} as unknown as ExtensionUIContext,
	} as unknown as ExtensionContext;
	await host.dispatch("session_start", {}, ctx);

	const first = reportDiagnostic(host.pi, ctx, "Loops", "loop crashed", "error");
	expect(first).toBeDefined();
	rejectOverlay(new Error("overlay failed"));
	await first?.closed;
	expect(notify.mock.calls).toEqual([["loop crashed", "error"]]);

	notify.mockImplementation(() => {
		throw new Error("stale ui");
	});
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	try {
		const second = reportDiagnostic(host.pi, ctx, "Loops", "second crash", "warning");
		expect(second).toBeDefined();
		rejectOverlay(new Error("overlay failed"));
		await second?.closed;
		expect(stderr).toHaveBeenCalledExactlyOnceWith("second crash\n");
	} finally {
		stderr.mockRestore();
	}
});

it("keeps replacement and shutdown terminal when the overlay later rejects", async () => {
	const host = createRecordingPi();
	register(host.pi);
	const notify = vi.fn();
	let rejectOverlay!: (error: Error) => void;
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: {
			notify,
			custom: vi.fn(
				() =>
					new Promise<undefined>((_resolve, reject) => {
						rejectOverlay = reject;
					}),
			),
		} as unknown as ExtensionUIContext,
	} as unknown as ExtensionContext;
	await host.dispatch("session_start", {}, ctx);

	// Replacement: first handle stays terminal; only the active replacement replays its fallback.
	const first = report(host.pi, ctx, "First", "first body", "error");
	const second = report(host.pi, ctx, "Second", "second body", "warning");
	if (!first || !second) throw new Error("expected inspector claims");
	await first.closed;
	expect(inspectorCloseReason(first)).toBe("replaced");
	rejectOverlay(new Error("overlay failed"));
	await second.closed;
	expect(inspectorCloseReason(second)).toBe("failed");
	expect(notify.mock.calls).toEqual([["second body", "warning"]]);

	// Shutdown: terminal even if the pending overlay promise later rejects.
	notify.mockClear();
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	try {
		const third = report(host.pi, ctx, "Third", "third body", "error");
		if (!third) throw new Error("expected inspector claim");
		await host.dispatch("session_shutdown", {}, ctx);
		rejectOverlay(new Error("overlay failed after shutdown"));
		await third.closed;
		expect(inspectorCloseReason(third)).toBe("shutdown");
		expect(notify).not.toHaveBeenCalled();
		expect(stderr).not.toHaveBeenCalled();
	} finally {
		stderr.mockRestore();
	}
});

it("exposes handle.onFailure for external producers: fires only on mount failure, never on dismiss/close/replace/shutdown", async () => {
	const host = createRecordingPi();
	register(host.pi);
	const notify = vi.fn();
	let rejectOverlay!: (error: Error) => void;
	let resolveOverlay!: () => void;
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: {
			notify,
			custom: vi.fn(
				() =>
					new Promise<undefined>((resolve, reject) => {
						resolveOverlay = () => resolve(undefined);
						rejectOverlay = reject;
					}),
			),
		} as unknown as ExtensionUIContext,
	} as unknown as ExtensionContext;
	await host.dispatch("session_start", {}, ctx);

	// Mount failure invokes onFailure once and suppresses the generic listener fallback.
	const onFail = vi.fn();
	const failing = openInspector(host.pi, ctx, { title: "Router refresh", body: "Refreshing usage..." });
	if (!failing) throw new Error("expected inspector claim");
	failing.onFailure?.(onFail);
	rejectOverlay(new Error("mount boom"));
	await failing.closed;
	expect(onFail).toHaveBeenCalledTimes(1);
	expect(notify).not.toHaveBeenCalled();

	// Registering onFailure on an already-closed handle is a no-op.
	const lateOnFail = vi.fn();
	failing.onFailure?.(lateOnFail);
	expect(lateOnFail).not.toHaveBeenCalled();

	// Dismissal never invokes onFailure.
	const onDismiss = vi.fn();
	const dismissed = openInspector(host.pi, ctx, { title: "Dismiss", body: "body" });
	if (!dismissed) throw new Error("expected inspector claim");
	dismissed.onFailure?.(onDismiss);
	resolveOverlay();
	await dismissed.closed;
	expect(onDismiss).not.toHaveBeenCalled();

	// Replacement clears the superseded handle's onFailure and routes failure to the replacement handle only.
	const onSuperseded = vi.fn();
	const onReplacement = vi.fn();
	const first = openInspector(host.pi, ctx, { title: "First", body: "one" });
	if (!first) throw new Error("expected inspector claim");
	first.onFailure?.(onSuperseded);
	const second = openInspector(host.pi, ctx, { title: "Second", body: "two" });
	if (!second) throw new Error("expected inspector claim");
	first.onFailure?.(vi.fn()); // superseded handle's onFailure is a no-op
	second.onFailure?.(onReplacement);
	await first.closed;
	rejectOverlay(new Error("mount boom 2"));
	await second.closed;
	expect(onSuperseded).not.toHaveBeenCalled();
	expect(onReplacement).toHaveBeenCalledTimes(1);
	expect(notify).not.toHaveBeenCalled();

	// Programmatic close() and session_shutdown never invoke onFailure.
	const onClosed = vi.fn();
	const closedHandle = openInspector(host.pi, ctx, { title: "Close", body: "body" });
	if (!closedHandle) throw new Error("expected inspector claim");
	closedHandle.onFailure?.(onClosed);
	closedHandle.close();
	rejectOverlay(new Error("after close"));
	await closedHandle.closed;
	expect(onClosed).not.toHaveBeenCalled();

	const onShutdown = vi.fn();
	const shutdownHandle = openInspector(host.pi, ctx, { title: "Shutdown", body: "body" });
	if (!shutdownHandle) throw new Error("expected inspector claim");
	shutdownHandle.onFailure?.(onShutdown);
	await host.dispatch("session_shutdown", {}, ctx);
	rejectOverlay(new Error("after shutdown"));
	await shutdownHandle.closed;
	expect(onShutdown).not.toHaveBeenCalled();
});

it("isolates a throwing failure callback and finalizes the handle", async () => {
	const host = createRecordingPi();
	register(host.pi);
	let rejectOverlay!: (error: Error) => void;
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: {
			notify: vi.fn(),
			custom: vi.fn(
				() =>
					new Promise<undefined>((_resolve, reject) => {
						rejectOverlay = reject;
					}),
			),
		} as unknown as ExtensionUIContext,
	} as unknown as ExtensionContext;
	await host.dispatch("session_start", {}, ctx);
	const failing = openInspector(host.pi, ctx, { title: "first", body: "body" });
	if (!failing) throw new Error("expected inspector claim");
	failing.onFailure?.(() => {
		throw new Error("stale sink");
	});
	rejectOverlay(new Error("mount boom"));
	await failing.closed;
	expect(inspectorCloseReason(failing)).toBe("failed");
	await new Promise((resolve) => setTimeout(resolve, 0));
});

it("finalizes when the fallback editor rejects", async () => {
	const host = createRecordingPi();
	register(host.pi);
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: {
			editor: vi.fn(async () => {
				throw new Error("stale sink");
			}),
			custom: vi.fn(async () => {
				throw new Error("mount failed");
			}),
		} as unknown as ExtensionUIContext,
	} as unknown as ExtensionContext;
	await host.dispatch("session_start", {}, ctx);
	const handle = openInspector(host.pi, ctx, { title: "failure", body: "body" });
	if (!handle) throw new Error("expected inspector claim");
	await handle.closed;
	expect(inspectorCloseReason(handle)).toBe("failed");
	await new Promise((resolve) => setTimeout(resolve, 0));
});

it("mounts a report opened by onFailure", async () => {
	const host = createRecordingPi();
	register(host.pi);
	const rejects: Array<(error: Error) => void> = [];
	const custom = vi.fn(
		() =>
			new Promise<undefined>((_resolve, reject) => {
				rejects.push(reject);
			}),
	);
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: { notify: vi.fn(), custom } as unknown as ExtensionUIContext,
	} as unknown as ExtensionContext;
	await host.dispatch("session_start", {}, ctx);
	const failing = openInspector(host.pi, ctx, { title: "first", body: "body" });
	if (!failing) throw new Error("expected inspector claim");
	let fallback: InspectorHandle | undefined;
	failing.onFailure?.(() => {
		fallback = openInspector(host.pi, ctx, { title: "fallback", body: "body" });
	});
	rejects[0]?.(new Error("mount boom"));
	await failing.closed;
	expect(inspectorCloseReason(failing)).toBe("failed");
	expect(fallback).toBeDefined();
	expect(custom).toHaveBeenCalledTimes(2);
	// The fallback stays open and owns the overlay until it is closed.
	const settled = vi.fn();
	void fallback?.closed.then(settled);
	await Promise.resolve();
	expect(settled).not.toHaveBeenCalled();
	expect(fallback && inspectorCloseReason(fallback)).toBeUndefined();
});
