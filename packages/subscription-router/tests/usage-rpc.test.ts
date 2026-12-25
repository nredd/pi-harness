import { EventEmitter } from "node:events";
import { type ExtensionCommandContext, type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ConfigResult, loadConfig, type Profile } from "../src/config.ts";
import { AllowanceCooldown, PROVIDER_DENIED, ProviderDenialLatch } from "../src/exhaustion.ts";
import subscriptionRouter, { createSubscriptionRouter } from "../src/index.ts";
import { isoSeconds } from "../src/router.ts";
import { UsageService, type UsageSnapshot } from "../src/usage.ts";
import { COLLECTING, COLLECTING_TIERS, optedIn } from "./fixtures/consumer-collectors.ts";

vi.mock("../src/config.ts", async (original) => ({
	...(await original<typeof import("../src/config.ts")>()),
	loadConfig: vi.fn(async () => ({ ok: true, profiles: [] })),
}));

const SHARED_KEY = Symbol.for("pi-subscription-router.shared");
const host = globalThis as typeof globalThis & { [SHARED_KEY]?: unknown };
const MINUTE = 60_000;
const T0 = 1_700_000_000_000;
const _EXHAUSTED_RESET = T0 + MINUTE;

/** Exercise the registered event-bus RPC with the real cache and injected transport. */
async function harness(startSession = true, profiles: Profile[] = [], config: ConfigResult = { ok: true, profiles }) {
	// These tests exercise readings, so every configured profile consents to the built-in collectors.
	vi.mocked(loadConfig).mockResolvedValue(
		config.ok ? { ...config, tierCollectors: COLLECTING_TIERS, profiles: config.profiles.map(optedIn) } : config,
	);
	let now = T0;
	let elapsed = 0;
	let fail = false;
	const fetch = vi.fn(async (url: string) => {
		const body = url.includes("anthropic")
			? { five_hour: { utilization: 24 }, seven_day: { utilization: 42 } }
			: { rate_limit: { primary_window: { used_percent: 18 }, secondary_window: { used_percent: 37 } } };
		return new Response(JSON.stringify(body), { status: fail ? 429 : 200 });
	});
	const usage = new UsageService({
		fetch,
		now: () => now,
		monotonicNow: () => elapsed,
		getAccessToken: async () => "fake-token",
	});
	const tracker = new ProviderDenialLatch();
	host[SHARED_KEY] = { usage, tracker };
	const events = new EventEmitter();
	const recording = createRecordingPi({
		overrides: {
			registerVirtualModel: vi.fn(),
			events: {
				on: (name, handler) => {
					events.on(name, handler);
					return () => {
						events.off(name, handler);
					};
				},
				emit: (name, data) => {
					events.emit(name, data);
				},
			},
		},
	});
	const { pi } = recording;
	const handlers = {
		get: (event: string) => recording.handlers.get(event)?.[0],
	};
	await subscriptionRouter(pi);
	if (startSession) {
		// No relevant models: session warm-up must not hide RPC-triggered reads.
		handlers.get("session_start")?.({}, { scopedModels: [], ui: { notify: vi.fn() } } as unknown as ExtensionContext);
	}
	let nextId = 0;
	const rpc = (params: Record<string, unknown> = {}) =>
		new Promise<{ success: boolean; data: { snapshots: UsageSnapshot[] }; error?: string }>((resolve) => {
			const requestId = String(++nextId);
			events.once(`router:rpc:usage:reply:${requestId}`, resolve);
			events.emit("router:rpc:usage", { ...params, requestId });
		});
	/** Send an admission request and resolve only the matching `router:rpc:admit` envelope. */
	const admit = (params: Record<string, unknown> = {}) =>
		new Promise<{ success: boolean; data: unknown }>((resolve) => {
			const requestId = String(++nextId);
			events.once(`router:rpc:admit:reply:${requestId}`, resolve);
			events.emit("router:rpc:admit", { ...params, requestId });
		});
	const status = async (ctx: ExtensionCommandContext, action = "status") => {
		const registration = vi.mocked(pi.registerCommand).mock.calls.find(([name]) => name === "router");
		if (!registration) throw new Error("router command not registered");
		await registration[1].handler(action, ctx);
	};
	const tool = async (params: Record<string, unknown>, ctx: ExtensionContext) => {
		const registration = vi.mocked(pi.registerTool).mock.calls.find(([t]) => t.name === "subscription_usage");
		if (!registration) throw new Error("subscription_usage registration missing");
		const result = await registration[0].execute("tool-id", params as never, undefined, () => {}, ctx as never);
		return (result.content[0] as { text: string }).text;
	};
	return {
		pi,
		events,
		tool,
		handlers,
		rpc,
		admit,
		fetch,
		usage,
		tracker,
		status,
		advance: (ms: number) => {
			now += ms;
			elapsed += ms;
		},
		setWall: (value: number) => (now = value),
		setElapsed: (value: number) => (elapsed = value),
		fail: () => (fail = true),
	};
}

afterEach(() => {
	vi.useRealTimers();
	delete host[SHARED_KEY];
});

const INSPECTOR_UNAVAILABLE = "Router report unavailable: the session-kit inspector did not open";
const REFRESH_FAILED = "Router usage refresh failed";

