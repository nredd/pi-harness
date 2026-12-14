/**
 * Coverage for the task-panel paths the main suite leaves out: result summaries, the detailed panel's
 * edge rows, token-rate sampling, the installed widget and the delivery registry's failure paths.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentSession, type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterAll, afterEach, beforeEach, describe, it, vi } from "vitest";
import {
	_getSessionDeliveryEndpointForTests,
	_getStealMapForTests,
	_registerHostSessionForTests,
	_resetDeliveryRegistriesForTests,
	_setStreamingAckTimeoutForTests,
	bindSessionDelivery,
	clampMaxAgents,
	clearTokenSamples,
	deliverText,
	dropSessionDelivery,
	installHostSessionCapture,
	installResultDelivery,
	installTaskPanel,
	renderPanel,
	renderPanelDetailed,
	resumeResultDelivery,
	resumeSessionDelivery,
	sampleTokens,
	sessionFileContainsEntry,
	suspendResultDelivery,
	suspendSessionDelivery,
	tokensPerSecond,
} from "../src/task-panel.js";
import type { ManagedRun, WorkflowManager } from "../src/workflow-manager.js";

const fsHooks = vi.hoisted(() => ({ failFstat: false }));
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		fstatSync: (...args: Parameters<typeof actual.fstatSync>) => {
			if (fsHooks.failFstat) throw new Error("fstat failed");
			return actual.fstatSync(...args);
		},
	};
});

const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t } as unknown as Theme;

const roots: string[] = [];
function tempDir(): string {
	const { dir } = makeOwnedTempDir("dw-task-panel-cov-");
	roots.push(dir);
	return dir;
}
afterAll(() => {
	// makeOwnedTempDir owns cleanup of the directories it hands out.
	roots.length = 0;
});
beforeEach(() => {
	_resetDeliveryRegistriesForTests();
});
afterEach(() => {
	_resetDeliveryRegistriesForTests();
});

function fakeRun(result: unknown, extra: Record<string, unknown> = {}): ManagedRun {
	return {
		runId: "r1",
		snapshot: { name: "wf", agentCount: 2 },
		result: { result, agentCount: 2, ...extra },
	} as unknown as ManagedRun;
}

describe("deliverText summaries", () => {
	it("serializes a scalar result and sizes the dropped tail in B, KB and MB", () => {
		assert.match(deliverText(fakeRun(42)), /\n\n42$/);
		const small = deliverText(fakeRun({ x: "y".repeat(600) }), { maxChars: 500 });
		assert.match(small, /\(truncated \d+ B\)/);
		const kb = deliverText(fakeRun({ x: "y".repeat(5000) }), { maxChars: 100 });
		assert.match(kb, /\(truncated 4\.\d KB\)/);
		const mb = deliverText(fakeRun({ x: "y".repeat(2 * 1024 * 1024) }), { maxChars: 100 });
		assert.match(mb, /\(truncated 2\.0 MB\)/);
	});

	it("renders a cache-only token usage without a fresh figure", () => {
		const text = deliverText(fakeRun("ok", { tokenUsage: { input: 0, output: 0, total: 5000, cacheRead: 5000 } }));
		assert.match(text, /0 tok · 5\.0K cached/);
	});
});

describe("clampMaxAgents", () => {
	it("defaults invalid caps and clamps valid ones to an integer in 1..1000", () => {
		assert.equal(clampMaxAgents(undefined), 8);
		assert.equal(clampMaxAgents(Number.NaN), 8);
		assert.equal(clampMaxAgents(0), 8);
		assert.equal(clampMaxAgents(3.7), 3);
		assert.equal(clampMaxAgents(5000), 1000);
	});
});

describe("token rate sampling", () => {
	it("reports no rate for one sample, a zero window or a plateau, and a rate otherwise", () => {
		const id = "rate-run";
		clearTokenSamples(id);
		assert.equal(tokensPerSecond(id), 0);
		sampleTokens(id, 100, 1000);
		assert.equal(tokensPerSecond(id), 0);
		sampleTokens(id, 100, 1000);
		sampleTokens(id, 500, 1000);
		assert.equal(tokensPerSecond(id), 0, "same instant, different totals: no elapsed time");
		sampleTokens(id, 500, 2000);
		assert.equal(tokensPerSecond(id), 400);
		clearTokenSamples(id);
	});
});

function agentSnap(id: number, status: string, extra: Record<string, unknown> = {}) {
	return { id, label: `agent-${id}`, status, prompt: "p", ...extra };
}

function panelManager(opts: { runs: Record<string, unknown>[]; live?: Record<string, unknown> }): WorkflowManager {
	const emitter = new EventEmitter();
	return Object.assign(emitter, {
		listRuns: () => opts.runs,
		getRun: (id: string) => opts.live?.[id],
	}) as unknown as WorkflowManager;
}

describe("renderPanel", () => {
	it("marks a paused run and counts finished history", () => {
		const manager = panelManager({
			runs: [
				{ runId: "a", workflowName: "paused-wf", status: "paused", agents: [] },
				{ runId: "b", workflowName: "old", status: "completed", agents: [] },
			],
		});
		const lines = renderPanel(manager, theme, 120);
		assert.ok(lines.some((l) => l.includes("⏸ paused-wf")));
		assert.ok(lines.some((l) => l.includes("1 finished kept in history")));
	});
});

describe("renderPanelDetailed", () => {
	it("renders nothing when no run is active or pending", () => {
		assert.deepEqual(renderPanelDetailed(panelManager({ runs: [] }), theme, 80, 8, 0), []);
	});

	it("falls back to the persisted summary when the run has no live snapshot", () => {
		const manager = panelManager({
			runs: [
				{
					runId: "p1",
					workflowName: "persisted-wf",
					status: "running",
					agents: [agentSnap(1, "done"), agentSnap(2, "running")],
					tokenUsage: { cost: 0.5 },
				},
			],
		});
		const lines = renderPanelDetailed(manager, theme, undefined, 8, 10);
		assert.match(lines.join("\n"), /◆ persisted-wf {2}1\/2 agents · \$0\.50/);
	});

	it("groups phases: declared, undeclared and unphased, with errors and the overflow line", () => {
		const agents = [
			agentSnap(1, "done", { phase: "Plan" }),
			agentSnap(2, "error", { phase: "Plan", model: "prov/model-x" }),
			agentSnap(3, "running", { phase: "Extra", tokens: 1_500_000 }),
			agentSnap(4, "queued"),
			agentSnap(5, "queued"),
		];
		const manager = panelManager({
			runs: [{ runId: "l1", workflowName: "live-wf", status: "paused", agents: [] }],
			live: {
				l1: { snapshot: { phases: ["Plan", "Empty"], agents, currentPhase: "Extra", tokenUsage: { cost: 1 } } },
			},
		});
		const out = renderPanelDetailed(manager, theme, 200, 1, 10).join("\n");
		assert.match(out, /✓ Plan {2}1\/2 agents · 1 errors/);
		assert.match(out, /▶ Extra/);
		assert.match(out, /\(no phase\)/);
		assert.match(out, /… 1 earlier agents/);
		assert.match(out, /· model-x/);
		assert.doesNotMatch(out, /Empty/);
	});

	it("shows a rate for a running run and a non-estimated one without the tilde", () => {
		const runs = [{ runId: "rate-live", workflowName: "w", status: "running", agents: [] }];
		const snap = (tokens: number) => ({ snapshot: { phases: [], agents: [agentSnap(1, "running", { tokens })] } });
		const live: Record<string, unknown> = { "rate-live": snap(1000) };
		const manager = panelManager({ runs, live });
		renderPanelDetailed(manager, theme, 200, 8, 1000);
		live["rate-live"] = snap(3000);
		const out = renderPanelDetailed(manager, theme, 200, 8, 2000).join("\n");
		assert.match(out, / 2000 tok\/s/);
		clearTokenSamples("rate-live");
	});

	it("marks an estimated rate with a tilde", () => {
		const runs = [{ runId: "rate-est", workflowName: "w", status: "running", agents: [] }];
		const snap = (tokens: number) => ({
			snapshot: { phases: [], agents: [agentSnap(1, "running", { tokenUsage: { total: tokens, estimated: true } })] },
		});
		const live: Record<string, unknown> = { "rate-est": snap(1000) };
		const manager = panelManager({ runs, live });
		renderPanelDetailed(manager, theme, 200, 8, 1000);
		live["rate-est"] = snap(3000);
		assert.match(renderPanelDetailed(manager, theme, 200, 8, 2000).join("\n"), /~2000 tok\/s/);
		clearTokenSamples("rate-est");
	});

	it("lists a finished run waiting on delivery as pending", () => {
		const manager = panelManager({
			runs: [
				{
					runId: "d1",
					workflowName: "done-wf",
					status: "completed",
					agents: [],
					pendingDelivery: { kind: "complete" },
				},
			],
		});
		const out = renderPanelDetailed(manager, theme, 120, 8, 0).join("\n");
		assert.match(out, /Workflows pending delivery \(1\)/);
		assert.match(out, /⏳ done-wf {2}completed, result delivery pending/);
	});
});

describe("installTaskPanel", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	function mount(loadSettings?: () => Record<string, unknown>, runs: Record<string, unknown>[] = []) {
		const manager = panelManager({ runs });
		let factory:
			| ((tui: unknown, theme: unknown) => { render(w: number): string[]; invalidate(): void; dispose(): void })
			| undefined;
		const ui = {
			setWidget: (_key: string, f: typeof factory) => {
				factory = f;
			},
		};
		installTaskPanel({} as ExtensionAPI, manager, ui as never, loadSettings ? { loadSettings } : {});
		const tui = { requestRender: vi.fn() };
		assert.ok(factory);
		const component = factory(tui, theme);
		return { manager, tui, component };
	}

	it("re-renders on run events, clears token samples at run end and disposes its listeners", () => {
		const { manager, tui, component } = mount();
		assert.equal(component.invalidate(), undefined);
		manager.emit("agentStart");
		assert.equal(tui.requestRender.mock.calls.length, 1);
		sampleTokens("ended", 10, 1);
		sampleTokens("ended", 90, 1001);
		assert.ok(tokensPerSecond("ended") > 0);
		manager.emit("complete", { runId: "ended" });
		assert.equal(tokensPerSecond("ended"), 0);
		component.dispose();
		manager.emit("agentStart");
		assert.equal(tui.requestRender.mock.calls.length, 2, "only the complete event rendered before dispose");
	});

	it("redraws every tick only while a run is active in detailed mode, tolerating a failing loader", () => {
		vi.useFakeTimers();
		const running = [{ runId: "t1", workflowName: "tick", status: "running", agents: [] }];
		const detailed = mount(() => ({ progressPanelMode: "detailed", progressPanelMaxAgents: 2 }), running);
		vi.advanceTimersByTime(2000);
		assert.equal(detailed.tui.requestRender.mock.calls.length, 1);
		assert.match(detailed.component.render(100).join("\n"), /tick/);
		detailed.component.dispose();

		const idle = mount(() => ({ progressPanelMode: "detailed" }), []);
		vi.advanceTimersByTime(2000);
		assert.equal(idle.tui.requestRender.mock.calls.length, 0, "no active run, no redraw");
		idle.component.dispose();

		const failing = mount(() => {
			throw new Error("settings unreadable");
		}, running);
		vi.advanceTimersByTime(2000);
		assert.equal(failing.tui.requestRender.mock.calls.length, 0, "unreadable settings stay compact");
		assert.match(failing.component.render(100).join("\n"), /◆ tick/);
		failing.component.dispose();
	});

	it("treats a loader that returns nothing as empty settings and caches it for a second", () => {
		vi.useFakeTimers();
		const loader = vi.fn(() => undefined as never);
		const { component } = mount(loader, [{ runId: "x", workflowName: "w", status: "running", agents: [] }]);
		component.render(80);
		component.render(80);
		assert.equal(loader.mock.calls.length, 1);
		vi.advanceTimersByTime(1500);
		component.render(80);
		assert.equal(loader.mock.calls.length, 2);
		component.dispose();
	});
});

// ─── Host session capture ─────────────────────────────────────────────────────

const SID = "host-sess";
type Msg = { customType: string; content: string; display: boolean; details?: unknown };
type SessionListener = (event: { type?: string; message?: unknown }) => void;

/** A host-shaped AgentSession whose JSONL file and branch the test controls. */
function hostSession(overrides: Record<string, unknown> = {}) {
	const dir = tempDir();
	const file = join(dir, "session.jsonl");
	writeFileSync(file, "\n");
	const branch: Array<{ id: string; type: string; customType: string; details?: unknown }> = [];
	const listeners = new Set<SessionListener>();
	const sent: Msg[] = [];
	const session: Record<string, unknown> = {
		isStreaming: false,
		isIdle: true,
		sessionManager: {
			persist: true,
			getSessionId: () => SID,
			getSessionName: () => "chat",
			isPersisted: () => true,
			getBranch: () => branch,
			getSessionFile: () => file,
		},
		subscribe: (listener: SessionListener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		sendCustomMessage: (message: Msg) => {
			sent.push(message);
			return Promise.resolve();
		},
		...overrides,
	};
	return {
		session,
		sent,
		branch,
		emit: (event: { type?: string; message?: unknown }) => {
			for (const listener of [...listeners]) listener(event);
		},
		persist(details: unknown) {
			const entry = { id: `e${branch.length}`, type: "custom_message", customType: "workflow-result", details };
			branch.push(entry);
			appendFileSync(file, `${JSON.stringify(entry)}\n`);
		},
	};
}

function captured(session: Record<string, unknown>) {
	_registerHostSessionForTests(session as never);
	const send = _getStealMapForTests().get(SID);
	assert.ok(send, "host session was captured");
	return send;
}
const deliver = (
	send: NonNullable<ReturnType<typeof _getStealMapForTests>["get"] extends (k: string) => infer R ? R : never>,
) =>
	send(
		{ customType: "workflow-result", content: "body", display: true, details: { deliveryId: "d1" } },
		{ triggerTurn: true, deliverAs: "followUp" },
	) as Promise<void>;
const ticks = async () => {
	for (let i = 0; i < 20; i++) await Promise.resolve();
};

describe("which host sessions are captured", () => {
	function stolen(session: Record<string, unknown>): boolean {
		_registerHostSessionForTests(session as never);
		return _getStealMapForTests().has(SID);
	}

	it("skips sessions that cannot carry a durable, extension-bearing delivery", () => {
		const base = hostSession().session;
		const sm = base.sessionManager as Record<string, unknown>;
		assert.equal(stolen({ ...base, sessionManager: undefined }), false, "no session manager");
		assert.equal(stolen({ ...base, sendCustomMessage: undefined }), false, "no sendCustomMessage");
		assert.equal(stolen({ ...base, sessionManager: { ...sm, persist: false } }), false, "persistence disabled");
		assert.equal(stolen({ ...base, sessionManager: { ...sm, isPersisted: () => false } }), false, "not persisted");
		assert.equal(stolen({ ...base, sessionManager: { ...sm, getSessionName: () => "workflow:child" } }), false);
		assert.equal(stolen({ ...base, _resourceLoader: { noExtensions: true } }), false, "extensions disabled");
	});

	it("tolerates a throwing session name and falls back to the on-disk or persist flags", () => {
		const base = hostSession().session;
		const sm = base.sessionManager as Record<string, unknown>;
		const noPersistedFn = { ...sm, isPersisted: undefined };
		const throwingName = {
			...base,
			sessionManager: {
				...noPersistedFn,
				getSessionName: () => {
					throw new Error("no name");
				},
				isSessionOnDisk: () => true,
			},
		};
		assert.equal(stolen(throwingName), true, "a lazily-created file that exists counts");
		_resetDeliveryRegistriesForTests();
		assert.equal(
			stolen({ ...base, sessionManager: { ...noPersistedFn, isSessionOnDisk: () => false } }),
			false,
			"not on disk yet",
		);
		assert.equal(stolen({ ...base, sessionManager: { ...noPersistedFn, persist: undefined } }), false, "persist unset");
	});

	it("rejects a session whose persistence probe throws", () => {
		const base = hostSession().session;
		const sm = base.sessionManager as Record<string, unknown>;
		let calls = 0;
		const flaky = {
			...base,
			sessionManager: {
				...sm,
				isPersisted: () => {
					calls++;
					if (calls > 1) throw new Error("second probe fails");
					return true;
				},
			},
		};
		assert.equal(stolen(flaky), false, "the later gate failing keeps the session out");
		const throwsAtOnce = {
			...base,
			sessionManager: {
				...sm,
				isPersisted: () => {
					throw new Error("first probe fails");
				},
			},
		};
		assert.equal(stolen(throwsAtOnce), false, "the first gate failing keeps the session out");
	});
});

describe("installHostSessionCapture", () => {
	afterEach(() => {
		installHostSessionCapture(AgentSession);
	});

	it("leaves a class without sendCustomMessage unpatched and patches one without a bind hook", async () => {
		class Bare {}
		installHostSessionCapture(Bare as never);
		assert.equal((Bare.prototype as Record<string, unknown>).sendCustomMessage, undefined);

		const original = vi.fn(() => Promise.resolve());
		class NoBind {
			sendCustomMessage = original;
		}
		const proto = NoBind.prototype as unknown as Record<string, unknown>;
		proto.sendCustomMessage = original;
		installHostSessionCapture(NoBind as never);
		assert.notEqual(proto.sendCustomMessage, original, "sendCustomMessage is patched");
		assert.equal(proto._bindExtensionCore, undefined, "no bind hook is invented");
	});
});

describe("captured send", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("forwards a message that carries no delivery id", async () => {
		const host = hostSession();
		const send = captured(host.session);
		await send({ customType: "x", content: "c", display: true }, { triggerTurn: false, deliverAs: "followUp" });
		await send(
			{ customType: "x", content: "c", display: true, details: { deliveryId: "" } },
			{ triggerTurn: false, deliverAs: "followUp" },
		);
		await send(
			{ customType: "x", content: "c", display: true, details: "nope" as never },
			{ triggerTurn: false, deliverAs: "followUp" },
		);
		assert.equal(host.sent.length, 3);
	});

	it("resolves at once when the entry is already on disk", async () => {
		const host = hostSession();
		host.persist({ deliveryId: "d1" });
		const send = captured(host.session);
		await deliver(send);
		assert.equal(host.sent.length, 0);
	});

	it("rejects when the host cannot confirm persistence", async () => {
		const host = hostSession({ subscribe: undefined });
		await assert.rejects(deliver(captured(host.session)), /cannot confirm/);
		_resetDeliveryRegistriesForTests();
		const unreadable = hostSession();
		(unreadable.session.sessionManager as Record<string, unknown>).getBranch = () => {
			throw new Error("history unreadable");
		};
		await assert.rejects(deliver(captured(unreadable.session)), /cannot confirm/);
	});

	it("sends once idle, then confirms from the persisted entry", async () => {
		const host = hostSession();
		const promise = deliver(captured(host.session));
		host.persist({ deliveryId: "d1" });
		await promise;
		assert.equal(host.sent.length, 1);
	});

	it("rejects when the host send settles without persisting, and when it rejects or throws", async () => {
		const settles = hostSession();
		await assert.rejects(deliver(captured(settles.session)), /settled without persisting/);
		_resetDeliveryRegistriesForTests();

		const rejects = hostSession({ sendCustomMessage: () => Promise.reject(new Error("host refused")) });
		await assert.rejects(deliver(captured(rejects.session)), /host refused/);
		_resetDeliveryRegistriesForTests();

		const persistedThenRejects = hostSession();
		persistedThenRejects.session.sendCustomMessage = () => {
			persistedThenRejects.persist({ deliveryId: "d1" });
			return Promise.reject(new Error("late failure"));
		};
		await deliver(captured(persistedThenRejects.session));
		_resetDeliveryRegistriesForTests();

		const throws = hostSession({
			sendCustomMessage: () => {
				throw new Error("sync failure");
			},
		});
		await assert.rejects(deliver(captured(throws.session)), /sync failure/);
		_resetDeliveryRegistriesForTests();

		const notThenable = hostSession({ sendCustomMessage: () => undefined });
		await assert.rejects(deliver(captured(notThenable.session)), /did not return a thenable/);
	});

	it("fails when the session identity changes before the send", async () => {
		const host = hostSession();
		let id = SID;
		(host.session.sessionManager as Record<string, unknown>).getSessionId = () => id;
		const send = captured(host.session);
		id = "someone-else";
		await assert.rejects(deliver(send), /identity changed/);
	});

	it("resolves without sending when the entry lands while the host is busy", async () => {
		let release: () => void = () => {};
		const host = hostSession({
			isStreaming: true,
			isIdle: false,
			waitForIdle: () => new Promise<void>((resolve) => (release = resolve)),
		});
		const promise = deliver(captured(host.session));
		host.persist({ deliveryId: "d1" });
		host.session.isStreaming = false;
		host.session.isIdle = true;
		release();
		await promise;
		assert.equal(host.sent.length, 0);
	});

	it("propagates a failing idle wait", async () => {
		const host = hostSession({
			isStreaming: true,
			isIdle: false,
			waitForIdle: () => Promise.reject(new Error("idle wait failed")),
		});
		await assert.rejects(deliver(captured(host.session)), /idle wait failed/);
	});

	it("confirms a started send from a message_end once the entry is on disk", async () => {
		const host = hostSession({ sendCustomMessage: () => new Promise<void>(() => {}) });
		const promise = deliver(captured(host.session));
		host.emit({ type: "message_end" });
		await ticks();
		host.persist({ deliveryId: "d1" });
		host.emit({ type: "message_end" });
		await promise;
	});

	it("works with a host whose subscribe returns no unsubscribe", async () => {
		const host = hostSession({ subscribe: () => undefined });
		const promise = deliver(captured(host.session));
		host.persist({ deliveryId: "d1" });
		await promise;
	});

	it("keeps no timer when the ack timeout is disabled", async () => {
		_setStreamingAckTimeoutForTests(0);
		const host = hostSession({ isStreaming: true, isIdle: false });
		const promise = deliver(captured(host.session));
		suspendSessionDelivery(SID);
		await assert.rejects(promise, /suspended/);

		_resetDeliveryRegistriesForTests();
		_setStreamingAckTimeoutForTests(0);
		const started = hostSession();
		started.session.sendCustomMessage = () => new Promise<void>(() => {});
		const second = deliver(captured(started.session));
		started.persist({ deliveryId: "d1" });
		started.emit({ type: "message_end" });
		await second;
	});

	it("can be cancelled while it subscribes", async () => {
		const host = hostSession({
			isStreaming: true,
			isIdle: false,
			subscribe: () => {
				suspendSessionDelivery(SID);
				return () => {};
			},
		});
		await assert.rejects(deliver(captured(host.session)), /suspended/);
	});

	it("times out an unstarted wait, but not one that started or was already settled", async () => {
		vi.useFakeTimers();
		_setStreamingAckTimeoutForTests(50);

		const idleTimeout = hostSession({ isStreaming: true, isIdle: false });
		const timedOut = deliver(captured(idleTimeout.session));
		const timedOutResult = assert.rejects(timedOut, /timed out waiting for an idle host/);
		vi.advanceTimersByTime(50);
		await timedOutResult;
		_resetDeliveryRegistriesForTests();
		_setStreamingAckTimeoutForTests(50);

		const persistedByTimeout = hostSession({ isStreaming: true, isIdle: false });
		const confirmed = deliver(captured(persistedByTimeout.session));
		persistedByTimeout.persist({ deliveryId: "d1" });
		vi.advanceTimersByTime(50);
		await confirmed;
		_resetDeliveryRegistriesForTests();
		_setStreamingAckTimeoutForTests(50);

		const cancelled = hostSession({ isStreaming: true, isIdle: false });
		const cancelledResult = assert.rejects(deliver(captured(cancelled.session)), /suspended/);
		vi.advanceTimersByTime(50);
		suspendSessionDelivery(SID);
		await cancelledResult;
		_resetDeliveryRegistriesForTests();
		_setStreamingAckTimeoutForTests(50);

		_setStreamingAckTimeoutForTests(50);
		const started = hostSession({ isStreaming: true, isIdle: false });
		let finishSend: () => void = () => {};
		started.session.sendCustomMessage = () => new Promise<void>((resolve) => (finishSend = resolve));
		const startedResult = deliver(captured(started.session));
		started.session.isStreaming = false;
		started.session.isIdle = true;
		started.emit({ type: "agent_settled" });
		vi.advanceTimersByTime(50);
		await ticks();
		started.persist({ deliveryId: "d1" });
		finishSend();
		await startedResult;
	});
});

