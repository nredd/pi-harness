/** Unit tests for child-monitors.ts and monitor-aware drainBackgroundWakes (#1727). */
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { drainBackgroundWakes } from "../src/agent-runner.ts";
import {
	attachChildMonitors,
	CHILD_MONITOR_STARTED_EVENT,
	CHILD_MONITOR_STOP_ALL_EVENT,
	CHILD_MONITOR_STOPPED_EVENT,
	createChildMonitorTracker,
	getChildMonitors,
} from "../src/child-monitors.ts";

function fakeBus() {
	const listeners = new Map<string, ((data: unknown) => void)[]>();
	const emit = (channel: string, data: unknown) => {
		for (const handler of listeners.get(channel) ?? []) handler(data);
	};
	return {
		events: {
			on(channel: string, handler: (data: unknown) => void) {
				const list = listeners.get(channel) ?? [];
				list.push(handler);
				listeners.set(channel, list);
				return () => {};
			},
			emit,
		},
		emit,
	};
}

function fakeSession(streaming = false) {
	const prompts: string[] = [];
	const subscribers = new Set<(event: AgentSessionEvent) => void>();
	let isStreaming = streaming;
	let resolveIdle: (() => void) | undefined;
	const session = {
		messages: [],
		get isStreaming() {
			return isStreaming;
		},
		setStreaming(next: boolean) {
			isStreaming = next;
			if (!next) {
				resolveIdle?.();
				resolveIdle = undefined;
			}
		},
		waitForIdle: vi.fn(() =>
			isStreaming
				? new Promise<void>((resolve) => {
						resolveIdle = resolve;
					})
				: Promise.resolve(),
		),
		prompt: vi.fn(async (text: string) => {
			prompts.push(text);
		}),
		subscribe(listener: (event: AgentSessionEvent) => void) {
			subscribers.add(listener);
			return () => {
				subscribers.delete(listener);
			};
		},
		emitEvent(event: AgentSessionEvent) {
			for (const sub of [...subscribers]) sub(event);
		},
	};
	return { session: session as unknown as AgentSession & typeof session, prompts };
}

describe("createChildMonitorTracker", () => {
	it("tracks matching session monitors, ignores malformed or foreign events, and emits stop-all on settle", async () => {
		const tracker = createChildMonitorTracker();
		const bus = fakeBus();
		const stopAllSessions: string[] = [];
		bus.events.on(CHILD_MONITOR_STOP_ALL_EVENT, (raw) => {
			const { sessionId, register } = raw as { sessionId: string; register: (work: Promise<unknown>) => void };
			register(
				Promise.resolve().then(() => {
					stopAllSessions.push(sessionId);
				}),
			);
		});

		// Calling stopActive before bind, binding a mock without an event bus, or stopping with no monitors is a clean no-op.
		tracker.setSessionId(undefined);
		tracker.bind({} as never);
		await tracker.stopActive();
		tracker.bind(bus);

		// Before setSessionId, the first valid started payload locks expectedSessionId; malformed payloads are ignored.
		bus.emit(CHILD_MONITOR_STARTED_EVENT, null);
		bus.emit(CHILD_MONITOR_STARTED_EVENT, { sessionId: 42, id: "m0" });
		bus.emit(CHILD_MONITOR_STARTED_EVENT, { sessionId: "early", id: "" });
		bus.emit(CHILD_MONITOR_STARTED_EVENT, { sessionId: "early", id: "m-early" });
		expect(tracker.hasActive()).toBe(true);
		bus.emit(CHILD_MONITOR_STOPPED_EVENT, null);
		bus.emit(CHILD_MONITOR_STOPPED_EVENT, { sessionId: 42, id: "m-early" });
		bus.emit(CHILD_MONITOR_STOPPED_EVENT, { sessionId: "early", id: "" });
		bus.emit(CHILD_MONITOR_STOPPED_EVENT, { sessionId: "early", id: "unknown" });
		expect(tracker.hasActive()).toBe(true);
		bus.emit(CHILD_MONITOR_STOPPED_EVENT, { sessionId: "early", id: "m-early" });
		expect(tracker.hasActive()).toBe(false);

		tracker.setSessionId("child-1");
		bus.emit(CHILD_MONITOR_STARTED_EVENT, { sessionId: "other", id: "m-foreign" });
		expect(tracker.hasActive()).toBe(false);

		bus.emit(CHILD_MONITOR_STARTED_EVENT, { sessionId: "child-1", id: "m1" });
		bus.emit(CHILD_MONITOR_STARTED_EVENT, { sessionId: "child-1", id: "m2" });
		expect(tracker.hasActive()).toBe(true);

		// Foreign stop leaves child-1's monitors intact.
		bus.emit(CHILD_MONITOR_STOPPED_EVENT, { sessionId: "other", id: "m1" });
		expect(tracker.hasActive()).toBe(true);

		await tracker.stopActive();
		expect(stopAllSessions).toEqual(["child-1"]);
		expect(tracker.hasActive()).toBe(false);
		await tracker.stopActive();
		expect(stopAllSessions).toEqual(["child-1"]);
	});

	it("attaches to a session and resolves waitForEvent on monitor lifecycle, session events, or abort", async () => {
		const tracker = createChildMonitorTracker();
		const bus = fakeBus();
		tracker.bind(bus);
		tracker.setSessionId("s1");
		const { session } = fakeSession();
		attachChildMonitors(session, tracker);
		expect(getChildMonitors(session)).toBe(tracker);

		// Resolves on monitor stop event.
		bus.emit(CHILD_MONITOR_STARTED_EVENT, { sessionId: "s1", id: "m1" });
		const waitStop = tracker.waitForEvent(session);
		bus.emit(CHILD_MONITOR_STOPPED_EVENT, { sessionId: "s1", id: "m1" });
		await waitStop;

		// Resolves on session agent_start / turn_end / agent_settled events; ignores unrelated events.
		const waitTurn = tracker.waitForEvent(session);
		session.emitEvent({ type: "message_start", message: { role: "user", content: "hi", timestamp: 0 } } as never);
		session.emitEvent({ type: "turn_end" } as never);
		await waitTurn;

		// Resolves cleanly when signal aborts.
		const controller = new AbortController();
		const waitAbort = tracker.waitForEvent(session, controller.signal);
		controller.abort();
		await waitAbort;
	});
});