describe("router inspector", () => {
	it("shows one status line, never chat, when nothing claims a TUI report", async () => {
		const h = await harness(false, [{ id: "new", name: "New", chain: [{ provider: "anthropic", id: "sonnet" }] }]);
		const notify = vi.fn();
		const setStatus = vi.fn();
		const editor = vi.fn(async () => undefined);
		const ctx = {
			hasUI: true,
			mode: "tui",
			ui: {
				notify,
				setStatus,
				editor,
				theme: { fg: (_: string, text: string) => text, bold: (text: string) => text },
			},
			scopedModels: [],
			modelRegistry: { find: (provider: string, id: string) => ({ provider, id }), hasConfiguredAuth: () => true },
			sessionManager: SessionManager.inMemory(),
		} as unknown as ExtensionCommandContext;
		const get = vi.spyOn(h.usage, "get").mockResolvedValue({
			provider: "anthropic",
			status: "available",
			windows: [],
			retrievedAt: T0,
			expiresAt: T0 + 60_000,
		});
		const shown = async (action: string) => {
			setStatus.mockClear();
			await h.status(ctx, action);
			return setStatus.mock.calls.map(([, text]) => text);
		};
		for (const action of ["status", "refresh", "explain new"]) {
			expect(await shown(action), action).toEqual([undefined, INSPECTOR_UNAVAILABLE]);
		}
		expect(await shown("explain nope")).toEqual([undefined, "subscription-router: unknown profile 'nope'"]);
		get.mockRejectedValueOnce(new Error("offline\nstack line"));
		expect(await shown("refresh")).toEqual([undefined, REFRESH_FAILED]);
		expect(editor).toHaveBeenLastCalledWith(REFRESH_FAILED, "subscription-router: refresh failed: offline\nstack line");
		let finish: (error: Error) => void = () => {};
		get.mockImplementationOnce(() => new Promise((_resolve, reject) => (finish = reject)));
		const stale = h.status(ctx, "refresh");
		await shown("status");
		setStatus.mockClear();
		finish(new Error("late"));
		await stale;
		let resolve: (snapshot: UsageSnapshot) => void = () => {};
		get.mockImplementationOnce(() => new Promise((done) => (resolve = done)));
		const old = h.status(ctx, "refresh");
		await shown("explain nope");
		setStatus.mockClear();
		resolve({ provider: "anthropic", status: "available", windows: [], retrievedAt: T0, expiresAt: T0 + 60_000 });
		await old;
		expect(setStatus).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
	});

	it("opens exact reports, updates refresh, and ignores superseded completions", async () => {
		const profile: Profile = { id: "new", name: "New", chain: [{ provider: "anthropic", id: "sonnet" }] };
		const h = await harness(false, [profile]);
		const reports: { title: string; body: string; copyText?: string; claim: (handle: unknown) => void }[] = [];
		const update = vi.fn();
		h.events.on("pi-harness:inspector:v1:open", (report) => {
			reports.push(report);
			report.claim({ update, close: vi.fn(), closed: Promise.resolve() });
		});
		const notify = vi.fn();
		const ctx = {
			hasUI: true,
			sessionManager: SessionManager.inMemory(),
			scopedModels: [],
			ui: { notify },
			modelRegistry: { find: (provider: string, id: string) => ({ provider, id }), hasConfiguredAuth: () => true },
		} as unknown as ExtensionCommandContext;
		await h.status(ctx, "explain new --json");
		expect(JSON.parse(reports[0]?.copyText ?? "")).toMatchObject({ chosen: "anthropic/sonnet" });
		expect(reports[0]?.body).toBe(reports[0]?.copyText);
		await h.status(ctx, "status");
		expect(reports[1]?.body).toBe(reports[1]?.copyText);
		let finish: (snapshot: UsageSnapshot) => void = () => {};
		vi.spyOn(h.usage, "get").mockImplementation(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		const refresh = h.status(ctx, "refresh");
		expect(reports[2]?.body).toBe("Refreshing usage...");
		await h.status(ctx, "status");
		finish({ provider: "anthropic", status: "available", windows: [], retrievedAt: T0, expiresAt: T0 + 60_000 });
		await refresh;
		expect(update).not.toHaveBeenCalled();
		const next = h.status(ctx, "refresh");
		finish({ provider: "anthropic", status: "available", windows: [], retrievedAt: T0, expiresAt: T0 + 60_000 });
		await next;
		expect(update).toHaveBeenCalledWith(
			expect.objectContaining({
				body: expect.stringContaining("router/new"),
				copyText: expect.stringContaining("router/new"),
			}),
		);
		expect(notify).not.toHaveBeenCalled();
	});

	it("keeps refresh errors in the inspector and preserves unclaimed failures", async () => {
		const profile: Profile = { id: "new", name: "New", chain: [{ provider: "anthropic", id: "sonnet" }] };
		const h = await harness(false, [profile]);
		const get = vi.spyOn(h.usage, "get").mockRejectedValue(new Error("offline"));
		const update = vi.fn();
		const listener = (report: { claim: (handle: unknown) => void }) =>
			report.claim({ update, close: vi.fn(), closed: Promise.resolve() });
		h.events.on("pi-harness:inspector:v1:open", listener);
		const ctx = {
			hasUI: true,
			scopedModels: [],
			ui: { notify: vi.fn() },
			modelRegistry: { find: (provider: string, id: string) => ({ provider, id }), hasConfiguredAuth: () => true },
		} as unknown as ExtensionCommandContext;
		await h.status(ctx, "refresh");
		expect(update).toHaveBeenCalledWith({
			body: "subscription-router: refresh failed: offline",
			copyText: "subscription-router: refresh failed: offline",
		});
		get.mockRejectedValueOnce("unavailable");
		await h.status(ctx, "refresh");
		expect(update).toHaveBeenLastCalledWith({
			body: "subscription-router: refresh failed: unavailable",
			copyText: "subscription-router: refresh failed: unavailable",
		});
		let reject: (error: Error) => void = () => {};
		get.mockImplementationOnce(
			() =>
				new Promise((_resolve, fail) => {
					reject = fail;
				}),
		);
		const stale = h.status(ctx, "refresh");
		await h.status(ctx, "status");
		update.mockClear();
		reject(new Error("late"));
		await stale;
		expect(update).not.toHaveBeenCalled();
		h.events.off("pi-harness:inspector:v1:open", listener);
		await expect(h.status(ctx, "refresh")).rejects.toThrow("offline");
	});

	it("notifies directly on unclaimed refresh completion without re-opening the inspector", async () => {
		const profile: Profile = { id: "new", name: "New", chain: [{ provider: "anthropic", id: "sonnet" }] };
		const h = await harness(false, [profile]);
		const opened: Array<{ title: string }> = [];
		const notify = vi.fn();
		h.events.on("pi-harness:inspector:v1:open", (report) => {
			opened.push({ title: (report as { title: string }).title });
		});
		const ctx = {
			hasUI: true,
			ui: { notify },
			scopedModels: [],
			modelRegistry: { getAll: () => [] },
			sessionManager: { getSessionFile: () => "session-unclaimed" },
		} as unknown as ExtensionCommandContext;
		vi.spyOn(h.usage, "get").mockResolvedValue({
			provider: "anthropic",
			status: "available",
			windows: [],
			retrievedAt: T0,
			expiresAt: T0 + 60_000,
		});
		await h.status(ctx, "refresh");
		expect(opened).toEqual([{ title: "Router refresh" }]);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("router/new"), "info");
	});

	it("reports status and explain mount failures outside the transcript", async () => {
		const h = await harness(false, [{ id: "new", name: "New", chain: [{ provider: "anthropic", id: "sonnet" }] }]);
		const setStatus = vi.fn();
		const notify = vi.fn();
		h.events.on("pi-harness:inspector:v1:open", (payload) => {
			(payload as { claim: (handle: unknown) => void }).claim({
				closed: Promise.resolve(),
				update: vi.fn(),
				close: vi.fn(),
				onFailure: (cb: () => void) => cb(),
			});
		});
		const ctx = {
			hasUI: true,
			mode: "tui",
			ui: {
				notify,
				setStatus,
				editor: vi.fn(async () => undefined),
				theme: { fg: (_: string, text: string) => text, bold: (text: string) => text },
			},
			scopedModels: [],
			modelRegistry: { getAll: () => [] },
			sessionManager: SessionManager.inMemory(),
		} as unknown as ExtensionCommandContext;
		await h.status(ctx, "status");
		await h.status(ctx, "explain new");
		await h.status(ctx, "explain");
		await h.status(ctx, "bogus");
		await h.status(ctx, "refresh");
		expect(setStatus.mock.calls.filter(([, message]) => message === INSPECTOR_UNAVAILABLE)).toHaveLength(3);
		expect(ctx.ui.editor).toHaveBeenCalledTimes(3);
		expect(ctx.ui.editor).toHaveBeenCalledWith(INSPECTOR_UNAVAILABLE, expect.stringContaining("FORECAST"));
		expect(setStatus).toHaveBeenCalledWith(
			"subscription-router-inspector",
			"subscription-router: expected explain <profile> [--json]",
		);
		expect(setStatus).toHaveBeenCalledWith(
			"subscription-router-inspector",
			expect.stringContaining('unknown action "bogus"'),
		);
		expect(notify).not.toHaveBeenCalled();
	});

	it("ignores late TUI mount failures after a newer command", async () => {
		const h = await harness(false, [{ id: "new", name: "New", chain: [{ provider: "anthropic", id: "sonnet" }] }]);
		let fail = () => {};
		h.events.on("pi-harness:inspector:v1:open", (payload) => {
			(payload as { claim: (handle: unknown) => void }).claim({
				closed: Promise.resolve(),
				close: vi.fn(),
				update: vi.fn(),
				onFailure: (cb: () => void) => {
					fail = cb;
				},
			});
		});
		const setStatus = vi.fn();
		const ctx = {
			hasUI: true,
			mode: "tui",
			ui: {
				notify: vi.fn(),
				setStatus,
				theme: { fg: (_: string, text: string) => text, bold: (text: string) => text },
			},
			scopedModels: [],
			modelRegistry: { getAll: () => [] },
			sessionManager: SessionManager.inMemory(),
		} as unknown as ExtensionCommandContext;
		await h.status(ctx, "refresh");
		const staleFailure = fail;
		await h.status(ctx, "status");
		const staleStatus = fail;
		await h.status(ctx, "explain new");
		setStatus.mockClear();
		staleFailure();
		staleStatus();
		expect(setStatus).not.toHaveBeenCalled();
	});

	it.each([
		["failure before successful fetch", true, false],
		["failure after successful fetch", false, false],
		["failure before failed fetch", true, true],
		["failure after failed fetch", false, true],
	])("keeps TUI refresh %s out of chat", async (_label, mountFirst, fetchFails) => {
		const profile: Profile = { id: "new", name: "New", chain: [{ provider: "anthropic", id: "sonnet" }] };
		const h = await harness(false, [profile]);
		const notify = vi.fn();
		const setStatus = vi.fn();
		const update = vi.fn();
		let failMount = () => {};
		h.events.on("pi-harness:inspector:v1:open", (payload) => {
			(payload as { claim: (handle: unknown) => void }).claim({
				closed: Promise.resolve(),
				close: vi.fn(),
				update,
				onFailure: (cb: () => void) => {
					failMount = cb;
				},
			});
		});
		const ctx = {
			hasUI: true,
			mode: "tui",
			ui: {
				notify,
				setStatus,
				editor: vi.fn(async () => undefined),
				theme: { fg: (_: string, text: string) => text, bold: (text: string) => text },
			},
			scopedModels: [],
			modelRegistry: { getAll: () => [] },
			sessionManager: SessionManager.inMemory(),
		} as unknown as ExtensionCommandContext;
		let resolveUsage!: (value: {
			provider: string;
			status: "available";
			windows: [];
			retrievedAt: number;
			expiresAt: number;
		}) => void;
		let rejectUsage!: (error: Error) => void;
		vi.spyOn(h.usage, "get").mockImplementation(
			() =>
				new Promise((resolve, reject) => {
					resolveUsage = resolve;
					rejectUsage = reject;
				}),
		);
		const pending = h.status(ctx, "refresh");
		if (mountFirst) failMount();
		if (fetchFails) rejectUsage(new Error("boom"));
		else
			resolveUsage({
				provider: "anthropic",
				status: "available",
				windows: [],
				retrievedAt: T0,
				expiresAt: T0 + 60_000,
			});
		await pending;
		if (!mountFirst) failMount();
		expect(notify).not.toHaveBeenCalled();
		expect(setStatus).toHaveBeenLastCalledWith(
			"subscription-router-inspector",
			fetchFails ? REFRESH_FAILED : INSPECTOR_UNAVAILABLE,
		);
	});

	it("delivers final refresh result via notify when the claimed inspector fails to mount while fetch is pending", async () => {
		const profile: Profile = { id: "new", name: "New", chain: [{ provider: "anthropic", id: "sonnet" }] };
		const h = await harness(false, [profile]);
		const notify = vi.fn();
		const update = vi.fn();
		let triggerFailure: (() => void) | undefined;
		h.events.on("pi-harness:inspector:v1:open", (payload) => {
			(
				payload as {
					claim: (handle: {
						update: typeof update;
						close: () => void;
						onFailure: (cb: () => void) => void;
						closed: Promise<void>;
					}) => void;
				}
			).claim({
				update,
				close: vi.fn(),
				onFailure(cb) {
					triggerFailure = cb;
				},
				closed: Promise.resolve(),
			});
		});
		const ctx = {
			hasUI: true,
			ui: { notify },
			scopedModels: [],
			modelRegistry: { getAll: () => [] },
			sessionManager: { getSessionFile: () => "session-mount-fail-pending" },
		} as unknown as ExtensionCommandContext;
		let resolveUsage!: (value: {
			provider: string;
			status: "available";
			windows: [];
			retrievedAt: number;
			expiresAt: number;
		}) => void;
		vi.spyOn(h.usage, "get").mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveUsage = resolve;
				}),
		);

		const pending = h.status(ctx, "refresh");
		expect(triggerFailure).toBeTypeOf("function");
		triggerFailure?.();
		expect(notify).not.toHaveBeenCalled();

		resolveUsage({
			provider: "anthropic",
			status: "available",
			windows: [],
			retrievedAt: T0,
			expiresAt: T0 + 60_000,
		});
		await pending;
		expect(update).not.toHaveBeenCalled();
		expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("router/new"), "info");
	});

	it("delivers refresh error via notify when the claimed inspector fails to mount while fetch is pending", async () => {
		const profile: Profile = { id: "new", name: "New", chain: [{ provider: "anthropic", id: "sonnet" }] };
		const h = await harness(false, [profile]);
		const notify = vi.fn();
		const update = vi.fn();
		let triggerFailure: (() => void) | undefined;
		h.events.on("pi-harness:inspector:v1:open", (payload) => {
			(
				payload as {
					claim: (handle: {
						update: typeof update;
						close: () => void;
						onFailure: (cb: () => void) => void;
						closed: Promise<void>;
					}) => void;
				}
			).claim({
				update,
				close: vi.fn(),
				onFailure(cb) {
					triggerFailure = cb;
				},
				closed: Promise.resolve(),
			});
		});
		const ctx = {
			hasUI: true,
			ui: { notify },
			scopedModels: [],
			modelRegistry: { getAll: () => [] },
			sessionManager: { getSessionFile: () => "session-mount-fail-error" },
		} as unknown as ExtensionCommandContext;
		let rejectUsage!: (error: Error) => void;
		vi.spyOn(h.usage, "get").mockImplementation(
			() =>
				new Promise((_resolve, reject) => {
					rejectUsage = reject;
				}),
		);

		const pending = h.status(ctx, "refresh");
		triggerFailure?.();
		rejectUsage(new Error("boom"));
		await pending;
		expect(update).not.toHaveBeenCalled();
		expect(notify).toHaveBeenCalledExactlyOnceWith("subscription-router: refresh failed: boom", "error");
	});

	it("delivers final refresh result via notify if mount fails after fetch settles, unless superseded", async () => {
		const profile: Profile = { id: "new", name: "New", chain: [{ provider: "anthropic", id: "sonnet" }] };
		const h = await harness(false, [profile]);
		const notify = vi.fn();
		const update = vi.fn();
		let triggerFailure: (() => void) | undefined;
		h.events.on("pi-harness:inspector:v1:open", (payload) => {
			(
				payload as {
					claim: (handle: {
						update: typeof update;
						close: () => void;
						onFailure: (cb: () => void) => void;
						closed: Promise<void>;
					}) => void;
				}
			).claim({
				update,
				close: vi.fn(),
				onFailure(cb) {
					triggerFailure = cb;
				},
				closed: Promise.resolve(),
			});
		});
		const ctx = {
			hasUI: true,
			ui: { notify },
			scopedModels: [],
			modelRegistry: { getAll: () => [] },
			sessionManager: { getSessionFile: () => "session-mount-fail-late" },
		} as unknown as ExtensionCommandContext;
		vi.spyOn(h.usage, "get").mockResolvedValue({
			provider: "anthropic",
			status: "available",
			windows: [],
			retrievedAt: T0,
			expiresAt: T0 + 60_000,
		});

		await h.status(ctx, "refresh");
		expect(notify).not.toHaveBeenCalled();
		triggerFailure?.();
		expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("router/new"), "info");

		// If a newer /router command superseded the epoch before late mount failure, do not notify stale output.
		notify.mockClear();
		await h.status(ctx, "refresh");
		const staleFailure = triggerFailure;
		await h.status(ctx, "reset");
		notify.mockClear();
		staleFailure?.();
		expect(notify).not.toHaveBeenCalled();
	});

	it("keeps dismissal and replacement terminal while refresh is pending without falling back to notify", async () => {
		const profile: Profile = { id: "new", name: "New", chain: [{ provider: "anthropic", id: "sonnet" }] };
		const h = await harness(false, [profile]);
		const notify = vi.fn();
		const updates: unknown[] = [];
		const closedHandles: Array<() => void> = [];
		h.events.on("pi-harness:inspector:v1:open", (payload) => {
			let open = true;
			let resolveClosed!: () => void;
			const closed = new Promise<void>((resolve) => {
				resolveClosed = resolve;
			});
			closedHandles.push(() => {
				open = false;
				resolveClosed();
			});
			(
				payload as {
					claim: (handle: {
						update: (next: unknown) => void;
						close: () => void;
						onFailure: (cb: () => void) => void;
						closed: Promise<void>;
					}) => void;
				}
			).claim({
				update(next) {
					if (open) updates.push(next);
				},
				close() {
					open = false;
					resolveClosed();
				},
				onFailure() {
					// Dismissal and replacement never invoke onFailure.
				},
				closed,
			});
		});
		const ctx = {
			hasUI: true,
			ui: { notify },
			scopedModels: [],
			modelRegistry: { getAll: () => [] },
			sessionManager: { getSessionFile: () => "session-dismiss-replace" },
		} as unknown as ExtensionCommandContext;
		let resolveFirst!: (value: {
			provider: string;
			status: "available";
			windows: [];
			retrievedAt: number;
			expiresAt: number;
		}) => void;
		vi.spyOn(h.usage, "get").mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveFirst = resolve;
				}),
		);

		// Dismissal while refresh is pending: no notify when fetch finishes.
		const dismissedRefresh = h.status(ctx, "refresh");
		closedHandles[0]?.();
		resolveFirst({
			provider: "anthropic",
			status: "available",
			windows: [],
			retrievedAt: T0,
			expiresAt: T0 + 60_000,
		});
		await dismissedRefresh;
		expect(updates).toEqual([]);
		expect(notify).not.toHaveBeenCalled();

		// Replacement while refresh is pending: superseded refresh stays silent, replacement succeeds.
		let resolveReplaced!: (value: {
			provider: string;
			status: "available";
			windows: [];
			retrievedAt: number;
			expiresAt: number;
		}) => void;
		vi.spyOn(h.usage, "get").mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveReplaced = resolve;
				}),
		);
		const replacedRefresh = h.status(ctx, "refresh");
		await h.status(ctx, "status");
		closedHandles[1]?.();
		resolveReplaced({
			provider: "anthropic",
			status: "available",
			windows: [],
			retrievedAt: T0,
			expiresAt: T0 + 60_000,
		});
		await replacedRefresh;
		expect(notify).not.toHaveBeenCalled();
	});
});