describe("sessionFileContainsEntry", () => {
	afterEach(() => {
		fsHooks.failFstat = false;
	});

	it("is false for an unreadable file", () => {
		assert.equal(sessionFileContainsEntry(join(tempDir(), "missing.jsonl"), { a: 1 }), false);
	});

	it("finds entries after an earlier scan, before the cached offset, and survives eviction", () => {
		const dir = tempDir();
		const first = join(dir, "first.jsonl");
		const entry = { id: "e1", n: 1 };
		writeFileSync(first, `\n${JSON.stringify({ id: "e0" })}\n`);
		assert.equal(sessionFileContainsEntry(first, entry), false);
		appendFileSync(first, `${JSON.stringify(entry)}\n`);
		assert.equal(sessionFileContainsEntry(first, entry), true);
		// Past the 128-file cap the oldest remembered offset is evicted; results stay correct.
		for (let i = 0; i < 130; i++) {
			const file = join(dir, `bulk-${i}.jsonl`);
			writeFileSync(file, `\n${JSON.stringify({ i })}\n`);
			assert.equal(sessionFileContainsEntry(file, { i }), true);
		}
		assert.equal(sessionFileContainsEntry(first, entry), true);
	});

	it("still scans when the file size cannot be read", () => {
		const file = join(tempDir(), "s.jsonl");
		writeFileSync(file, `\n${JSON.stringify({ k: 1 })}\n`);
		fsHooks.failFstat = true;
		assert.equal(sessionFileContainsEntry(file, { k: 1 }), true);
	});
});