describe("drainBackgroundWakes with child monitors", () => {
	it("waits for an active monitor when no background subagent wake is configured", async () => {
		const tracker = createChildMonitorTracker();
		const bus = fakeBus();
		tracker.bind(bus);
		tracker.setSessionId("s1");
		const { session } = fakeSession();
		bus.emit(CHILD_MONITOR_STARTED_EVENT, { sessionId: "s1", id: "m1" });

		const drain = drainBackgroundWakes(session, undefined, { steered: false, aborted: false }, 0, undefined, tracker);
		setTimeout(() => {
			bus.emit(CHILD_MONITOR_STOPPED_EVENT, { sessionId: "s1", id: "m1" });
		}, 5);
		await drain;
		expect(tracker.hasActive()).toBe(false);
	});

	it("keeps waiting on active monitors when wake.next returns undefined, and coordinates with monitor-triggered streaming turns", async () => {
		const tracker = createChildMonitorTracker();
		const bus = fakeBus();
		tracker.bind(bus);
		tracker.setSessionId("s1");
		const { session, prompts } = fakeSession(true);
		bus.emit(CHILD_MONITOR_STARTED_EVENT, { sessionId: "s1", id: "m1" });

		let call = 0;
		const wake = {
			next: vi.fn((signal?: AbortSignal) => {
				call++;
				if (call === 1) {
					// Blocked on a pending background subagent until a monitor turn_end aborts wakeController.
					return new Promise<string | undefined>((resolve) => {
						signal?.addEventListener("abort", () => resolve(undefined), { once: true });
					});
				}
				if (call === 2) {
					// Background subagent finishes while monitor turn is streaming.
					session.setStreaming(true);
					setTimeout(() => session.setStreaming(false), 5);
					return Promise.resolve("child wake 1");
				}
				// No more background subagents; monitor is still active and stops shortly after.
				setTimeout(() => bus.emit(CHILD_MONITOR_STOPPED_EVENT, { sessionId: "s1", id: "m1" }), 10);
				return Promise.resolve(undefined);
			}),
		};

		const drain = drainBackgroundWakes(session, wake, { steered: false, aborted: false }, 0, undefined, tracker);
		// Finish initial streaming turn -> enters call 1 of wake.next.
		session.setStreaming(false);
		await new Promise((resolve) => setTimeout(resolve, 5));
		// Unrelated event ignored; turn_end aborts call 1's wakeController -> loops to call 2 -> prompts "child wake 1" -> call 3 -> waits on monitor stop.
		session.emitEvent({ type: "message_start", message: { role: "user", content: "hi", timestamp: 0 } } as never);
		session.emitEvent({ type: "turn_end" } as never);
		await drain;
		expect(prompts).toEqual(["child wake 1"]);
	});

	it("handles streaming wait abort, parent abort, and turn-cap steering across both monitor and non-monitor paths", async () => {
		// 1. Abort at loop head while streaming.
		const { session: s1 } = fakeSession(true);
		const c1 = new AbortController();
		const d1 = drainBackgroundWakes(s1, undefined, { steered: false, aborted: false }, 0, c1.signal);
		c1.abort();
		await d1;

		// 2. Abort during waitIdle after wake.next returned a prompt (no monitor active).
		const { session: s2, prompts: p2 } = fakeSession(false);
		const c2 = new AbortController();
		const wake2 = {
			next: vi.fn(async () => {
				s2.setStreaming(true);
				setTimeout(() => c2.abort(), 5);
				return "late wake";
			}),
		};
		await drainBackgroundWakes(s2, wake2, { steered: false, aborted: false }, 0, c2.signal);
		expect(p2).toEqual([]);

		// 3. Steered during waitIdle after wake.next returned a prompt (with active monitor).
		const tracker3 = createChildMonitorTracker();
		const bus3 = fakeBus();
		tracker3.bind(bus3);
		tracker3.setSessionId("s3");
		bus3.emit(CHILD_MONITOR_STARTED_EVENT, { sessionId: "s3", id: "m3" });
		const { session: s3, prompts: p3 } = fakeSession(false);
		const run3 = { steered: false, aborted: false };
		const wake3 = {
			next: vi.fn(async () => {
				s3.setStreaming(true);
				setTimeout(() => {
					run3.steered = true;
					s3.setStreaming(false);
				}, 5);
				return "steered wake";
			}),
		};
		await drainBackgroundWakes(s3, wake3, run3, 0, undefined, tracker3);
		expect(p3).toEqual([]);

		// 4. Session starts streaming while wake.next returns undefined -> loops back to waitIdle.
		const { session: s4 } = fakeSession(false);
		let first4 = true;
		const wake4 = {
			next: vi.fn(async () => {
				if (first4) {
					first4 = false;
					s4.setStreaming(true);
					setTimeout(() => s4.setStreaming(false), 5);
				}
				return undefined;
			}),
		};
		await drainBackgroundWakes(s4, wake4, { steered: false, aborted: false }, 0, undefined);

		// 5. Parent signal aborts while wake.next is pending with an active monitor.
		const tracker5 = createChildMonitorTracker();
		const bus5 = fakeBus();
		tracker5.bind(bus5);
		tracker5.setSessionId("s5");
		bus5.emit(CHILD_MONITOR_STARTED_EVENT, { sessionId: "s5", id: "m5" });
		const { session: s5, prompts: p5 } = fakeSession(false);
		const c5 = new AbortController();
		const wake5 = {
			next: vi.fn(
				(signal?: AbortSignal) =>
					new Promise<string | undefined>((resolve) => {
						signal?.addEventListener("abort", () => resolve(undefined), { once: true });
					}),
			),
		};
		const d5 = drainBackgroundWakes(s5, wake5, { steered: false, aborted: false }, 0, c5.signal, tracker5);
		setTimeout(() => c5.abort(), 5);
		await d5;
		expect(p5).toEqual([]);

		// 6. Session starts streaming concurrently when active monitor wake.next returns undefined.
		const tracker6 = createChildMonitorTracker();
		const bus6 = fakeBus();
		tracker6.bind(bus6);
		tracker6.setSessionId("s6");
		bus6.emit(CHILD_MONITOR_STARTED_EVENT, { sessionId: "s6", id: "m6" });
		const { session: s6 } = fakeSession(false);
		let first6 = true;
		const wake6 = {
			next: vi.fn(async () => {
				if (first6) {
					first6 = false;
					s6.setStreaming(true);
					setTimeout(() => {
						bus6.emit(CHILD_MONITOR_STOPPED_EVENT, { sessionId: "s6", id: "m6" });
						s6.setStreaming(false);
					}, 5);
				}
				return undefined;
			}),
		};
		await drainBackgroundWakes(s6, wake6, { steered: false, aborted: false }, 0, undefined, tracker6);
	});
});