describe("router usage RPC", () => {
	it("rejects an all-denied profile before session start", async () => {
		const profile: Profile = { id: "default", name: "Default", chain: [{ provider: "openai-codex", id: "test" }] };
		const h = await harness(false, [profile]);
		h.tracker.deny("openai-codex");
		expect((await h.admit({ model: "router/default" })).data).toMatchObject({ ok: false, wait: false });
	});

	it("rejects a denied physical provider before session start", async () => {
		const h = await harness(false);
		h.tracker.deny("openai-codex");
		expect((await h.admit({ model: "openai-codex/test" })).data).toMatchObject({ ok: false, wait: false });
	});
	it("does not latch malformed balanced JSON at message end", async () => {
		const h = await harness(false);
		const message = {
			role: "assistant",
			stopReason: "error",
			provider: "openai-codex",
			errorMessage: '403: {"error":true false}',
			timestamp: T0,
		};
		await h.handlers.get("message_end")?.({ message }, {} as ExtensionCommandContext);
		expect(h.tracker.isDenied("openai-codex")).toBe(false);
	});

	it("stops collector reads on denial and resumes only after an explicit reset", async () => {
		const h = await harness(true, [COLLECTING]);
		const notify = vi.fn();
		const ctx = { scopedModels: [], ui: { notify } } as unknown as ExtensionCommandContext;
		const message = {
			role: "assistant",
			stopReason: "error",
			provider: "openai-codex",
			errorMessage: "403: Service denied for this credential.",
			timestamp: T0,
		};
		await h.rpc({ refresh: true });
		const count = h.fetch.mock.calls.length;
		const end = h.handlers.get("message_end");
		expect(await end?.({ message }, ctx)).toMatchObject({ message: { errorMessage: PROVIDER_DENIED } });
		expect(await end?.({ message }, ctx)).toMatchObject({ message: { errorMessage: "Provider request stopped." } });
		expect((await h.admit({ model: "openai-codex/test", refresh: true })).data).toMatchObject({
			ok: false,
			wait: false,
		});
		expect(await h.tool({ provider: "openai-codex", refresh: true }, ctx)).toContain(PROVIDER_DENIED);
		expect(
			(await h.rpc({ refresh: true })).data.snapshots.every((snapshot) => snapshot.provider !== "openai-codex"),
		).toBe(true);
		expect(h.fetch).toHaveBeenCalledTimes(count);
		await h.status(ctx, "reset");
		expect((await h.admit({ model: "openai-codex/test", refresh: true })).data).toMatchObject({ ok: true });
		expect(h.fetch).toHaveBeenCalledTimes(count + 1);
	});

	it("reports elapsed-expired usage stale and does not revive admission after rollback", async () => {
		const profile: Profile = { id: "default", name: "Default", chain: [{ provider: "anthropic", id: "sonnet" }] };
		const h = await harness(true, [profile]);
		h.fetch.mockResolvedValue(new Response(JSON.stringify({ five_hour: { utilization: 100 } })));
		await h.usage.get({} as never, "anthropic");
		h.setWall(T0 + 5 * MINUTE);
		expect((await h.rpc({ provider: "anthropic" })).data.snapshots[0]?.status).toBe("available");
		expect((await h.admit({ model: "anthropic/sonnet" })).data).toMatchObject({ ok: false });
		h.setElapsed(5 * MINUTE);
		expect((await h.rpc({ provider: "anthropic" })).data.snapshots[0]?.status).toBe("stale");
		h.setWall(T0 - MINUTE);
		expect((await h.admit({ model: "anthropic/sonnet" })).data).toMatchObject({ ok: true });
	});

	it("explain validates flags/profile and is a cached, sanitized, nonpersisting forecast", async () => {
		const profile: Profile = {
			id: "new",
			name: "New",
			policy: { version: 1, kind: "remaining-balanced" },
			chain: [{ provider: "anthropic", id: "sonnet" }],
		};
		const h = await harness(false, [profile]);
		const notify = vi.fn();
		const ctx = {
			scopedModels: [],
			ui: { notify },
			modelRegistry: { find: (provider: string, id: string) => ({ provider, id }), hasConfiguredAuth: () => true },
		} as unknown as ExtensionCommandContext;
		for (const action of ["explain", "explain new --bad", "explain new --json --json"]) {
			await h.status(ctx, action);
			expect(notify.mock.calls.at(-1)).toEqual(["subscription-router: expected explain <profile> [--json]", "error"]);
		}
		await h.status(ctx, "explain missing");
		expect(notify.mock.calls.at(-1)).toEqual(["subscription-router: unknown profile 'missing'", "error"]);
		await h.status(ctx, "explain new --json");
		expect(JSON.parse(notify.mock.calls.at(-1)?.[0] as string)).toMatchObject({
			version: 1,
			forecast: true,
			reason: "direct",
			caller: "unknown",
			chosen: "anthropic/sonnet",
		});
		await h.status(ctx, "explain new");
		expect(notify.mock.calls.at(-1)?.[0]).toContain("Cached fresh-dispatch forecast");
		expect(h.fetch).not.toHaveBeenCalled();
		expect(h.pi.appendEntry).not.toHaveBeenCalled();
		await h.status(
			{ ...ctx, modelRegistry: { ...ctx.modelRegistry, find: () => undefined } } as unknown as ExtensionCommandContext,
			"explain new",
		);
		expect(notify.mock.calls.at(-1)?.[0]).toContain("-> exhausted");
	});
	it("records the historical decision in full, and status renders it apart from the forecast", async () => {
		vi.useFakeTimers({ now: 1_700_000_000_000 });
		const profile: Profile = {
			id: "default",
			name: "Default",
			strategy: "balanced",
			chain: [
				{ provider: "anthropic", id: "sonnet" },
				{ provider: "openai-codex", id: "terra" },
			],
		};
		const h = await harness(false, [profile]);
		const notify = vi.fn();
		const ctx = {
			scopedModels: [],
			ui: { notify },
			modelRegistry: { find: (provider: string, id: string) => ({ provider, id }), hasConfiguredAuth: () => true },
		} as unknown as ExtensionCommandContext;
		await h.status(ctx);
		expect(notify.mock.calls[0]?.[0]).not.toContain("last decisions");
		await h.usage.get(ctx, "anthropic");
		await h.usage.get(ctx, "openai-codex");
		// Both snapshots are 6 minutes old (past the 5 minute TTL) when the route happens.
		h.advance(6 * MINUTE);
		vi.setSystemTime(Date.now() + 6 * MINUTE);
		const registration = vi.mocked(h.pi.registerVirtualModel).mock.calls[0]?.[0];
		const route = await registration?.route({ reason: "user", thinkingLevel: "off" } as never, ctx);
		expect(route?.model).toMatchObject({ provider: "openai-codex", id: "terra" });
		expect(h.pi.appendEntry).toHaveBeenCalledTimes(1);
		const [type, entry] = vi.mocked(h.pi.appendEntry).mock.calls[0] ?? [];
		expect(type).toBe("router:decision");
		expect(entry).toMatchObject({
			at: 1_700_000_000_000 + 6 * MINUTE,
			profile: "default",
			strategy: "balanced",
			reason: "user",
			chosen: "openai-codex/terra",
			candidates: [
				{
					model: "anthropic/sonnet",
					ageMs: 6 * MINUTE,
					quota: { kind: "measured", score: expect.closeTo(0.58), window: "seven_day", stale: 6 * MINUTE },
				},
				{
					model: "openai-codex/terra",
					ageMs: 6 * MINUTE,
					quota: { kind: "measured", score: expect.closeTo(0.63), window: "7d", stale: 6 * MINUTE },
				},
			],
			blocked: [],
		});

		// Move well past the grace window: the forecast now says fallback, history must not change.
		h.advance(30 * MINUTE);
		vi.setSystemTime(Date.now() + 30 * MINUTE);
		await h.status(ctx);
		const text: string = notify.mock.calls[1]?.[0];
		const [forecast, history] = text.split("last decisions (newest last):");
		expect(forecast).toContain("anthropic/sonnet: fallback: usage stale");
		expect(forecast).not.toContain("score 0.");
		expect(history).toContain("router/default user -> openai-codex/terra (balanced; ranked first)");
		expect(history).toContain("anthropic/sonnet: score 0.580, limiting seven_day, stale 6m, data 6m old");
		expect(history).toContain("openai-codex/terra: score 0.630, limiting 7d, stale 6m, data 6m old");
		expect(history).not.toContain("fallback");
	});

	/** Two-provider balanced profile with both usage snapshots cached, plus a `route()` and `status()` driver. */
	async function routed() {
		vi.useFakeTimers({ now: 1_700_000_000_000 });
		const profile: Profile = {
			id: "default",
			name: "Default",
			strategy: "balanced",
			chain: [
				{ provider: "anthropic", id: "sonnet" },
				{ provider: "openai-codex", id: "terra" },
			],
		};
		const h = await harness(false, [profile]);
		const notify = vi.fn();
		const ctx = {
			scopedModels: [],
			ui: { notify },
			modelRegistry: { find: (provider: string, id: string) => ({ provider, id }), hasConfiguredAuth: () => true },
		} as unknown as ExtensionCommandContext;
		await h.usage.get(ctx, "anthropic");
		await h.usage.get(ctx, "openai-codex");
		const registration = vi.mocked(h.pi.registerVirtualModel).mock.calls[0]?.[0];
		const tick = (ms: number) => {
			h.advance(ms);
			vi.setSystemTime(Date.now() + ms);
		};
		const route = async () => {
			const result = await registration?.route({ reason: "user", thinkingLevel: "off" } as never, ctx);
			return `${result?.model.provider}/${result?.model.id}`;
		};
		return { h, ctx, notify, tick, route };
	}

	it("status keeps only the last five decisions", async () => {
		const { h, ctx, notify, tick, route } = await routed();
		for (let i = 0; i < 7; i++) {
			tick(MINUTE);
			await route();
		}
		await h.status(ctx);
		const history: string = notify.mock.calls[0]?.[0].split("last decisions (newest last):")[1];
		const headers = history.split("\n").filter((line) => line.includes("router/default user ->"));
		expect(headers).toHaveLength(5);
		// Routes 3..7 happened at T0 + 3..7 minutes; routes 1 and 2 were evicted.
		expect(headers[0]).toContain("2023-11-14T22:16:20Z");
		expect(history).not.toContain("2023-11-14T22:14:20Z");
		expect(history).not.toContain("2023-11-14T22:15:20Z");
	});

	it("persists a profile's first decision and each change of chosen model, not every route", async () => {
		const { h, ctx, tick, route } = await routed();
		for (let i = 0; i < 3; i++) {
			tick(MINUTE);
			expect(await route()).toBe("openai-codex/terra");
		}
		expect(h.pi.appendEntry).toHaveBeenCalledTimes(1);
		// Anthropic reports a nearly idle account on a forced refresh, so the pick flips.
		tick(2 * MINUTE);
		h.fetch.mockImplementation(
			async () => new Response(JSON.stringify({ five_hour: { utilization: 1 }, seven_day: { utilization: 1 } })),
		);
		await h.usage.get(ctx, "anthropic", { force: true });
		expect(await route()).toBe("anthropic/sonnet");
		expect(h.pi.appendEntry).toHaveBeenCalledTimes(2);
		expect(await route()).toBe("anthropic/sonnet");
		expect(h.pi.appendEntry).toHaveBeenCalledTimes(2);
		expect(vi.mocked(h.pi.appendEntry).mock.calls.map(([, entry]) => (entry as { chosen: string }).chosen)).toEqual([
			"openai-codex/terra",
			"anthropic/sonnet",
		]);
	});

	it("a new session persists its first decision even when it picks the previous session's model", async () => {
		const { h, ctx, tick, route } = await routed();
		tick(MINUTE);
		expect(await route()).toBe("openai-codex/terra");
		expect(await route()).toBe("openai-codex/terra");
		expect(h.pi.appendEntry).toHaveBeenCalledTimes(1);
		// Session switch (new/resume): same extension instance, same chosen model.
		h.handlers.get("session_start")?.({}, ctx as unknown as ExtensionContext);
		tick(MINUTE);
		expect(await route()).toBe("openai-codex/terra");
		expect(h.pi.appendEntry).toHaveBeenCalledTimes(2);
		expect(await route()).toBe("openai-codex/terra");
		expect(h.pi.appendEntry).toHaveBeenCalledTimes(2);
	});

	it("a throwing appendEntry neither fails the route nor drops the in-memory decision", async () => {
		const { h, ctx, notify, tick, route } = await routed();
		vi.mocked(h.pi.appendEntry).mockImplementation(() => {
			throw new Error("session write failed");
		});
		tick(MINUTE);
		await expect(route()).resolves.toBe("openai-codex/terra");
		expect(h.pi.appendEntry).toHaveBeenCalledTimes(1);
		await h.status(ctx);
		expect(notify.mock.calls[0]?.[0]).toContain("router/default user -> openai-codex/terra");
	});

	/** Refs #581: what a core with request-owned routing passes to `route`. */
	function requesterContext(ctx: ExtensionCommandContext, sessionManager = SessionManager.inMemory()) {
		const appendEntry = vi.fn();
		const session = Object.assign(Object.create(ctx), { sessionManager }) as ExtensionCommandContext;
		return { session, appendEntry, routeContext: { modelRegistry: ctx.modelRegistry, session, appendEntry } };
	}

	it("keeps versioned policy traces requester-local, bounded and deduplicated", async () => {
		const profile: Profile = {
			id: "new",
			name: "New",
			policy: { version: 1, kind: "remaining-balanced" },
			chain: [{ provider: "synthetic", id: "a" }],
		};
		const h = await harness(false, [profile]);
		const notify = vi.fn();
		const ctx = {
			scopedModels: [],
			ui: { notify },
			modelRegistry: { find: (provider: string, id: string) => ({ provider, id }), hasConfiguredAuth: () => true },
		} as unknown as ExtensionCommandContext;
		const first = requesterContext(ctx);
		const second = requesterContext(ctx);
		const registration = vi.mocked(h.pi.registerVirtualModel).mock.calls[0]?.[0];
		for (let i = 0; i < 7; i++)
			await registration?.route(
				{
					reason: "continuation",
					thinkingLevel: "off",
					messages: [],
					previous: { model: { provider: "synthetic", id: "a" } },
				} as never,
				first.routeContext as never,
			);
		expect(first.appendEntry).toHaveBeenCalledTimes(1);
		expect(first.appendEntry.mock.calls[0]?.[1]).toMatchObject({
			version: 1,
			evaluation: { override: "sticky", caller: "unknown" },
		});
		expect(second.appendEntry).not.toHaveBeenCalled();
		await h.status(first.session);
		expect(
			String(notify.mock.calls.at(-1)?.[0])
				.split("\n")
				.filter((line) => line.includes("router/new continuation ->")),
		).toHaveLength(5);
		await h.status(second.session);
		expect(notify.mock.calls.at(-1)?.[0]).not.toContain("last decisions");
		expect(h.pi.appendEntry).not.toHaveBeenCalled();
	});

	it("logs a requested route to the requester, deduplicated, with its own status history", async () => {
		const { h, ctx, notify, tick } = await routed();
		const registration = vi.mocked(h.pi.registerVirtualModel).mock.calls[0]?.[0];
		const requester = requesterContext(ctx);
		const route = () =>
			registration?.route({ reason: "user", thinkingLevel: "off" } as never, requester.routeContext as never);
		tick(MINUTE);
		await expect(route()).resolves.toMatchObject({ model: { provider: "openai-codex", id: "terra" } });
		await route();
		expect(requester.appendEntry).toHaveBeenCalledTimes(1);
		expect(requester.appendEntry).toHaveBeenCalledWith(
			"router:decision",
			expect.objectContaining({ chosen: "openai-codex/terra" }),
		);
		// The registrant's own pi never logs for a requester.
		expect(h.pi.appendEntry).not.toHaveBeenCalled();
		await h.status(requester.session);
		expect(notify.mock.calls[0]?.[0]).toContain("router/default user -> openai-codex/terra");
		// Another session's status does not show this requester's decisions.
		await h.status(ctx);
		expect(notify.mock.calls[1]?.[0]).not.toContain("last decisions");
		// Starting the requester's session again forgets what it persisted.
		h.handlers.get("session_start")?.({}, requester.session as unknown as ExtensionContext);
		await route();
		expect(requester.appendEntry).toHaveBeenCalledTimes(2);
	});

	it("keeps only the last five decisions per requester and survives a throwing appendEntry", async () => {
		const { h, ctx, notify, tick } = await routed();
		const registration = vi.mocked(h.pi.registerVirtualModel).mock.calls[0]?.[0];
		const requester = requesterContext(ctx);
		requester.appendEntry.mockImplementation(() => {
			throw new Error("session write failed");
		});
		for (let i = 0; i < 7; i++) {
			tick(MINUTE);
			await registration?.route({ reason: "user", thinkingLevel: "off" } as never, requester.routeContext as never);
		}
		await h.status(requester.session);
		const history: string = notify.mock.calls[0]?.[0].split("last decisions (newest last):")[1];
		expect(history.split("\n").filter((line) => line.includes("router/default user ->"))).toHaveLength(5);
		expect(requester.appendEntry).toHaveBeenCalledTimes(1);
	});

	it("never fails a route when the requester session went stale", async () => {
		const { h, ctx, tick } = await routed();
		// The registrant's session_start registry stays valid after the requester's runner goes stale.
		h.handlers.get("session_start")?.({}, ctx as unknown as ExtensionContext);
		const registration = vi.mocked(h.pi.registerVirtualModel).mock.calls[0]?.[0];
		const session = {
			get sessionManager(): never {
				throw new Error("stale");
			},
		};
		tick(MINUTE);
		await expect(
			registration?.route(
				{ reason: "user", thinkingLevel: "off" } as never,
				{
					// A stale requester runner guards every getter, the registry included.
					get modelRegistry(): never {
						throw new Error("stale");
					},
					session,
					appendEntry: vi.fn(),
				} as never,
			),
		).resolves.toMatchObject({ model: { provider: "openai-codex", id: "terra" } });
	});

	it("deduplicates through the registrant when the session has no sessionManager", async () => {
		const { h, ctx, tick } = await routed();
		const registration = vi.mocked(h.pi.registerVirtualModel).mock.calls[0]?.[0];
		const appendEntry = vi.fn();
		const routeContext = { modelRegistry: ctx.modelRegistry, session: {}, appendEntry };
		tick(MINUTE);
		await registration?.route({ reason: "user", thinkingLevel: "off" } as never, routeContext as never);
		await registration?.route({ reason: "user", thinkingLevel: "off" } as never, routeContext as never);
		expect(h.pi.appendEntry).toHaveBeenCalledTimes(1);
		expect(appendEntry).not.toHaveBeenCalled();
	});

	it("falls back to the registrant when the host passes a session without appendEntry", async () => {
		const { h, ctx, tick } = await routed();
		const registration = vi.mocked(h.pi.registerVirtualModel).mock.calls[0]?.[0];
		const { session } = requesterContext(ctx);
		tick(MINUTE);
		await registration?.route(
			{ reason: "user", thinkingLevel: "off" } as never,
			{
				modelRegistry: ctx.modelRegistry,
				session,
			} as never,
		);
		expect(h.pi.appendEntry).toHaveBeenCalledTimes(1);
		// An `appendEntry` without a session is no requester either: nothing writes through it.
		const stray = vi.fn();
		tick(MINUTE);
		await registration?.route(
			{ reason: "user", thinkingLevel: "off" } as never,
			{
				modelRegistry: ctx.modelRegistry,
				appendEntry: stray,
			} as never,
		);
		expect(stray).not.toHaveBeenCalled();
	});

	it("forecasts status from cached-only shared selection and shows scores/fallbacks", async () => {
		vi.useFakeTimers({ now: 1_700_000_000_000 });
		try {
			const profile: Profile = {
				id: "default",
				name: "Default",
				strategy: "balanced",
				chain: [
					{ provider: "anthropic", id: "sonnet" },
					{ provider: "openai-codex", id: "terra" },
					{ provider: "third", id: "third" },
				],
			};
			const h = await harness(false, [profile]);
			const notify = vi.fn();
			const ctx = {
				scopedModels: [],
				ui: { notify },
				modelRegistry: { find: (provider: string, id: string) => ({ provider, id }), hasConfiguredAuth: () => true },
			} as unknown as ExtensionCommandContext;
			await h.status(ctx);
			expect(h.fetch).not.toHaveBeenCalled();
			expect(notify.mock.calls[0]?.[0]).toContain("fallback: usage missing");
			await h.usage.get(ctx, "anthropic");
			await h.usage.get(ctx, "openai-codex");
			await h.status(ctx);
			expect(h.fetch).toHaveBeenCalledTimes(2);
			const text = notify.mock.calls[1]?.[0];
			expect(text).toContain("router/default (balanced) -> openai-codex/terra");
			expect(text).toContain("score 0.630, limiting 7d");
			expect(text).toContain("third/third: fallback: usage missing");
			expect(h.usage.formatForPrompt(h.usage.peek("openai-codex"))).not.toContain("score");
		} finally {
			vi.useRealTimers();
		}
	});
	it("keeps omitted refresh cached-only, including expired snapshots", async () => {
		const cold = await harness(false, [COLLECTING]);
		expect((await cold.rpc()).data).toEqual({ snapshots: [] });
		expect(cold.fetch).not.toHaveBeenCalled();
		const h = await harness(true, [COLLECTING]);
		await h.rpc({ refresh: true });
		h.advance(6 * MINUTE);
		expect((await h.rpc()).data.snapshots.map((s) => s.status)).toEqual(["stale", "stale"]);
		expect(h.fetch).toHaveBeenCalledTimes(2);
	});

	it("refreshes both providers through the normal five-minute cache", async () => {
		const h = await harness(true, [COLLECTING]);
		const result = await h.rpc({ refresh: true });
		expect(result.success).toBe(true);
		expect(result.data.snapshots.map((s) => s.provider)).toEqual(["anthropic", "openai-codex"]);
		expect(result.data.snapshots.map((s) => s.status)).toEqual(["available", "available"]);
		// Span provenance travels through the RPC: Anthropic fixed windows are reported; this fixture's
		// Codex windows carry no `limit_window_seconds`, so their names are positional guesses.
		expect(result.data.snapshots.map((s) => s.windows.map((w) => w.spanSource))).toEqual([
			["reported", "reported"],
			["assumed", "assumed"],
		]);
		h.advance(MINUTE);
		await h.rpc({ refresh: true });
		expect(h.fetch).toHaveBeenCalledTimes(2);
		h.advance(4 * MINUTE);
		await h.rpc({ refresh: true });
		expect(h.fetch).toHaveBeenCalledTimes(4);
	});

	it("deduplicates concurrent footer refreshes", async () => {
		const h = await harness(true, [COLLECTING]);
		const results = await Promise.all([h.rpc({ refresh: true }), h.rpc({ refresh: true })]);
		expect(results[0]).toEqual(results[1]);
		expect(h.fetch).toHaveBeenCalledTimes(2);
	});

	it("retains stale figures and honors failure backoff", async () => {
		const h = await harness(true, [COLLECTING]);
		const initial = await h.rpc({ refresh: true });
		h.advance(5 * MINUTE);
		h.fail();
		const failed = await h.rpc({ refresh: true });
		expect(failed.data.snapshots.map((s) => s.status)).toEqual(["stale", "stale"]);
		expect(failed.data.snapshots.map((s) => s.windows)).toEqual(initial.data.snapshots.map((s) => s.windows));
		await h.rpc({ refresh: true });
		expect(h.fetch).toHaveBeenCalledTimes(4);
		h.advance(MINUTE);
		await h.rpc({ refresh: true });
		expect(h.fetch).toHaveBeenCalledTimes(6);
	});

	it("does not fetch before session start or for truthy non-boolean refresh", async () => {
		const cold = await harness(false);
		expect((await cold.rpc({ refresh: true })).data.snapshots).toEqual([]);
		expect(cold.fetch).not.toHaveBeenCalled();
		const h = await harness(true, [COLLECTING]);
		await h.rpc({ refresh: true });
		h.advance(6 * MINUTE);
		await h.rpc({ refresh: "true" });
		// Only the session warm-up read; the expired readings are not refreshed.
		expect(h.fetch).toHaveBeenCalledTimes(2);
	});

	it("returns RPC errors without leaving callers waiting", async () => {
		const h = await harness(true, [COLLECTING]);
		vi.spyOn(h.usage, "get").mockRejectedValue(new Error("collector failed"));
		expect(await h.rpc({ refresh: true })).toMatchObject({ success: false, error: "collector failed" });
	});

	it("registers no settle handler: a terminal quota error is never recovered or continued (cut R1, #1720)", async () => {
		const h = await harness(false, [
			{ id: "default", name: "Default", chain: [{ provider: "anthropic", id: "sonnet" }] },
		]);
		expect(h.handlers.get("agent_before_settle")).toBeUndefined();
		// The router still reads and records through its other handlers: only the settle boundary is gone.
		expect(h.handlers.get("message_end")).toBeDefined();
		expect(h.handlers.get("before_agent_start")).toBeDefined();
	});

	it("runs the admission RPC only after session context exists", async () => {
		const profile: Profile = {
			id: "default",
			name: "Default",
			chain: [{ provider: "anthropic", id: "sonnet" }],
		};
		const cold = await harness(false, [profile]);
		expect((await cold.admit({ model: "anthropic/sonnet" })).data).toEqual({ ok: true });
		const h = await harness(true, [profile]);
		expect((await h.admit({ model: "anthropic/sonnet" })).data).toEqual({
			ok: true,
			resolvedModel: "anthropic/sonnet",
		});
	});

	it("returns relative waitMs on admission refusals and warms collected providers when refresh is true", async () => {
		vi.useFakeTimers({ now: T0 });
		const profile: Profile = {
			id: "default",
			name: "Default",
			chain: [
				{ provider: "anthropic", id: "sonnet" },
				{ provider: "local", id: "uncollected" },
			],
		};
		const resetAt = T0 + 10 * MINUTE;
		const cold = await harness(false, [profile]);
		cold.fetch.mockImplementation(
			async () =>
				new Response(JSON.stringify({ five_hour: { utilization: 100, resets_at: new Date(resetAt).toISOString() } })),
		);
		const ctx = {
			scopedModels: [],
			ui: { notify: vi.fn() },
			modelRegistry: {
				find: (provider: string, id: string) => (provider === "anthropic" ? { provider, id } : undefined),
				hasConfiguredAuth: () => true,
			},
		} as unknown as ExtensionContext;
		cold.handlers.get("session_start")?.({}, ctx);
		// Let session_start warm-up settle, then clear cache so we can prove refresh: true warms before deciding.
		await vi.waitFor(() => expect(cold.fetch).toHaveBeenCalledTimes(1));
		vi.setSystemTime(T0);
		cold.usage.invalidate("anthropic");
		cold.fetch.mockClear();
		expect((await cold.admit({ model: "anthropic/sonnet", refresh: "true" })).data).toEqual({
			ok: true,
			resolvedModel: "anthropic/sonnet",
		});
		expect(cold.fetch).not.toHaveBeenCalled();

		// With refresh: true, admission warms the physical model's collected provider and refuses with waitMs.
		expect((await cold.admit({ model: "anthropic/sonnet", refresh: true })).data).toEqual({
			ok: false,
			resetAt,
			waitMs: 10 * MINUTE,
			wait: true,
		});
		expect(cold.fetch).toHaveBeenCalledTimes(1);

		// Profile admission with refresh: true warms only collected chain providers and reports waitMs.
		cold.usage.invalidate("anthropic");
		expect((await cold.admit({ model: "router/default", refresh: true })).data).toEqual({
			ok: false,
			resetAt,
			waitMs: 10 * MINUTE,
			wait: true,
		});
		expect(cold.fetch).toHaveBeenCalledTimes(2);

		// Unknown profile, uncollected provider and malformed ref with refresh: true do not fetch.
		expect((await cold.admit({ model: "router/missing", refresh: true })).data).toEqual({ ok: true });
		expect((await cold.admit({ model: "local/uncollected", refresh: true })).data).toEqual({
			ok: true,
			resolvedModel: "local/uncollected",
		});
		expect((await cold.admit({ model: "malformed", refresh: true })).data).toEqual({ ok: true });
		expect(cold.fetch).toHaveBeenCalledTimes(2);

		// A cached block with no resetAt omits waitMs.
		vi.setSystemTime(T0);
		const noReset = await harness(true, [COLLECTING]);
		noReset.fetch.mockResolvedValue(new Response(JSON.stringify({ five_hour: { utilization: 100 } })));
		await noReset.usage.get(ctx, "anthropic");
		expect((await noReset.admit({ model: "anthropic/sonnet" })).data).toEqual({
			ok: false,
			resetAt: undefined,
			wait: false,
		});
	});

	it.each([
		["the tool is active", ["subscription_usage"], true],
		["the tool is discoverable through tool search", ["search_tools"], true],
		["neither the tool nor tool search is selected", ["read"], false],
	])("names subscription_usage in the prompt section only when %s", async (_label, selectedTools, named) => {
		const profile: Profile = { id: "default", name: "Default", chain: [{ provider: "anthropic", id: "sonnet" }] };
		const h = await harness(false, [profile]);
		const sections: Record<string, string> = {};
		h.handlers.get("before_agent_start")?.({ systemPrompt: "", systemPromptOptions: { selectedTools, sections } }, {
			scopedModels: [],
			ui: { notify: vi.fn() },
		} as unknown as ExtensionContext);
		const section = sections.subscription_usage ?? "";
		expect(section).toContain("- anthropic: ");
		expect(section).toContain("Treat usage as decision support");
		expect(section.includes("subscription_usage")).toBe(named);
		expect(section.includes("tool-search facility")).toBe(named);
	});

	it("renders the tool and executes router command actions", async () => {
		const profile: Profile = {
			id: "default",
			name: "Default",
			chain: [{ provider: "anthropic", id: "sonnet" }],
		};
		const h = await harness(true, [profile]);
		const ctx = {
			scopedModels: [],
			ui: { notify: vi.fn() },
			modelRegistry: { find: (provider: string, id: string) => ({ provider, id }), hasConfiguredAuth: () => true },
		} as unknown as ExtensionCommandContext;
		const registration = vi.mocked(h.pi.registerTool).mock.calls.find(([tool]) => tool.name === "subscription_usage");
		if (!registration) throw new Error("subscription_usage registration missing");
		const result = await registration[0].execute(
			"tool-id",
			{ provider: "anthropic" },
			undefined,
			() => {},
			ctx as never,
		);
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining("anthropic:") });
		await h.status(ctx, "refresh");
		expect(h.fetch).toHaveBeenCalledTimes(2);
		await h.status(ctx, "reset");
		await h.status(ctx, "invalid");
		expect(vi.mocked(ctx.ui.notify)).toHaveBeenLastCalledWith(
			'subscription-router: unknown action "invalid" (status, explain <profile> [--json], refresh, reset)',
			"error",
		);
	});

	it("ignores a rejected config: no router models, and session start says why", async () => {
		const h = await harness(false, [], { ok: false, error: "bad.json: profiles: expected an object" });
		expect(h.pi.registerVirtualModel).not.toHaveBeenCalled();
		const notify = vi.fn();
		h.handlers.get("session_start")?.({}, { scopedModels: [], ui: { notify } } as unknown as ExtensionContext);
		expect(notify).toHaveBeenCalledWith(
			"subscription-router: ignoring config. bad.json: profiles: expected an object",
			"error",
		);
	});

	it("drops RPC requests without a string requestId instead of replying or reading usage", async () => {
		const h = await harness();
		const stray = vi.fn();
		h.events.on("router:rpc:usage:reply:7", stray);
		h.events.on("router:rpc:usage:reply:undefined", stray);
		const read = vi.spyOn(h.usage, "peek");
		for (const payload of [undefined, null, "refresh", { refresh: true }, { requestId: 7, refresh: true }]) {
			h.events.emit("router:rpc:usage", payload);
		}
		await new Promise((resolve) => setImmediate(resolve));
		expect(stray).not.toHaveBeenCalled();
		expect(read).not.toHaveBeenCalled();
		expect(h.fetch).not.toHaveBeenCalled();
		// The channel still serves well-formed requests.
		expect((await h.rpc()).success).toBe(true);
	});

	it("returns a non-Error rejection as its string form", async () => {
		const h = await harness(true, [COLLECTING]);
		vi.spyOn(h.usage, "get").mockRejectedValue("collector down");
		expect(await h.rpc({ refresh: true })).toMatchObject({ success: false, error: "collector down" });
	});

	it("admits a dispatch whose model is not a string as an unknown ref, never coercing it", async () => {
		const profile: Profile = { id: "default", name: "Default", chain: [{ provider: "anthropic", id: "sonnet" }] };
		const h = await harness(true, [profile]);
		h.tracker.deny("anthropic");
		expect((await h.admit({ model: "anthropic/sonnet" })).data).toMatchObject({ ok: false });
		expect((await h.admit({ model: 42 })).data).toEqual({ ok: true });
		expect((await h.admit({ model: ["anthropic/sonnet"] })).data).toEqual({ ok: true });
	});

	it("tool reads every session provider when none is named, and says when there are none", async () => {
		const notify = vi.fn();
		const empty = await harness(true, []);
		expect(await empty.tool({}, { scopedModels: [], ui: { notify } } as unknown as ExtensionContext)).toBe(
			"No subscription providers in use.",
		);
		const h = await harness(true, [COLLECTING]);
		const ctx = {
			scopedModels: [{ model: { provider: "openai-codex" } }],
			ui: { notify },
		} as unknown as ExtensionContext;
		const text = await h.tool({}, ctx);
		expect(text.split("\n").map((line) => line.split(":")[0])).toEqual(["anthropic", "openai-codex"]);
		expect(h.fetch).toHaveBeenCalledTimes(2);
	});

	it("treats a blank /router argument as status and reports a chain without credentials as exhausted", async () => {
		const profile: Profile = { id: "default", name: "Default", chain: [{ provider: "anthropic", id: "sonnet" }] };
		const h = await harness(false, [profile]);
		const notify = vi.fn();
		const ctx = {
			scopedModels: [],
			ui: { notify },
			modelRegistry: { find: (provider: string, id: string) => ({ provider, id }), hasConfiguredAuth: () => false },
		} as unknown as ExtensionCommandContext;
		await h.status(ctx, "   ");
		expect(h.fetch).not.toHaveBeenCalled();
		expect(notify).toHaveBeenCalledWith(
			"router/default (ordered) -> exhausted\n  anthropic/sonnet: not available (unknown model or no credentials)",
			"info",
		);
	});

	it("registers subscription_usage with readOnlyHint annotations", async () => {
		const h = await harness(false, []);
		const tools = vi.mocked(h.pi.registerTool).mock.calls.map(([tool]) => tool);
		expect(tools.map((tool) => tool.name)).toEqual(["subscription_usage"]);
		expect(tools[0]?.annotations).toEqual({
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: true,
		});
	});
});