// ─── Result delivery ──────────────────────────────────────────────────────────

type State = Record<string, unknown> & {
	runId: string;
	pendingDelivery?: { kind: string; deliveryId?: string; text?: string };
};
type SendFn = (message: Msg, options: unknown) => unknown;

/**
 * A manager double with in-memory persistence. `persistence` picks the surface: `full` has the lightweight
 * metadata calls, `basic` only load/save/list, `none` has no persistence at all.
 */
function makeEnv(
	opts: { persistence?: "full" | "basic" | "none"; sessionId?: string | undefined; live?: boolean } = {},
) {
	const persistenceKind = opts.persistence ?? "full";
	const sessionId = "sessionId" in opts ? opts.sessionId : "s1";
	const runs = new Map<string, Record<string, any>>();
	const disk = new Map<string, State>();
	const warnings: string[] = [];
	const sends: Msg[] = [];
	const manager = new EventEmitter() as EventEmitter & Record<string, any>;
	manager.getRun = (id: string) => runs.get(id);
	if (sessionId !== undefined) manager.getSessionId = () => sessionId;
	if (opts.live !== false) manager.listLiveRuns = () => [...runs.values()];

	const persistence: Record<string, any> = {
		getRunsDir: () => "/runs",
		load: (id: string) => disk.get(id) ?? null,
		save: (state: State) => {
			disk.set(state.runId, { ...state });
		},
		list: () => [...disk.values()],
	};
	if (persistenceKind === "full") {
		persistence.exportResult = (id: string) => `/runs/${id}.result.json`;
		persistence.loadPreview = (id: string) => disk.get(id) ?? null;
		persistence.updateMetadata = (id: string, patch: Record<string, unknown>, expected?: string) => {
			const state = disk.get(id);
			if (!state) return false;
			if (expected && state.pendingDelivery?.deliveryId && state.pendingDelivery.deliveryId !== expected) return false;
			const next = { ...state, ...patch } as State;
			if ("pendingDelivery" in patch && patch.pendingDelivery === undefined) delete next.pendingDelivery;
			disk.set(id, next);
			return true;
		};
	}
	manager.getPersistence = persistenceKind === "none" ? () => undefined : () => persistence;

	const send = vi.fn<SendFn>((message: Msg) => {
		sends.push(message);
		return Promise.resolve();
	});
	const handlers = new Map<string, Array<(...args: any[]) => unknown>>();
	const pi = {
		events: { emit: vi.fn() },
		on: (event: string, handler: (...args: any[]) => unknown) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		sendMessage: vi.fn(),
	};
	const env = {
		runs,
		disk,
		warnings,
		sends,
		manager,
		persistence,
		send,
		pi,
		handlers,
		addRun(runId = "r1", extra: Record<string, unknown> = {}) {
			const run: Record<string, any> = {
				runId,
				background: true,
				sessionId,
				status: "completed",
				snapshot: { name: "wf", agentCount: 1, phases: [], logs: [] },
				result: { result: "ok", agentCount: 1 },
				startedAt: new Date(),
				...extra,
			};
			runs.set(runId, run);
			return run;
		},
		addDisk(runId: string, extra: Record<string, unknown> = {}): State {
			const state: State = {
				runId,
				workflowName: "disk-wf",
				sessionId,
				status: "completed",
				result: "disk result",
				pendingDelivery: { kind: "complete" },
				...extra,
			};
			disk.set(runId, state);
			return state;
		},
		install(options: { loadSettings?: () => Record<string, unknown> } = {}) {
			installResultDelivery(pi as unknown as ExtensionAPI, manager as unknown as WorkflowManager, options as never);
		},
		bind(options: Record<string, unknown> = {}) {
			bindSessionDelivery("s1", pi as unknown as ExtensionAPI, {
				stableSend: send as never,
				manager: manager as unknown as WorkflowManager,
				reportWarning: (m: string) => warnings.push(m),
				...options,
			});
		},
		complete(runId = "r1") {
			manager.emit("complete", { runId });
		},
	};
	return env;
}

