import { FakeClock } from "@nredd/pi-test-lib/clock";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it, vi } from "vitest";
import { WAKEUP_ENQUEUE_EVENT, type WakeupNotice } from "../../src/contracts.ts";
import { formatWakeupBatch, WAKEUP_MESSAGE_TYPE, WakeupOutbox } from "../../src/tasks/wakeup-outbox.ts";

function makeNotice(overrides: Partial<WakeupNotice> = {}): WakeupNotice {
	return {
		version: 1,
		sessionId: "s1",
		senderId: "cmd-1",
		kind: "command",
		timestamp: Date.UTC(2026, 0, 1, 12, 0, 0),
		content: "finished",
		...overrides,
	};
}

describe("WakeupOutbox", () => {
	it("acknowledges handled synchronously on pi-harness:wakeup:v1:enqueue and coalesces idle bursts", () => {
		const { pi } = createRecordingPi();
		const sendMessage = vi.fn();
		const clock = new FakeClock();
		const seen: WakeupNotice[] = [];
		const outbox = new WakeupOutbox(
			{ events: pi.events, sendMessage },
			{ clock, coalesceMs: 100, onNotice: (n) => seen.push(n) },
		);

		outbox.bind("s1");
		const handled1 = vi.fn();
		const handled2 = vi.fn();
		pi.events.emit(WAKEUP_ENQUEUE_EVENT, {
			notice: makeNotice({ senderId: "cmd-1", content: "one" }),
			handled: handled1,
		});
		pi.events.emit(WAKEUP_ENQUEUE_EVENT, {
			notice: makeNotice({ senderId: "sched-1", kind: "schedule", priority: "high", content: "two" }),
			handled: handled2,
		});
		expect(handled1).toHaveBeenCalledTimes(1);
		expect(handled2).toHaveBeenCalledTimes(1);
		expect(seen).toHaveLength(2);
		expect(outbox.pendingCount).toBe(2);
		expect(sendMessage).not.toHaveBeenCalled();

		// Notify-only wakeup (no `handled` callback) triggers `onNotice` without queuing a duplicate message.
		pi.events.emit(WAKEUP_ENQUEUE_EVENT, {
			notice: makeNotice({ senderId: "agent-9", kind: "subagent", content: "subagent done" }),
		});
		expect(seen).toHaveLength(3);
		expect(seen[2]?.senderId).toBe("agent-9");
		expect(outbox.pendingCount).toBe(2);

		clock.advance(100);
		expect(outbox.pendingCount).toBe(0);
		expect(sendMessage).toHaveBeenCalledTimes(1);
		const [msg, opts] = sendMessage.mock.calls[0] as [
			{ customType: string; content: string; details: { count: number; priority: string } },
			{ triggerTurn: boolean; deliverAs: string },
		];
		expect(msg).toMatchObject({ customType: WAKEUP_MESSAGE_TYPE, display: false });
		expect(msg.content).toContain("[Message] sender=cmd-1 kind=command priority=normal");
		expect(msg.content).toContain("[Message] sender=sched-1 kind=schedule priority=high");
		expect(msg.details.count).toBe(2);
		expect(msg.details.priority).toBe("high");
		expect(opts).toEqual({ triggerTurn: true, deliverAs: "followUp" });
	});

	it("reports an acknowledged notice if its handler replaces the binding", () => {
		const { pi } = createRecordingPi();
		const sendMessage = vi.fn();
		const onNotice = vi.fn();
		const diagnostic = vi.fn();
		const outbox = new WakeupOutbox({ events: pi.events, sendMessage }, { onNotice, diagnostic });
		outbox.bind("s1");
		const handled = vi.fn(() => outbox.bind("s2"));
		pi.events.emit(WAKEUP_ENQUEUE_EVENT, { notice: makeNotice(), handled });
		expect(handled).toHaveBeenCalledOnce();
		expect(onNotice).not.toHaveBeenCalled();
		expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("session closed or replaced"));
		expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("finished"));
		outbox.flush();
		expect(sendMessage).not.toHaveBeenCalled();
		expect(outbox.pendingCount).toBe(0);
	});

	it.each(["bus", "direct"])("does not queue a %s notice when its callback replaces the binding", (path) => {
		const { pi } = createRecordingPi();
		const sendMessage = vi.fn();
		const diagnostic = vi.fn();
		const onNotice = vi.fn(() => outbox.bind("s2"));
		const outbox = new WakeupOutbox({ events: pi.events, sendMessage }, { onNotice, diagnostic });
		outbox.bind("s1");
		if (path === "bus") pi.events.emit(WAKEUP_ENQUEUE_EVENT, { notice: makeNotice(), handled: vi.fn() });
		else outbox.enqueue(makeNotice());
		expect(onNotice).toHaveBeenCalledOnce();
		expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("session closed or replaced"));
		outbox.flush();
		expect(sendMessage).not.toHaveBeenCalled();
		expect(outbox.pendingCount).toBe(0);
	});

	it("delivers an acknowledged notice when timer cancellation throws", () => {
		const { pi } = createRecordingPi();
		const sendMessage = vi.fn();
		const diagnostic = vi.fn();
		const outbox = new WakeupOutbox(
			{ events: pi.events, sendMessage },
			{
				coalesceMs: 0,
				diagnostic,
				onNotice: () => {
					throw new Error("persistence failed");
				},
			},
		);
		outbox.bind("s1");
		const handled = vi.fn();
		pi.events.emit(WAKEUP_ENQUEUE_EVENT, { notice: makeNotice(), handled });
		expect(handled).toHaveBeenCalledOnce();
		expect(sendMessage).toHaveBeenCalledOnce();
		expect(sendMessage.mock.calls[0]?.[0].content).toContain("finished");
		expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("persistence failed"));
	});

	it.each([
		["the error cannot be formatted", { toString: null, valueOf: null }, undefined],
		["the diagnostic sink throws", new Error("persistence failed"), new Error("sink closed")],
	])("delivers an acknowledged notice when timer cancellation throws and %s", (_case, thrown, sinkError) => {
		const { pi } = createRecordingPi();
		const sendMessage = vi.fn();
		const diagnostic = vi.fn(() => {
			if (sinkError) throw sinkError;
		});
		const onNotice = () => {
			throw thrown;
		};
		const outbox = new WakeupOutbox({ events: pi.events, sendMessage }, { coalesceMs: 0, diagnostic, onNotice });
		outbox.bind("s1");
		const handled = vi.fn();
		pi.events.emit(WAKEUP_ENQUEUE_EVENT, { notice: makeNotice(), handled });
		expect(handled).toHaveBeenCalledOnce();
		expect(diagnostic).toHaveBeenCalledOnce();
		expect(sendMessage).toHaveBeenCalledOnce();
		expect(sendMessage.mock.calls[0]?.[0].content).toContain("finished");
	});

	it("still checks the binding when timer cancellation replaces it and the diagnostic sink throws", () => {
		const { pi } = createRecordingPi();
		const sendMessage = vi.fn();
		const diagnostic = vi.fn(() => {
			throw new Error("sink closed");
		});
		const outbox = new WakeupOutbox(
			{ events: pi.events, sendMessage },
			{
				coalesceMs: 0,
				diagnostic,
				onNotice: () => {
					outbox.bind("s2");
					throw new Error("persistence failed");
				},
			},
		);
		outbox.bind("s1");
		expect(() => outbox.enqueue(makeNotice())).not.toThrow();
		expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("session closed or replaced"));
		expect(sendMessage).not.toHaveBeenCalled();
		expect(outbox.pendingCount).toBe(0);
	});

	it("owns a snapshot before acknowledging and delivers it despite producer mutation", () => {
		const { pi } = createRecordingPi();
		const sendMessage = vi.fn();
		const outbox = new WakeupOutbox({ events: pi.events, sendMessage });
		outbox.bind("s1");
		outbox.setInTurn(true);
		const notice = makeNotice({ content: "original", priority: "high" });
		const expected = { ...notice };
		const handled = vi.fn(() => {
			Object.defineProperty(notice, "priority", {
				get: () => {
					throw new Error("hostile getter");
				},
			});
			notice.content = "mutated";
		});
		pi.events.emit(WAKEUP_ENQUEUE_EVENT, { notice, handled });
		pi.events.emit(WAKEUP_ENQUEUE_EVENT, { notice: makeNotice({ content: "second" }), handled: vi.fn() });
		expect(handled).toHaveBeenCalledOnce();
		expect(() => outbox.setInTurn(false)).not.toThrow();
		expect(sendMessage).toHaveBeenCalledOnce();
		const message = sendMessage.mock.calls[0]?.[0];
		expect(message.details.notices).toEqual([expected, makeNotice({ content: "second" })]);
		expect(message.content).toContain("original");
		expect(message.content).toContain("second");
	});

	it("rejects an invalid priority captured from a changing getter", () => {
		const { pi } = createRecordingPi();
		const sendMessage = vi.fn();
		const outbox = new WakeupOutbox({ events: pi.events, sendMessage });
		outbox.bind("s1");
		const changingNotice = () => {
			let reads = 0;
			const notice = makeNotice();
			Object.defineProperty(notice, "priority", { get: () => (++reads === 1 ? "invalid" : "high") });
			return notice;
		};
		const handled = vi.fn();
		pi.events.emit(WAKEUP_ENQUEUE_EVENT, { notice: changingNotice(), handled });
		outbox.enqueue(changingNotice());
		expect(handled).not.toHaveBeenCalled();
		outbox.flush();
		expect(sendMessage).not.toHaveBeenCalled();
	});

	it("uses the same session snapshot for direct delivery and callbacks", () => {
		const { pi } = createRecordingPi();
		const sendMessage = vi.fn();
		const onNotice = vi.fn();
		const outbox = new WakeupOutbox({ events: pi.events, sendMessage }, { onNotice });
		outbox.bind("s1");
		const changingNotice = () => {
			let reads = 0;
			const notice = makeNotice();
			Object.defineProperty(notice, "sessionId", { get: () => (++reads <= 2 ? "s1" : "s2") });
			return notice;
		};
		outbox.enqueue(changingNotice());
		outbox.flush();
		const delivered = sendMessage.mock.calls[0]?.[0].details.notices[0];
		expect(delivered.sessionId).toBe("s1");
		expect(onNotice.mock.calls[0]?.[0]).toBe(delivered);
	});

	it("passes the validated session snapshot to notify-only callbacks", () => {
		const { pi } = createRecordingPi();
		const onNotice = vi.fn();
		const outbox = new WakeupOutbox({ events: pi.events, sendMessage: vi.fn() }, { onNotice });
		outbox.bind("s1");
		let reads = 0;
		const notice = makeNotice();
		Object.defineProperty(notice, "sessionId", { get: () => (++reads <= 2 ? "s1" : "s2") });
		pi.events.emit(WAKEUP_ENQUEUE_EVENT, { notice });
		expect(onNotice).toHaveBeenCalledOnce();
		expect(onNotice.mock.calls[0]?.[0].sessionId).toBe("s1");
		expect(outbox.pendingCount).toBe(0);
	});

	it("reads the bus payload notice once before snapshotting", () => {
		const { pi } = createRecordingPi();
		const onNotice = vi.fn();
		const outbox = new WakeupOutbox({ events: pi.events, sendMessage: vi.fn() }, { onNotice });
		outbox.bind("s1");
		let reads = 0;
		pi.events.emit(WAKEUP_ENQUEUE_EVENT, {
			get notice() {
				return ++reads === 1 ? makeNotice() : makeNotice({ sessionId: "s2" });
			},
		});
		expect(reads).toBe(1);
		expect(onNotice.mock.calls[0]?.[0].sessionId).toBe("s1");
	});

	it("holds burst wakeups during an active turn and flushes once at the turn boundary", () => {
		const { pi } = createRecordingPi();
		const sendMessage = vi.fn();
		const clock = new FakeClock();
		const outbox = new WakeupOutbox({ events: pi.events, sendMessage }, { clock, coalesceMs: 50 });

		outbox.bind("s1");
		outbox.setInTurn(true);
		outbox.enqueue(makeNotice({ senderId: "a", content: "first" }));
		outbox.enqueue(makeNotice({ senderId: "b", content: "second" }));
		clock.advance(500);
		expect(sendMessage).not.toHaveBeenCalled();

		outbox.setInTurn(false);
		expect(sendMessage).toHaveBeenCalledTimes(1);
		expect(outbox.pendingCount).toBe(0);
	});

	it("flushes immediately when coalesceMs <= 0 and ignores malformed/wrong-session notices", () => {
		const { pi } = createRecordingPi();
		const sendMessage = vi.fn();
		const outbox = new WakeupOutbox({ events: pi.events, sendMessage }, { coalesceMs: 0 });
		outbox.bind("s1");

		const ignoredHandled = vi.fn();
		pi.events.emit(WAKEUP_ENQUEUE_EVENT, null);
		pi.events.emit(WAKEUP_ENQUEUE_EVENT, { notice: null, handled: ignoredHandled });
		pi.events.emit(WAKEUP_ENQUEUE_EVENT, { notice: { version: 2 }, handled: ignoredHandled });
		pi.events.emit(WAKEUP_ENQUEUE_EVENT, { notice: makeNotice({ kind: "bogus" as never }), handled: ignoredHandled });
		pi.events.emit(WAKEUP_ENQUEUE_EVENT, { notice: makeNotice({ sessionId: "other" }), handled: ignoredHandled });
		expect(ignoredHandled).not.toHaveBeenCalled();
		expect(sendMessage).not.toHaveBeenCalled();

		outbox.enqueue(makeNotice({ sessionId: "other" }));
		expect(sendMessage).not.toHaveBeenCalled();

		outbox.enqueue(makeNotice({ kind: "monitor", content: "mon" }));
		outbox.enqueue(makeNotice({ kind: "subagent", content: "sub" }));
		expect(sendMessage).toHaveBeenCalledTimes(2);

		// Default options constructor
		const defaultOutbox = new WakeupOutbox({ events: pi.events, sendMessage });
		expect(defaultOutbox.pendingCount).toBe(0);

		// A synchronous throw may follow acceptance, so report the complete batch without retrying.
		const diagnostic = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		sendMessage.mockImplementationOnce(() => {
			throw new Error("session closed");
		});
		outbox.enqueue(makeNotice({ content: "throws" }));
		expect(outbox.pendingCount).toBe(0);
		expect(diagnostic).toHaveBeenCalledOnce();
		expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("delivery uncertain: Error: session closed"));
		expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("throws"));
		expect(sendMessage).toHaveBeenCalledTimes(3);
		diagnostic.mockRestore();

		outbox.flush(); // no-op when empty
		outbox.unbind();
		outbox.enqueue(makeNotice({ content: "after unbind" }));
		expect(outbox.pendingCount).toBe(0);
	});

	it("reports a batch when the thrown transport value cannot be formatted", () => {
		const { pi } = createRecordingPi();
		const diagnostic = vi.fn();
		const sendMessage = vi.fn(() => {
			throw { toString: null, valueOf: null };
		});
		const outbox = new WakeupOutbox({ events: pi.events, sendMessage }, { coalesceMs: 0, diagnostic });
		outbox.bind("s1");
		expect(() => outbox.enqueue(makeNotice({ content: "still reported" }))).not.toThrow();
		expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("still reported"));
		expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("delivery uncertain: <unprintable>"));
	});

	it("reports the full queued batch when the bound session becomes unavailable", () => {
		const { pi } = createRecordingPi();
		const sendMessage = vi.fn();
		const diagnostic = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			const outbox = new WakeupOutbox({ events: pi.events, sendMessage }, { coalesceMs: 0, canDeliver: () => false });
			outbox.bind("s1");
			outbox.enqueue(makeNotice({ content: "unavailable payload" }));
			expect(diagnostic).toHaveBeenCalledOnce();
			expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("session unavailable"));
			expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("unavailable payload"));
			expect(sendMessage).not.toHaveBeenCalled();
			expect(outbox.pendingCount).toBe(0);
		} finally {
			diagnostic.mockRestore();
		}
	});

	it("formats batch text deterministically", () => {
		const formatted = formatWakeupBatch([makeNotice({ content: "hello" })]);
		expect(formatted).toBe(
			"[Message] sender=cmd-1 kind=command priority=normal timestamp=2026-01-01T12:00:00.000Z\nhello",
		);
	});

	it("cancels an armed idle coalescing timer when a turn starts and flushes all notices at turn end", () => {
		const clock = new FakeClock();
		const { pi } = createRecordingPi();
		const sendMessage = vi.fn();
		const outbox = new WakeupOutbox({ events: pi.events, sendMessage }, { clock, coalesceMs: 100 });
		outbox.bind("s1");

		outbox.enqueue(makeNotice({ senderId: "cmd-1", content: "idle-before-turn" }));
		clock.advance(50);
		outbox.setInTurn(true);
		outbox.enqueue(makeNotice({ senderId: "cmd-2", content: "during-turn" }));
		clock.advance(200);
		expect(sendMessage).not.toHaveBeenCalled();

		outbox.setInTurn(false);
		expect(sendMessage).toHaveBeenCalledTimes(1);
		expect(sendMessage.mock.calls[0]?.[0]?.content).toContain("idle-before-turn");
		expect(sendMessage.mock.calls[0]?.[0]?.content).toContain("during-turn");
	});

	it("rejects invalid notices before acknowledging and reports each through the diagnostic sink", () => {
		const { pi } = createRecordingPi();
		const sendMessage = vi.fn();
		const diagnostic = vi.fn();
		const outbox = new WakeupOutbox({ events: pi.events, sendMessage }, { coalesceMs: 0, diagnostic });
		outbox.bind("s1");

		for (const timestamp of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 8.65e15]) {
			const handled = vi.fn();
			pi.events.emit(WAKEUP_ENQUEUE_EVENT, {
				notice: makeNotice({ timestamp, content: `bad-${String(timestamp)}` }),
				handled,
			});
			expect(handled).not.toHaveBeenCalled();
		}
		expect(diagnostic).toHaveBeenCalledTimes(4);
		expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("rejected (malformed)"));
		expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("bad-NaN"));
		expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("timestamp=<invalid>"));
		// Non-object fields are described without trusting their type.
		pi.events.emit(WAKEUP_ENQUEUE_EVENT, { notice: { version: 2, senderId: 7, content: { a: 1 } }, handled: vi.fn() });
		expect(diagnostic).toHaveBeenLastCalledWith(expect.stringContaining("sender=<invalid> kind=<invalid>"));
		const circular: { self?: unknown } = {};
		circular.self = circular;
		for (const content of [circular, 1n]) {
			expect(() => pi.events.emit(WAKEUP_ENQUEUE_EVENT, { notice: { ...makeNotice(), content } })).not.toThrow();
			expect(diagnostic).toHaveBeenLastCalledWith(expect.stringContaining("\n<invalid>"));
		}
		// A non-object notice is still reported.
		pi.events.emit(WAKEUP_ENQUEUE_EVENT, { notice: "nope" });
		expect(diagnostic).toHaveBeenCalledTimes(8);
		expect(sendMessage).not.toHaveBeenCalled();
		expect(outbox.pendingCount).toBe(0);
	});

	it("rejects hostile priorities without losing a valid queued wakeup", () => {
		const { pi } = createRecordingPi();
		const sendMessage = vi.fn();
		const diagnostic = vi.fn();
		const outbox = new WakeupOutbox({ events: pi.events, sendMessage }, { diagnostic });
		outbox.bind("s1");
		outbox.setInTurn(true);
		const validHandled = vi.fn();
		pi.events.emit(WAKEUP_ENQUEUE_EVENT, { notice: makeNotice({ content: "valid wakeup" }), handled: validHandled });
		for (const priority of [{ toString: null, valueOf: null }, Symbol("bad"), {}, "urgent", null]) {
			const handled = vi.fn();
			pi.events.emit(WAKEUP_ENQUEUE_EVENT, { notice: { ...makeNotice(), priority }, handled });
			expect(handled).not.toHaveBeenCalled();
		}
		expect(validHandled).toHaveBeenCalledOnce();
		expect(diagnostic).toHaveBeenCalledTimes(5);
		outbox.enqueue({ ...makeNotice(), priority: {} } as unknown as WakeupNotice);
		expect(diagnostic).toHaveBeenCalledTimes(6);
		expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("priority=<invalid>"));
		outbox.setInTurn(false);
		expect(sendMessage).toHaveBeenCalledOnce();
		expect(sendMessage.mock.calls[0]?.[0]?.content).toContain("valid wakeup");
		outbox.setInTurn(true);
		outbox.enqueue(makeNotice({ priority: "normal" }));
		outbox.enqueue(makeNotice({ priority: "high" }));
		outbox.unbind();
		expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("priority=normal"));
		expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("priority=high"));
	});

	it("refuses a direct enqueue with an invalid timestamp and reports it", () => {
		const { pi } = createRecordingPi();
		const diagnostic = vi.fn();
		const outbox = new WakeupOutbox({ events: pi.events, sendMessage: vi.fn() }, { diagnostic });
		outbox.bind("s1");
		outbox.enqueue(makeNotice({ timestamp: Number.NaN, content: "nan-payload" }));
		expect(outbox.pendingCount).toBe(0);
		expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("invalid timestamp"));
	});

	it("falls back to stderr when no diagnostic sink is bound", () => {
		const { pi } = createRecordingPi();
		const outbox = new WakeupOutbox({ events: pi.events, sendMessage: vi.fn() });
		outbox.bind("s1");
		const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			pi.events.emit(WAKEUP_ENQUEUE_EVENT, { notice: makeNotice({ timestamp: Number.NaN }), handled: vi.fn() });
			expect(write).toHaveBeenCalledWith(expect.stringContaining("rejected (malformed)"));
		} finally {
			write.mockRestore();
		}
	});
});