it("registers automatic names before startup and uses current physical families for routing, status and admission", async () => {
	const h = await harness(false, [], { ok: true, auto: true, profiles: [] });
	const routes = vi.mocked(h.pi.registerVirtualModel).mock.calls.map(([route]) => route);
	expect(routes.map((r) => r.id)).toEqual([
		"cheap",
		"default",
		"deep",
		"frontier",
		"review",
		"review-standards",
		"review-spec",
		"review-coherence",
	]);
	const deep = routes.find((route) => route.id === "deep");
	if (!deep) throw new Error("missing deep route");
	const tiers = vi.fn();
	h.events.on("router:tiers", tiers);
	const models = [{ provider: "google", id: "gemini-4-neon", api: "fixture" }];
	const ui = { notify: vi.fn() };
	const modelRegistry = {
		getAvailable: () => models,
		find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
		hasConfiguredAuth: () => true,
		getRegisteredProviderConfig: () => undefined,
		getRegisteredNativeProvider: () => undefined,
	};
	const ctx = { modelRegistry, ui, scopedModels: [] } as unknown as ExtensionCommandContext;
	await h.handlers.get("session_start")?.({}, ctx);
	expect(tiers).toHaveBeenLastCalledWith(
		expect.objectContaining({
			deep: [{ model: "google/gemini-4-neon", thinking: "xhigh" }],
			default: [{ model: "google/gemini-4-neon", thinking: "medium" }],
		}),
	);
	const request = { reason: "user", thinkingLevel: "off", messages: [] } as never;
	expect(await deep.route(request, ctx as never)).toMatchObject({ model: models[0], thinkingLevel: "xhigh" });
	expect(await h.admit({ model: "router/deep" })).toMatchObject({
		data: { ok: true, resolvedModel: "google/gemini-4-neon" },
	});
	models[0] = { provider: "google", id: "gemini-5-neon", api: "fixture" };
	await h.status(ctx);
	expect(ui.notify.mock.calls.at(-1)?.[0]).toContain("google/gemini-5-neon");
	expect(await deep.route(request, ctx as never)).toMatchObject({ model: models[0] });
	models.length = 0;
	ui.notify.mockClear();
	await h.handlers.get("session_start")?.({}, ctx);
	expect(ui.notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("/login"), "info");
	await expect(deep.route(request, ctx as never)).rejects.toThrow("no available");
	expect(h.fetch).not.toHaveBeenCalled();
});