describe("background delivery", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("delivers a completed run once, clears its marker and passes the loader's size cap", async () => {
		const env = makeEnv();
		const run = env.addRun("r1", { result: { result: { blob: "z".repeat(900) }, agentCount: 1 } });
		env.disk.set("r1", { runId: "r1", pendingDelivery: undefined } as State);
		env.install({ loadSettings: () => ({ deliveredResultMaxChars: 50 }) });
		env.bind();
		env.complete();
		await ticks();
		assert.equal(env.sends.length, 1);
		assert.match(env.sends[0]?.content ?? "", /truncated/);
		assert.match(env.sends[0]?.content ?? "", /Full result: \/runs\/r1\.result\.json/);
		assert.equal(run.pendingDelivery, undefined);
	});

	it("falls back to the default size cap when the settings loader throws", async () => {
		const env = makeEnv();
		env.addRun("r1", { result: { result: { blob: "z".repeat(900) }, agentCount: 1 } });
		env.install({
			loadSettings: () => {
				throw new Error("settings unreadable");
			},
		});
		env.bind();
		env.complete();
		await ticks();
		assert.match(env.sends[0]?.content ?? "", /truncated/);
	});

	it("reuses the delivery id for an identical text marker and mints a new one for new text", async () => {
		const env = makeEnv({ persistence: "basic" });
		env.addRun("r1");
		env.install();
		// No endpoint: the marker stays pending, so the second event sees the first marker.
		env.manager.emit("error", { runId: "r1", error: { message: "boom" } });
		const first = env.runs.get("r1")?.pendingDelivery;
		env.manager.emit("error", { runId: "r1", error: { message: "boom" } });
		assert.equal(env.runs.get("r1")?.pendingDelivery?.deliveryId, first.deliveryId);
		env.manager.emit("error", { runId: "r1" });
		const changed = env.runs.get("r1")?.pendingDelivery;
		assert.notEqual(changed.deliveryId, first.deliveryId);
		assert.match(changed.text, /failed: unknown error/);
		env.manager.emit("complete", { runId: "r1" });
		assert.equal(env.runs.get("r1")?.pendingDelivery.kind, "complete");
	});

	it("announces only usage-limit pauses and names the cause and reset hint when present", async () => {
		const env = makeEnv();
		env.addRun("r1", { status: "paused" });
		env.install();
		env.bind();
		env.manager.emit("paused", { runId: "r1" });
		env.manager.emit("paused", { runId: "r1", reason: "usage_limit" });
		await ticks();
		assert.equal(env.sends.length, 1);
		assert.match(env.sends[0]?.content ?? "", /paused: provider usage limit reached\. Completed steps/);
		env.runs.get("r1")!.pendingDelivery = undefined;
		env.manager.emit("paused", {
			runId: "r1",
			reason: "usage_limit",
			error: { message: "quota" },
			resetHint: "Resets in 1h",
		});
		await ticks();
		assert.match(env.sends[1]?.content ?? "", /paused: quota \(Resets in 1h\)\./);
	});

	it("ignores foreground runs", async () => {
		const env = makeEnv();
		env.addRun("r1", { background: false });
		env.install();
		env.bind();
		env.complete();
		env.manager.emit("error", { runId: "r1" });
		env.manager.emit("paused", { runId: "r1", reason: "usage_limit" });
		await ticks();
		assert.equal(env.sends.length, 0);
	});

	it("keeps the marker and sends nothing when the run has no session", async () => {
		const env = makeEnv({ sessionId: undefined });
		const run = env.addRun("r1");
		env.install();
		env.complete();
		await ticks();
		assert.ok(run.pendingDelivery);
		assert.equal(env.sends.length, 0);
	});
});

describe("delivery failure handling", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	/** Make clearing the marker (the update with no pending marker) fail until `fixed.ok` flips. */
	function breakClear(env: ReturnType<typeof makeEnv>) {
		const fixed = { ok: false };
		const original = env.persistence.updateMetadata;
		env.persistence.updateMetadata = (id: string, patch: Record<string, unknown>, expected?: string) => {
			if (!fixed.ok && "pendingDelivery" in patch && patch.pendingDelivery === undefined) {
				throw new Error("disk went away");
			}
			return original(id, patch, expected);
		};
		return fixed;
	}

	it("retries a failed marker clear on a backoff, gives up, and recovers on rebind", async () => {
		vi.useFakeTimers();
		const env = makeEnv();
		const run = env.addRun();
		env.disk.set("r1", { runId: "r1", pendingDelivery: undefined } as State);
		const fixed = breakClear(env);
		env.install();
		env.bind();
		env.complete();
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(env.sends.length, 1);
		assert.ok(run.pendingDelivery, "marker retained");
		assert.match(env.warnings[0] ?? "", /pending marker could not be cleared/);
		for (const delay of [250, 1000, 4000]) await vi.advanceTimersByTimeAsync(delay);
		await vi.advanceTimersByTimeAsync(10_000);
		assert.equal(env.sends.length, 1, "already delivered: only the clear is retried, never a second send");
		fixed.ok = true;
		env.bind();
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(env.sends.length, 2, "a new generation re-sends");
		assert.equal(run.pendingDelivery, undefined);
	});

	it("clears an already-delivered marker on the next retry once the disk recovers", async () => {
		vi.useFakeTimers();
		const env = makeEnv();
		const run = env.addRun();
		env.disk.set("r1", { runId: "r1", pendingDelivery: undefined } as State);
		const fixed = breakClear(env);
		env.install();
		env.bind();
		env.complete();
		await vi.advanceTimersByTimeAsync(0);
		fixed.ok = true;
		await vi.advanceTimersByTimeAsync(250);
		assert.equal(env.sends.length, 1);
		assert.equal(run.pendingDelivery, undefined);
	});

	it("re-flushes when an older send's clear is stale", async () => {
		const env = makeEnv();
		const run = env.addRun();
		env.disk.set("r1", { runId: "r1", pendingDelivery: undefined } as State);
		let stale = true;
		const original = env.persistence.updateMetadata;
		env.persistence.updateMetadata = (id: string, patch: Record<string, unknown>, expected?: string) => {
			if (stale && "pendingDelivery" in patch && patch.pendingDelivery === undefined) {
				stale = false;
				return false;
			}
			return original(id, patch, expected);
		};
		env.install();
		env.bind();
		env.complete();
		await ticks();
		assert.equal(env.sends.length, 2, "the newer marker is flushed after the stale ack");
		assert.equal(run.pendingDelivery, undefined);
	});

	it("does not re-flush a stale ack when the endpoint has no manager", async () => {
		const env = makeEnv();
		env.addRun();
		env.disk.set("r1", { runId: "r1", pendingDelivery: undefined } as State);
		env.persistence.updateMetadata = (_id: string, patch: Record<string, unknown>) =>
			!("pendingDelivery" in patch && patch.pendingDelivery === undefined);
		env.install();
		bindSessionDelivery("s1", env.pi as unknown as ExtensionAPI, { stableSend: env.send as never });
		env.complete();
		await ticks();
		assert.equal(env.sends.length, 1);
	});

	it("treats a vanished persisted run as a failed clear and an other-id marker as stale", async () => {
		const env = makeEnv({ persistence: "basic" });
		const run = env.addRun();
		env.persistence.load = () => null;
		env.install();
		env.bind();
		env.complete();
		await ticks();
		assert.ok(run.pendingDelivery, "load() found no record: the clear failed, marker stays");
		assert.match(env.warnings[0] ?? "", /could not be cleared/);

		const second = makeEnv({ persistence: "basic" });
		const other = second.addRun();
		second.install();
		let tampered = false;
		second.bind({
			stableSend: (message: Msg) => {
				second.sends.push(message);
				if (!tampered) {
					tampered = true;
					second.disk.set("r1", {
						runId: "r1",
						pendingDelivery: { kind: "complete", deliveryId: "a-newer-delivery" },
					} as State);
				}
				return Promise.resolve();
			},
		});
		second.complete();
		await ticks();
		assert.equal(second.sends.length, 2, "the stale ack leaves the marker and the newer one is re-flushed");
		assert.equal(other.pendingDelivery, undefined);
	});

	it("keeps a disk marker the live run does not own until the delivery lands", async () => {
		const env = makeEnv();
		env.addRun("r1");
		env.addDisk("r1", { pendingDelivery: { kind: "complete", deliveryId: "disk-owned" } });
		env.install();
		let markerAtSend: unknown = "unset";
		env.bind({
			stableSend: (message: Msg) => {
				markerAtSend = env.disk.get("r1")?.pendingDelivery;
				env.sends.push(message);
				return Promise.resolve();
			},
		});
		await ticks();
		assert.equal(env.sends.length, 1);
		assert.deepEqual(markerAtSend, { kind: "complete", deliveryId: "disk-owned" });
		assert.equal(env.disk.get("r1")?.pendingDelivery, undefined, "acknowledged after delivery");
	});

	it("clears through basic persistence, with or without a stored marker", async () => {
		const env = makeEnv({ persistence: "basic" });
		const run = env.addRun();
		env.install();
		env.bind();
		env.disk.set("r1", { runId: "r1" } as State);
		env.complete();
		await ticks();
		assert.equal(run.pendingDelivery, undefined);
		assert.equal(env.disk.get("r1")?.pendingDelivery, undefined);
	});

	it("reports a vanished record with no preview as failed and one with a preview as stale", async () => {
		const env = makeEnv();
		const run = env.addRun();
		env.persistence.updateMetadata = () => false;
		env.persistence.loadPreview = undefined;
		env.install();
		env.bind();
		env.complete();
		await ticks();
		assert.ok(run.pendingDelivery);
		assert.match(env.warnings[0] ?? "", /could not be cleared/);
	});

	it("warns without a session id when neither the run nor the manager knows one", async () => {
		const env = makeEnv({ sessionId: undefined });
		env.addDisk("d1", { sessionId: "s1" });
		env.persistence.updateMetadata = (_id: string, patch: Record<string, unknown>) => {
			if ("pendingDelivery" in patch && patch.pendingDelivery === undefined) throw new Error("no disk");
			return true;
		};
		bindSessionDelivery("s1", env.pi as unknown as ExtensionAPI, {
			stableSend: env.send as never,
			manager: env.manager as unknown as WorkflowManager,
			reportWarning: (m) => env.warnings.push(m),
		});
		await ticks();
		assert.equal(env.sends.length, 1);
		assert.deepEqual(env.warnings, [], "there is no endpoint to warn through");
	});

	it("warns once about a non-thenable send, a throwing send and a non-Error rejection", async () => {
		const cases: [string, SendFn, RegExp][] = [
			["void", () => undefined, /did not return a thenable/],
			[
				"throw",
				() => {
					throw "kaboom";
				},
				/remains pending: kaboom/,
			],
			["reject", () => Promise.reject("nope"), /remains pending: nope/],
		];
		for (const [, send, expected] of cases) {
			vi.useFakeTimers();
			_resetDeliveryRegistriesForTests();
			const env = makeEnv();
			const run = env.addRun();
			env.install();
			env.bind({ stableSend: send });
			env.complete();
			await vi.advanceTimersByTimeAsync(0);
			assert.match(env.warnings[0] ?? "", expected);
			assert.ok(run.pendingDelivery);
			vi.clearAllTimers();
			vi.useRealTimers();
		}
	});

	it("retries a failing send on a bounded backoff, then stops", async () => {
		vi.useFakeTimers();
		const env = makeEnv();
		env.addRun();
		env.install();
		env.bind({ stableSend: vi.fn(() => Promise.reject(new Error("host busy"))) });
		const failing = vi.fn(() => Promise.reject(new Error("host busy")));
		env.bind({ stableSend: failing });
		env.complete();
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(failing.mock.calls.length, 1);
		await vi.advanceTimersByTimeAsync(250);
		await vi.advanceTimersByTimeAsync(1000);
		await vi.advanceTimersByTimeAsync(4000);
		assert.equal(failing.mock.calls.length, 4);
		await vi.advanceTimersByTimeAsync(60_000);
		assert.equal(failing.mock.calls.length, 4, "retries are bounded");
	});

	it("does not double-schedule a pending retry and drops a retry whose marker was cleared elsewhere", async () => {
		vi.useFakeTimers();
		const env = makeEnv();
		const run = env.addRun();
		const failing = vi.fn(() => Promise.reject(new Error("host busy")));
		env.install();
		env.bind({ stableSend: failing });
		env.complete();
		await vi.advanceTimersByTimeAsync(0);
		env.complete();
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(failing.mock.calls.length, 2, "a second completion sends again but keeps one timer");
		run.pendingDelivery = undefined;
		env.disk.delete("r1");
		env.bind({ stableSend: failing });
		await vi.advanceTimersByTimeAsync(10_000);
		assert.equal(failing.mock.calls.length, 2, "the stale generation's timer sends nothing");
	});

	it("lets a rebind supersede an older generation's retry timer", async () => {
		vi.useFakeTimers();
		const env = makeEnv();
		env.addRun();
		const failing = vi.fn(() => Promise.reject(new Error("host busy")));
		env.install();
		env.bind({ stableSend: failing });
		env.complete();
		await vi.advanceTimersByTimeAsync(0);
		env.bind({ stableSend: failing });
		await vi.advanceTimersByTimeAsync(0);
		const before = failing.mock.calls.length;
		await vi.advanceTimersByTimeAsync(250);
		assert.equal(failing.mock.calls.length, before + 1, "only the replacing retry fires");
	});

	it("defers delivery and retries when the pending marker cannot be saved", async () => {
		vi.useFakeTimers();
		const env = makeEnv();
		const run = env.addRun();
		const broken = { on: true };
		env.persistence.updateMetadata = () => {
			if (broken.on) throw new Error("read-only disk");
			return true;
		};
		env.persistence.load = () => {
			throw new Error("read-only disk");
		};
		env.install();
		env.bind();
		env.complete();
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(env.sends.length, 0, "never delivers without a durable marker");
		assert.match(env.warnings[0] ?? "", /marker could not be saved/);
		broken.on = false;
		await vi.advanceTimersByTimeAsync(250);
		assert.equal(env.sends.length, 1);
		assert.equal(run.pendingDelivery, undefined);
	});

	it("does not schedule a retry for an unsaved marker when no endpoint is live", async () => {
		vi.useFakeTimers();
		const env = makeEnv();
		env.addRun();
		env.persistence.updateMetadata = () => {
			throw new Error("read-only disk");
		};
		env.persistence.load = () => {
			throw new Error("read-only disk");
		};
		env.install();
		env.complete();
		suspendSessionDelivery("s1");
		await vi.advanceTimersByTimeAsync(5000);
		assert.equal(env.sends.length, 0);
		env.bind({ manager: undefined });
		suspendResultDelivery(env.manager as unknown as WorkflowManager);
		env.complete();
		await vi.advanceTimersByTimeAsync(5000);
		assert.equal(env.sends.length, 0);
	});

	it("delivers with no persistence at all, leaving no result path", async () => {
		const env = makeEnv({ persistence: "none" });
		const run = env.addRun();
		env.install();
		env.bind();
		env.complete();
		await ticks();
		assert.equal(env.sends.length, 1);
		assert.doesNotMatch(env.sends[0]?.content ?? "", /Full result/);
		assert.equal(run.pendingDelivery, undefined);
	});
});