it("sends restricted children the same fresh choice, omitting providers only registered by extensions", async () => {
	vi.useFakeTimers({ now: T0 });
	const h = await harness(false, [], { ok: true, auto: true, profiles: [] });
	const tiers = vi.fn();
	h.events.on("router:tiers", tiers);
	const models = [
		{ provider: "anthropic", id: "claude-sonnet-6" },
		{ provider: "openai-codex", id: "gpt-7-terra" },
		{ provider: "anthropic", id: "claude-haiku-6" },
		{ provider: "openai-codex", id: "gpt-7-luna" },
		{ provider: "google-subscription", id: "gemini-4-neon" },
		{ provider: "google", id: "gemini-4-neon" },
	];
	const modelRegistry = {
		getAvailable: () => models,
		find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
		hasConfiguredAuth: () => true,
		getRegisteredProviderConfig: (id: string) => id === "google-subscription",
		getRegisteredNativeProvider: (id: string) => id === "google",
	};
	const ctx = { modelRegistry, ui: { notify: vi.fn() }, scopedModels: [] } as unknown as ExtensionCommandContext;
	await h.usage.get(ctx, "anthropic");
	await h.usage.get(ctx, "openai-codex");
	await h.handlers.get("session_start")?.({}, ctx);
	expect(tiers.mock.calls.at(-1)?.[0]).toMatchObject({
		cheap: [{ model: "openai-codex/gpt-7-luna" }, { model: "anthropic/claude-haiku-6" }],
		default: [{ model: "openai-codex/gpt-7-terra" }, { model: "anthropic/claude-sonnet-6" }],
		deep: [],
	});
	expect((await h.admit({ model: "router/default" })).data).toMatchObject({
		resolvedModel: "openai-codex/gpt-7-terra",
	});
	expect((await h.admit({ model: "router/deep" })).data).toMatchObject({
		resolvedModel: "google-subscription/gemini-4-neon",
	});
	expect((await h.admit({ model: "router/deep", portable: true })).data).toEqual({ ok: true });
	expect((await h.admit({ model: "router/cheap", portable: true })).data).toMatchObject({
		resolvedModel: "openai-codex/gpt-7-luna",
	});
	h.tracker.deny("openai-codex");
	h.tracker.deny("anthropic");
	expect((await h.admit({ model: "router/cheap" })).data).toMatchObject({ ok: false });
});