describe("session binding and flush", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("ignores an empty id, a mismatching live id and tolerates a throwing one", () => {
		const env = makeEnv();
		const pi = env.pi as unknown as ExtensionAPI;
		bindSessionDelivery("", pi);
		bindSessionDelivery("s1", pi, { sessionManager: { getSessionId: () => "other" }, stableSend: env.send as never });
		resumeSessionDelivery("s1");
		assert.equal(_getSessionDeliveryEndpointForTests("s1"), undefined, "mismatch means no endpoint");
		bindSessionDelivery("s1", pi, {
			sessionManager: {
				getSessionId: () => {
					throw new Error("gone");
				},
			},
			stableSend: env.send as never,
		});
		assert.equal(_getSessionDeliveryEndpointForTests("s1")?.hasSend, true);
	});

	it("binds with defaults and no manager, keeping the previous manager on rebind", async () => {
		const env = makeEnv();
		env.addRun("r1", { pendingDelivery: { kind: "complete", deliveryId: "id-1" } });
		bindSessionDelivery("s1", env.pi as unknown as ExtensionAPI);
		assert.equal(env.sends.length, 0);
		env.bind();
		await ticks();
		assert.equal(env.sends.length, 1);
		env.runs.get("r1")!.pendingDelivery = { kind: "complete", deliveryId: "id-2" };
		bindSessionDelivery("s1", env.pi as unknown as ExtensionAPI, { stableSend: env.send as never });
		await ticks();
		assert.equal(env.sends.length, 2, "the earlier manager still flushes");
	});

	it("cancels an unsent wait when the session rebinds", async () => {
		const env = makeEnv();
		env.addRun("r1", { pendingDelivery: { kind: "complete", deliveryId: "id-1" } });
		const host = hostSession({ isStreaming: true, isIdle: false });
		_registerHostSessionForTests(host.session as never);
		const hostSend = _getStealMapForTests().get(SID) as never;
		bindSessionDelivery(SID, env.pi as unknown as ExtensionAPI, {
			manager: env.manager as unknown as WorkflowManager,
			stableSend: hostSend,
		});
		env.runs.get("r1")!.sessionId = SID;
		resumeSessionDelivery(SID);
		bindSessionDelivery(SID, env.pi as unknown as ExtensionAPI, { stableSend: env.send as never });
		await ticks();
		assert.equal(env.sends.length, 1, "the replacement generation delivered instead");
	});

	it("suspends, resumes and drops delivery state", async () => {
		vi.useFakeTimers();
		const env = makeEnv();
		const run = env.addRun();
		env.disk.set("r1", { runId: "r1", pendingDelivery: undefined } as State);
		const fixed = { ok: false };
		const original = env.persistence.updateMetadata;
		env.persistence.updateMetadata = (id: string, patch: Record<string, unknown>, expected?: string) => {
			if (!fixed.ok && "pendingDelivery" in patch && patch.pendingDelivery === undefined) throw new Error("x");
			return original(id, patch, expected);
		};
		env.install();
		env.bind();
		env.complete();
		await vi.advanceTimersByTimeAsync(0);
		suspendResultDelivery(env.manager as unknown as WorkflowManager);
		await vi.advanceTimersByTimeAsync(5000);
		assert.equal(env.sends.length, 1, "suspending cancels the pending clear retry");
		assert.equal(_getSessionDeliveryEndpointForTests("s1")?.suspended, true);
		fixed.ok = true;
		resumeSessionDelivery(undefined);
		resumeSessionDelivery("unknown");
		resumeResultDelivery(env.manager as unknown as WorkflowManager);
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(_getSessionDeliveryEndpointForTests("s1")?.suspended, false);
		assert.equal(run.pendingDelivery, undefined);

		suspendSessionDelivery(undefined);
		suspendSessionDelivery("unknown");
		dropSessionDelivery(undefined);
		dropSessionDelivery("s1");
		assert.equal(_getSessionDeliveryEndpointForTests("s1"), undefined);
	});

	it("forgets an ACKed-but-uncleared delivery when the session is dropped", async () => {
		vi.useFakeTimers();
		const env = makeEnv();
		env.addRun();
		env.disk.set("r1", { runId: "r1", pendingDelivery: undefined } as State);
		env.persistence.updateMetadata = (_id: string, patch: Record<string, unknown>) => {
			if ("pendingDelivery" in patch && patch.pendingDelivery === undefined) throw new Error("x");
			return true;
		};
		env.install();
		env.bind();
		env.complete();
		await vi.advanceTimersByTimeAsync(0);
		dropSessionDelivery("s1");
		env.bind();
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(env.sends.length, 2, "the dropped state does not suppress the re-send");
	});

	it("resumes with an explicit manager and a manager-less endpoint", async () => {
		const env = makeEnv();
		env.addRun("r1", { pendingDelivery: { kind: "complete", deliveryId: "id-1" } });
		bindSessionDelivery("s1", env.pi as unknown as ExtensionAPI, { stableSend: env.send as never });
		resumeSessionDelivery("s1");
		assert.equal(env.sends.length, 0);
		resumeSessionDelivery("s1", env.manager as unknown as WorkflowManager);
		await ticks();
		assert.equal(env.sends.length, 1);
	});

	it("flushes only this session's live and disk markers, giving identity to legacy ones", async () => {
		const env = makeEnv();
		env.addRun("mine", { sessionId: "s1", pendingDelivery: { kind: "complete", deliveryId: "m" } });
		env.addRun("foreign", { sessionId: "elsewhere", pendingDelivery: { kind: "complete" } });
		env.addRun("unowned", { sessionId: undefined, pendingDelivery: { kind: "complete", deliveryId: "u" } });
		env.addRun("clean", { sessionId: "s1" });
		env.addDisk("disk-mine", { workflowName: "dm" });
		env.addDisk("disk-foreign", { sessionId: "elsewhere" });
		env.addDisk("disk-clean", { pendingDelivery: undefined });
		env.addDisk("disk-live", { pendingDelivery: { kind: "complete", deliveryId: "has-id" } });
		env.runs.set("disk-live", {
			runId: "disk-live",
			sessionId: "s1",
			pendingDelivery: { kind: "complete" },
			snapshot: { name: "w" },
		});
		env.bind();
		await ticks();
		const bodies = env.sends.map((m) => m.content);
		assert.equal(bodies.length, 4, bodies.join("|"));
		assert.equal(env.runs.get("unowned")?.sessionId, "s1", "a null-session run of this manager is claimed");
		assert.ok(bodies.some((b) => b.includes('"dm"') || b.includes("disk-wf")));
		assert.ok(env.runs.get("foreign")?.pendingDelivery, "foreign run untouched");
	});

	it("assigns an id to a legacy marker through each persistence surface and refuses a failed save", async () => {
		const full = makeEnv();
		full.addDisk("legacy");
		full.bind();
		await ticks();
		assert.equal(full.sends.length, 1);
		assert.ok(full.sends[0]?.details);

		const basic = makeEnv({ persistence: "basic" });
		basic.addDisk("legacy");
		basic.bind();
		await ticks();
		assert.equal(basic.sends.length, 1);

		const failing = makeEnv();
		failing.addDisk("legacy");
		failing.persistence.updateMetadata = () => false;
		failing.bind();
		await ticks();
		assert.equal(failing.sends.length, 0);
		assert.match(failing.warnings[0] ?? "", /marker could not be saved/);
	});

	it("skips flushing for a manager with no live-run or persistence surface", () => {
		const env = makeEnv({ live: false });
		delete env.manager.getPersistence;
		env.bind();
		assert.equal(env.sends.length, 0);
		const throwing = makeEnv();
		throwing.manager.listLiveRuns = () => {
			throw new Error("stub");
		};
		throwing.persistence.list = () => {
			throw new Error("stub");
		};
		throwing.bind();
		assert.equal(throwing.sends.length, 0);
	});

	it("skips a delivery that is already in flight and survives a missing persisted session id", async () => {
		const env = makeEnv();
		env.addRun("r1", { pendingDelivery: { kind: "complete", deliveryId: "id-1" } });
		let resolveSend: () => void = () => {};
		env.bind({
			stableSend: (m: Msg) => {
				env.sends.push(m);
				return new Promise<void>((resolve) => (resolveSend = resolve));
			},
		});
		resumeSessionDelivery("s1");
		assert.equal(env.sends.length, 1, "the in-flight lock stops a second send");
		resolveSend();
		await ticks();
		assert.equal(env.runs.get("r1")?.pendingDelivery, undefined);
	});

	it("hands off to a newer endpoint after a send settles on an old one", async () => {
		const env = makeEnv();
		env.addRun("r1", { pendingDelivery: { kind: "complete", deliveryId: "id-1" } });
		const resolvers: Array<() => void> = [];
		env.bind({
			stableSend: () => new Promise<void>((resolve) => resolvers.push(resolve)),
		});
		env.bind();
		assert.equal(env.sends.length, 0, "the in-flight lock blocks the rebind flush");
		for (const resolve of resolvers) resolve();
		await ticks();
		assert.equal(env.sends.length, 1, "the new endpoint delivers once the old send settles");
	});

	it("flushes a disk-only delivery whose live run carries no marker, with no resolvable owner", async () => {
		const env = makeEnv({ sessionId: undefined });
		env.addDisk("d1", { sessionId: "s1" });
		env.runs.set("d1", { runId: "d1", snapshot: { name: "w" }, status: "completed" });
		delete env.persistence.updateMetadata;
		delete env.persistence.loadPreview;
		env.persistence.load = (id: string) => (id === "d1" ? null : (env.disk.get(id) ?? null));
		env.bind();
		await ticks();
		assert.equal(env.sends.length, 1);
	});
});

describe("lifecycle events and turn_end", () => {
	function lifecycle(env: ReturnType<typeof makeEnv>) {
		return env.pi.events.emit.mock.calls.map((c) => c[1] as Record<string, unknown>);
	}

	it("emits lifecycle events for background runs and for persisted runs, and nothing for unknown ones", () => {
		const env = makeEnv();
		env.addRun("bg");
		env.addRun("fg", { background: false });
		env.addDisk("persisted", { workflowName: "persisted-wf" });
		env.install();
		env.manager.emit("started", { runId: "bg" });
		env.manager.emit("started", { runId: "fg" });
		env.manager.emit("paused", { runId: "persisted" });
		env.manager.emit("resumed", { runId: "ghost" });
		const events = lifecycle(env);
		assert.deepEqual(
			events.map((e) => [e.status, e.runId, e.name]),
			[
				["started", "bg", "wf"],
				["paused", "persisted", "persisted-wf"],
			],
		);
		env.addDisk("no-preview", { sessionId: undefined });
		delete env.persistence.loadPreview;
		env.manager.emit("stopped", { runId: "no-preview" });
		assert.equal(lifecycle(env).length, 3);
		assert.equal("sessionId" in (lifecycle(env)[2] ?? {}), false, "no session id is omitted, not undefined");
	});

	it("installs once per manager and refreshes the routing pointers of a live endpoint", async () => {
		const env = makeEnv();
		env.addRun("r1");
		env.bind({ manager: undefined });
		env.install({ loadSettings: () => ({ deliveredResultMaxChars: 5 }) });
		env.install({ loadSettings: () => ({ deliveredResultMaxChars: 5 }) });
		env.complete();
		await ticks();
		assert.equal(env.sends.length, 1, "a doubly installed manager still delivers once");
		assert.match(env.sends[0]?.content ?? "", /ok/);
	});

	it("keeps the endpoint's settings loader when a reinstall passes none", () => {
		const env = makeEnv();
		const loader = vi.fn(() => ({}));
		env.bind({ manager: undefined, loadSettings: loader });
		env.install();
		env.install();
		assert.equal(loader.mock.calls.length, 0);
	});

	function turnEnd(env: ReturnType<typeof makeEnv>) {
		const handler = env.handlers.get("turn_end")?.[0];
		assert.ok(handler, "turn_end handler registered");
		return handler;
	}

	it("flushes on turn_end through the session manager, the manager, or nothing", async () => {
		const env = makeEnv();
		env.addRun("r1", { pendingDelivery: { kind: "complete", deliveryId: "id-1" } });
		env.install();
		env.bind();
		const handler = turnEnd(env);
		handler({}, undefined);
		await ticks();
		assert.equal(env.sends.length, 1, "falls back to the manager's session id");

		env.runs.get("r1")!.pendingDelivery = { kind: "complete", deliveryId: "id-2" };
		handler(
			{},
			{
				sessionManager: {
					getSessionId: () => {
						throw new Error("torn down");
					},
				},
			},
		);
		await ticks();
		assert.equal(env.sends.length, 2, "a throwing session manager falls back too");

		const unbound = makeEnv({ sessionId: undefined });
		unbound.install();
		turnEnd(unbound)({}, {});
		assert.equal(unbound.sends.length, 0, "no session id, nothing to flush");
	});

	it("probes for a send on turn_end only when the endpoint lacks one", async () => {
		const env = makeEnv();
		env.install();
		const handler = turnEnd(env);
		handler({}, { sessionManager: { getSessionId: () => "fresh" } });
		assert.equal(env.pi.sendMessage.mock.calls.length, 1, "the probe was attempted");
		assert.equal(
			_getSessionDeliveryEndpointForTests("fresh"),
			undefined,
			"a probe that captured nothing binds nothing",
		);
	});

	it("does nothing on turn_end after the registry was reset", () => {
		const env = makeEnv();
		env.install();
		const handler = turnEnd(env);
		_resetDeliveryRegistriesForTests();
		handler({}, { sessionManager: { getSessionId: () => "s1" } });
		assert.equal(env.pi.sendMessage.mock.calls.length, 0);
	});

	it("registers one turn_end handler per pi, tracking the latest manager", () => {
		const env = makeEnv();
		const other = makeEnv();
		env.install();
		installResultDelivery(env.pi as unknown as ExtensionAPI, other.manager as unknown as WorkflowManager);
		assert.equal(env.handlers.get("turn_end")?.length, 1);
	});
});