it("spends expiring weekly quota on cheap work, then balances again after reset", async () => {
	vi.useFakeTimers({ now: T0 });
	const h = await harness(false, [], { ok: true, auto: true, profiles: [] });
	const models = [
		{ provider: "anthropic", id: "claude-haiku-5" },
		{ provider: "openai-codex", id: "gpt-7-luna" },
	];
	const ctx = {
		scopedModels: [],
		ui: { notify: vi.fn() },
		modelRegistry: {
			getAvailable: () => models,
			find: (provider: string) => models.find((m) => m.provider === provider),
			hasConfiguredAuth: () => true,
			getRegisteredProviderConfig: () => undefined,
			getRegisteredNativeProvider: () => undefined,
		},
	} as unknown as ExtensionCommandContext;
	const week = 7 * 24 * 60 * MINUTE;
	const reset = T0 + week / 2;
	h.fetch.mockImplementation(async (url) => {
		const renewed = Date.now() >= reset;
		return Response.json(
			url.includes("anthropic")
				? { seven_day: { utilization: 30, resets_at: T0 + week } }
				: {
						rate_limit: {
							secondary_window: {
								used_percent: renewed ? 0 : 90,
								reset_at: renewed ? reset + week : reset,
								limit_window_seconds: 604800,
							},
						},
					},
		);
	});
	const route = vi.mocked(h.pi.registerVirtualModel).mock.calls.find(([r]) => r.id === "cheap")?.[0];
	if (!route) throw Error("missing cheap route");
	await h.handlers.get("session_start")?.({}, ctx);
	const pick = async (ms: number) => {
		h.advance(ms);
		vi.setSystemTime(Date.now() + ms);
		await h.usage.get(ctx, "anthropic");
		await h.usage.get(ctx, "openai-codex");
		return (await route.route({ reason: "user", thinkingLevel: "off", messages: [] } as never, ctx as never)).model
			.provider;
	};
	const hour = 60 * MINUTE;
	expect(await pick(0)).toBe("anthropic"); // 70% left over a week beats 10% over half a week.
	h.advance(week / 2 - hour);
	vi.setSystemTime(Date.now() + week / 2 - hour);
	await h.usage.get(ctx, "anthropic");
	await h.usage.get(ctx, "openai-codex");
	expect((await h.admit({ model: "router/cheap" })).data).toMatchObject({ resolvedModel: "openai-codex/gpt-7-luna" });
	expect(await pick(0)).toBe("openai-codex"); // Only one hour left to use 10%.
	expect(await pick(hour)).toBe("anthropic"); // 70% over half a week beats 100% over a week.
});