describe("remaining delivery edges", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	function breakClear(env: ReturnType<typeof makeEnv>) {
		const fixed = { ok: false };
		const original = env.persistence.updateMetadata;
		env.persistence.updateMetadata = (id: string, patch: Record<string, unknown>, expected?: string) => {
			if (!fixed.ok && "pendingDelivery" in patch && patch.pendingDelivery === undefined) throw new Error("x");
			return original(id, patch, expected);
		};
		return fixed;
	}

	it("does not probe twice for a session whose probe already captured a send", () => {
		const env = makeEnv();
		const host = hostSession();
		env.pi.sendMessage.mockImplementation(() => _registerHostSessionForTests(host.session as never));
		bindSessionDelivery(SID, env.pi as unknown as ExtensionAPI);
		assert.equal(env.pi.sendMessage.mock.calls.length, 1);
		(_getStealMapForTests() as Map<string, unknown>).delete(SID);
		bindSessionDelivery(SID, env.pi as unknown as ExtensionAPI);
		assert.equal(env.pi.sendMessage.mock.calls.length, 1, "already probed: no second probe");
	});

	it("rejects a session whose persistence flips to unpersisted after the first gate", () => {
		const base = hostSession().session;
		const sm = base.sessionManager as Record<string, unknown>;
		let calls = 0;
		_registerHostSessionForTests({
			...base,
			sessionManager: { ...sm, isPersisted: () => ++calls === 1 },
		} as never);
		assert.equal(_getStealMapForTests().has(SID), false);
	});

	it("clears through basic persistence when the stored record carries no marker any more", async () => {
		const env = makeEnv({ persistence: "basic" });
		const run = env.addRun();
		env.install();
		env.bind({
			stableSend: (m: Msg) => {
				env.sends.push(m);
				env.disk.set("r1", { runId: "r1" } as State);
				return Promise.resolve();
			},
		});
		env.complete();
		await ticks();
		assert.equal(run.pendingDelivery, undefined);
	});

	it("delivers a disk-only run whose live twin has no marker and whose record cannot be reloaded", async () => {
		const env = makeEnv({ sessionId: undefined });
		env.addDisk("d1", { sessionId: "s1", pendingDelivery: { kind: "complete", deliveryId: "keep" } });
		env.runs.set("d1", { runId: "d1", snapshot: { name: "w" }, status: "completed" });
		delete env.persistence.updateMetadata;
		delete env.persistence.loadPreview;
		env.persistence.load = (id: string) => (id === "d1" ? null : (env.disk.get(id) ?? null));
		env.bind();
		await ticks();
		assert.equal(env.sends.length, 1);
	});

	it("retries a flush whose live run marker cannot be saved yet", async () => {
		vi.useFakeTimers();
		const env = makeEnv();
		const run = env.addRun();
		env.install();
		env.complete();
		const broken = { on: true };
		const original = env.persistence.updateMetadata;
		env.persistence.updateMetadata = (...args: unknown[]) => {
			if (broken.on) throw new Error("read-only disk");
			return original(...args);
		};
		env.bind();
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(env.sends.length, 0);
		broken.on = false;
		await vi.advanceTimersByTimeAsync(250);
		assert.equal(env.sends.length, 1);
		assert.equal(run.pendingDelivery, undefined);
	});

	it("finishes a disk-only delivery whose clear fails first, then forgets it when another session drops", async () => {
		vi.useFakeTimers();
		const env = makeEnv();
		env.addDisk("d1", { sessionId: "s1" });
		const fixed = breakClear(env);
		env.bind();
		await vi.advanceTimersByTimeAsync(0);
		assert.equal(env.sends.length, 1);
		bindSessionDelivery("s2", env.pi as unknown as ExtensionAPI, { stableSend: env.send as never });
		dropSessionDelivery("s2");
		suspendSessionDelivery("s2");
		fixed.ok = true;
		await vi.advanceTimersByTimeAsync(250);
		assert.equal(env.sends.length, 1, "the awaiting-clear state survived the other session's drop");
		assert.equal(env.disk.get("d1")?.pendingDelivery, undefined);
	});

	it("falls back to the delivering session when the record vanishes mid-send", async () => {
		const env = makeEnv();
		env.addDisk("d1", { sessionId: "s1" });
		env.bind({
			stableSend: (m: Msg) => {
				env.sends.push(m);
				env.disk.delete("d1");
				return Promise.resolve();
			},
		});
		await ticks();
		assert.equal(env.sends.length, 1);
	});

	it("only retires waits and retries that belong to the session being rebound or suspended", async () => {
		vi.useFakeTimers();
		const env = makeEnv();
		env.addRun();
		const failing = vi.fn(() => Promise.reject(new Error("busy")));
		env.install();
		env.bind({ stableSend: failing });
		env.complete();
		await vi.advanceTimersByTimeAsync(0);

		const host = hostSession({ isStreaming: true, isIdle: false });
		const pending = deliver(captured(host.session));
		const outcome = assert.rejects(pending, /suspended/);
		bindSessionDelivery("other", env.pi as unknown as ExtensionAPI, { stableSend: env.send as never });
		suspendSessionDelivery("other");
		assert.equal(failing.mock.calls.length, 1);
		suspendSessionDelivery(SID);
		await outcome;
		await vi.advanceTimersByTimeAsync(250);
		assert.equal(failing.mock.calls.length, 2, "the unrelated session's retry still fires");
	});

	it("cancels an in-flight wait when the registries are reset", async () => {
		const host = hostSession({ isStreaming: true, isIdle: false });
		const pending = deliver(captured(host.session));
		const outcome = assert.rejects(pending, /test reset/);
		_resetDeliveryRegistriesForTests();
		await outcome;
	});

	it("drops a retry timer that is still pending when the registries are reset", async () => {
		vi.useFakeTimers();
		const env = makeEnv();
		env.addRun();
		const failing = vi.fn(() => Promise.reject(new Error("busy")));
		env.install();
		env.bind({ stableSend: failing });
		env.complete();
		await vi.advanceTimersByTimeAsync(0);
		_resetDeliveryRegistriesForTests();
		await vi.advanceTimersByTimeAsync(5000);
		assert.equal(failing.mock.calls.length, 1);
	});
});

describe("panel edges", () => {
	it("keeps the history hint when a finished run sits next to a running one", () => {
		const manager = panelManager({
			runs: [
				{ runId: "a", workflowName: "live", status: "running", agents: [] },
				{ runId: "b", workflowName: "old", status: "completed", agents: [] },
			],
		});
		assert.ok(renderPanelDetailed(manager, theme, 120, 8, 0).some((l) => l.includes("1 finished kept in history")));
	});

	it("keeps redrawing for a paused run in detailed mode", () => {
		vi.useFakeTimers();
		try {
			const manager = panelManager({ runs: [{ runId: "p", workflowName: "paused", status: "paused", agents: [] }] });
			let factory: ((tui: unknown, theme: unknown) => { dispose(): void }) | undefined;
			installTaskPanel(
				{} as ExtensionAPI,
				manager,
				{ setWidget: (_k: string, f: typeof factory) => (factory = f) } as never,
				{
					loadSettings: () => ({ progressPanelMode: "detailed" }),
				},
			);
			const tui = { requestRender: vi.fn() };
			const component = factory?.(tui, theme);
			vi.advanceTimersByTime(2000);
			assert.equal(tui.requestRender.mock.calls.length, 1);
			component?.dispose();
		} finally {
			vi.useRealTimers();
		}
	});
});