describe("@<tier> shorthand, /router UX, cooldown visibility and lifecycle hygiene", () => {
	it("supports @<tier> admission shorthand and normalizes /router explain deep, @deep, and router/deep identically", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(1_700_000_000_000);
		try {
			const profile: Profile = {
				id: "deep",
				name: "Router deep",
				chain: [{ provider: "anthropic", id: "claude-opus-5-5" }],
			};
			const h = await harness(false, [profile]);
			const notify = vi.fn();
			const ctx = {
				scopedModels: [],
				ui: { notify },
				modelRegistry: {
					find: (provider: string, id: string) => ({ provider, id }),
					hasConfiguredAuth: () => true,
					getRegisteredProviderConfig: () => undefined,
					getRegisteredNativeProvider: () => undefined,
				},
			} as unknown as ExtensionCommandContext;
			await h.handlers.get("session_start")?.({}, ctx);

			// `@deep` refreshes anthropic via `admitProviders` and resolves identically to `router/deep`.
			expect(await h.admit({ model: "@deep", refresh: true })).toEqual({
				success: true,
				data: { ok: true, resolvedModel: "anthropic/claude-opus-5-5" },
			});
			expect(h.fetch).toHaveBeenCalledTimes(1);

			// `/router explain deep`, `@deep`, and `router/deep` all produce identical notifications.
			await h.status(ctx, "explain deep");
			await h.status(ctx, "explain @deep");
			await h.status(ctx, "explain router/deep");
			const [plain, atShorthand, prefixed] = notify.mock.calls.map(([msg]) => msg);
			expect(atShorthand).toBe(plain);
			expect(prefixed).toBe(plain);
			expect(plain).toContain("Cached fresh-dispatch forecast router/deep -> anthropic/claude-opus-5-5");

			// Cold/warm terminal denial on `@deep` refuses admission.
			h.tracker.deny("anthropic");
			expect(await h.admit({ model: "@deep" })).toEqual({
				success: true,
				data: { ok: false, wait: false },
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("provides /router argument completions for subcommands, profiles, and --json", async () => {
		const profiles: Profile[] = [
			{ id: "cheap", name: "Router cheap", chain: [{ provider: "anthropic", id: "claude-haiku-5-5" }] },
			{ id: "deep", name: "Router deep", chain: [{ provider: "anthropic", id: "claude-opus-5-5" }] },
		];
		const h = await harness(false, profiles);
		const command = vi.mocked(h.pi.registerCommand).mock.calls.find(([name]) => name === "router")?.[1];
		if (!command?.getArgumentCompletions) throw new Error("router command completions missing");

		expect(command.getArgumentCompletions("")).toEqual([
			{ value: "status", label: "status" },
			{ value: "explain", label: "explain" },
			{ value: "refresh", label: "refresh" },
			{ value: "reset", label: "reset" },
		]);
		expect(command.getArgumentCompletions("ex")).toEqual([{ value: "explain", label: "explain" }]);
		expect(command.getArgumentCompletions("zzz")).toBeNull();
		expect(command.getArgumentCompletions("status ")).toBeNull();

		expect(command.getArgumentCompletions("explain ")).toEqual([
			{ value: "explain cheap", label: "cheap", description: "Router cheap" },
			{ value: "explain deep", label: "deep", description: "Router deep" },
		]);
		expect(command.getArgumentCompletions("explain d")).toEqual([
			{ value: "explain deep", label: "deep", description: "Router deep" },
		]);
		expect(command.getArgumentCompletions("explain unknown")).toBeNull();

		expect(command.getArgumentCompletions("explain deep ")).toEqual([
			{ value: "explain deep --json", label: "--json" },
		]);
		expect(command.getArgumentCompletions("explain deep --j")).toEqual([
			{ value: "explain deep --json", label: "--json" },
		]);
		expect(command.getArgumentCompletions("explain deep --bad")).toBeNull();
		expect(command.getArgumentCompletions("explain missing ")).toBeNull();
	});

	it("surfaces active local provider denials and allowance cooldowns in /router status", async () => {
		const now = T0;
		const tracker = new ProviderDenialLatch();
		const cooldowns = new AllowanceCooldown(() => 0);
		const usage = new UsageService({
			fetch: async () => new Response("{}", { status: 200 }),
			now: () => now,
			monotonicNow: () => 0,
			getAccessToken: async () => "fake-token",
		});
		const events = new EventEmitter();
		const { pi, commands } = createRecordingPi({
			overrides: {
				registerVirtualModel: vi.fn(),
				events: {
					on: (name, fn) => {
						events.on(name, fn);
						return () => void events.off(name, fn);
					},
					emit: (name, data) => void events.emit(name, data),
				},
			},
		});
		const profile: Profile = {
			id: "default",
			name: "Default",
			chain: [
				{ provider: "google-ai-ultra", id: "gemini-4-neon" },
				{ provider: "anthropic", id: "claude-sonnet-5-5" },
			],
		};
		await createSubscriptionRouter({
			config: { ok: true, profiles: [profile] },
			usage,
			tracker,
			cooldowns,
			now: () => now,
		})(pi);

		tracker.deny("anthropic");
		cooldowns.record("google-ai-ultra", now, now + 60 * MINUTE);
		cooldowns.record("xai", now);

		const notify = vi.fn();
		const ctx = {
			scopedModels: [],
			ui: { notify },
			modelRegistry: {
				find: (provider: string, id: string) => ({ provider, id }),
				hasConfiguredAuth: () => true,
			},
		} as unknown as ExtensionCommandContext;
		await commands.get("router")?.handler("status", ctx);

		const text = notify.mock.calls.at(-1)?.[0] as string;
		expect(text).toContain("denied providers: anthropic");
		expect(text).toContain("active cooldowns:");
		expect(text).toContain(`  google-ai-ultra: until ${isoSeconds(now + 60 * MINUTE)}`);
		expect(text).toContain("  xai: default cooldown");
	});

	it("deduplicates router:tiers broadcasts, force-emits on session_start and subagents:ready, and resets persisted state on session_tree and session_compact", async () => {
		const profile: Profile = {
			id: "default",
			name: "Default",
			chain: [{ provider: "anthropic", id: "claude-sonnet-5-5" }],
		};
		const h = await harness(false, [profile]);
		const tiers = vi.fn();
		h.events.on("router:tiers", tiers);

		// `subagents:ready` before `session_start` does nothing while `registry` is unset.
		h.events.emit("subagents:ready", {});
		expect(tiers).not.toHaveBeenCalled();

		const sessionManager = SessionManager.inMemory();
		const appendEntry = vi.fn();
		const ctx = {
			sessionManager,
			scopedModels: [],
			ui: { notify: vi.fn() },
			modelRegistry: {
				find: (provider: string, id: string) => ({ provider, id }),
				hasConfiguredAuth: () => true,
				getRegisteredProviderConfig: () => false,
				getRegisteredNativeProvider: () => false,
			},
		} as unknown as ExtensionCommandContext;

		// `session_start` force-emits once.
		await h.handlers.get("session_start")?.({}, ctx);
		expect(tiers).toHaveBeenCalledTimes(1);

		// Unchanged `before_agent_start` does not re-emit duplicate tiers.
		await h.handlers.get("before_agent_start")?.({ systemPromptOptions: { sections: {}, selectedTools: [] } }, ctx);
		expect(tiers).toHaveBeenCalledTimes(1);

		// `subagents:ready` after `session_start` force-emits even when tiers are unchanged.
		h.events.emit("subagents:ready", {});
		expect(tiers).toHaveBeenCalledTimes(2);

		// `session_start` again force-emits even when tiers are unchanged.
		await h.handlers.get("session_start")?.({}, ctx);
		expect(tiers).toHaveBeenCalledTimes(3);

		// Route once -> persists `router:decision`; second identical route is deduplicated.
		const route = vi.mocked(h.pi.registerVirtualModel).mock.calls.find(([r]) => r.id === "default")?.[0];
		if (!route) throw new Error("missing default route");
		const req = { reason: "user", thinkingLevel: "off", messages: [] } as never;
		const reqCtx = { ...ctx, session: ctx, appendEntry } as never;
		await route.route(req, reqCtx);
		await route.route(req, reqCtx);
		expect(appendEntry).toHaveBeenCalledTimes(1);

		// `session_tree` clears persisted deduplication state so the next pick persists again.
		await h.handlers.get("session_tree")?.({}, ctx);
		await route.route(req, reqCtx);
		expect(appendEntry).toHaveBeenCalledTimes(2);

		// `session_compact` clears persisted deduplication state as well.
		sessionManager.appendCompaction("summary", null, 1);
		await h.handlers.get("session_compact")?.({}, ctx);
		await route.route(req, reqCtx);
		expect(appendEntry).toHaveBeenCalledTimes(3);

		// So does the turn after a compaction that fired no `session_compact`, once.
		await h.handlers.get("turn_start")?.({}, ctx);
		await route.route(req, reqCtx);
		expect(appendEntry).toHaveBeenCalledTimes(3);
		sessionManager.appendCompaction("summary", null, 1);
		await h.handlers.get("turn_start")?.({}, ctx);
		await route.route(req, reqCtx);
		await h.handlers.get("turn_start")?.({}, ctx);
		await route.route(req, reqCtx);
		expect(appendEntry).toHaveBeenCalledTimes(4);

		// A branch from before it has no compaction to notice.
		sessionManager.resetLeaf();
		await h.handlers.get("turn_start")?.({}, ctx);
		await route.route(req, reqCtx);
		expect(appendEntry).toHaveBeenCalledTimes(4);
	});
});
