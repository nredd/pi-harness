/** A subagent's own background children wake that subagent, once each, until none is outstanding (#1490). */
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { drainBackgroundWakes } from "../src/agent-runner.ts";
import {
	BACKGROUND_WAKE_HEADER,
	createBackgroundWake,
	formatBackgroundWake,
	ownedBackgroundChildren,
} from "../src/background-wake.ts";
import type { AgentRecord } from "../src/types.ts";

function record(fields: Partial<AgentRecord> & Pick<AgentRecord, "id">): AgentRecord {
	return {
		type: "code-reviewer",
		description: `review ${fields.id}`,
		status: "running",
		toolUses: 0,
		startedAt: 0,
		parentAgentId: "worker",
		isBackground: true,
		...fields,
	} as AgentRecord;
}

function source(records: AgentRecord[]) {
	return { records: () => records.values() };
}

const format = (r: AgentRecord) => `result of ${r.id}: ${r.result ?? r.error ?? ""}`;

/** A running record whose run promise the test settles. */
function running(id: string, extra: Partial<AgentRecord> = {}) {
	let finish!: (text: string) => void;
	const rec = record({ id, ...extra });
	rec.promise = new Promise<string>((resolve) => {
		finish = (text) => {
			rec.status = "completed";
			rec.result = text;
			rec.completedAt = Date.now();
			resolve(text);
		};
	});
	return { rec, finish: (text: string) => finish(text) };
}

describe("ownedBackgroundChildren", () => {
	it("keeps only this parent's own background children", () => {
		const recs = [
			record({ id: "mine" }),
			record({ id: "foreground", isBackground: false }),
			record({ id: "other-parent", parentAgentId: "someone-else" }),
			record({ id: "workflow", workflowId: "wf" }),
			record({ id: "top-level", parentAgentId: undefined }),
		];
		expect(ownedBackgroundChildren(source(recs), "worker").map((r) => r.id)).toEqual(["mine"]);
	});
});

describe("formatBackgroundWake", () => {
	it("names each child, its status and transcript path, in settle order", () => {
		const text = formatBackgroundWake(
			[
				record({ id: "late", status: "completed", completedAt: 20, result: "B", outputFile: "/t/late.output" }),
				record({ id: "early", status: "error", completedAt: 10, error: "boom" }),
				// A queued child stopped before it ran has no settle time; it sorts first.
				record({ id: "never-ran", status: "stopped" }),
			],
			format,
		);
		expect(text.indexOf("Agent ID: never-ran")).toBeLessThan(text.indexOf("Agent ID: early"));
		expect(text.startsWith(`${BACKGROUND_WAKE_HEADER} 3 background agent(s) you started finished.`)).toBe(true);
		expect(text).toContain("Agent ID: late\nType: code-reviewer\nDescription: review late\nStatus: completed");
		expect(text).toContain("Output file: /t/late.output");
		expect(text.indexOf("Agent ID: early")).toBeLessThan(text.indexOf("Agent ID: late"));
		expect(text).toContain("result of early: boom");
		// No transcript, no line: never an `Output file: undefined` for a parent to open.
		expect(text).not.toContain("undefined");
	});
});

describe("createBackgroundWake", () => {
	it("returns undefined at once when nothing is outstanding", async () => {
		const wake = createBackgroundWake(source([record({ id: "fg", isBackground: false })]), "worker", { format });
		await expect(wake.next()).resolves.toBeUndefined();
	});

	it("delivers an already settled child once and marks it read", async () => {
		const done = record({ id: "done", status: "completed", result: "LGTM", completedAt: 1 });
		const wake = createBackgroundWake(source([done]), "worker", { format, now: () => 42 });
		const first = await wake.next();
		expect(first).toContain("Agent ID: done");
		expect(first).toContain("result of done: LGTM");
		expect(done.resultConsumed).toBe(true);
		expect(done.consumedAt).toBe(42);
		await expect(wake.next()).resolves.toBeUndefined();
	});

	it("skips a child the parent already read with get_subagent_result", async () => {
		const read = record({ id: "read", status: "completed", resultConsumed: true });
		await expect(createBackgroundWake(source([read]), "worker", { format }).next()).resolves.toBeUndefined();
	});

	it("waits for the next running child to settle, then for the rest", async () => {
		const a = running("a");
		const b = running("b");
		const wake = createBackgroundWake(source([a.rec, b.rec]), "worker", { format, pollMs: 60_000 });
		const first = wake.next();
		a.finish("standards clean");
		const text = await first;
		expect(text).toContain("Agent ID: a");
		expect(text).not.toContain("Agent ID: b");
		const second = wake.next();
		b.finish("spec clean");
		expect(await second).toContain("result of b: spec clean");
		await expect(wake.next()).resolves.toBeUndefined();
	});

	it("follows a queued child through its start gate to its run", async () => {
		let open!: () => void;
		const queued = record({ id: "q", status: "queued" });
		queued.startGate = new Promise<void>((resolve) => {
			open = resolve;
		});
		const wake = createBackgroundWake(source([queued]), "worker", { format, pollMs: 60_000 });
		const pending = wake.next();
		let finish!: (text: string) => void;
		queued.status = "running";
		queued.promise = new Promise<string>((resolve) => {
			finish = resolve;
		});
		open();
		await Promise.resolve();
		queued.status = "completed";
		queued.result = "ran";
		finish("ran");
		expect(await pending).toContain("result of q: ran");
	});

	it("re-reads on the poll interval when no settle promise is in reach", async () => {
		const stuck = record({ id: "stuck" });
		const wake = createBackgroundWake(source([stuck]), "worker", { format, pollMs: 5 });
		const pending = wake.next();
		setTimeout(() => {
			stuck.status = "stopped";
		}, 15);
		expect(await pending).toContain("Status: stopped");
	});

	it("returns undefined when the parent's signal aborts mid-wait, leaving the child unread", async () => {
		const child = running("slow");
		const controller = new AbortController();
		const wake = createBackgroundWake(source([child.rec]), "worker", { format, pollMs: 60_000 });
		const pending = wake.next(controller.signal);
		controller.abort();
		await expect(pending).resolves.toBeUndefined();
		expect(child.rec.resultConsumed).toBeUndefined();
		await expect(wake.next(controller.signal)).resolves.toBeUndefined();
	});
});

describe("drainBackgroundWakes", () => {
	/** A session whose prompts only record their text; no turn ever fails. */
	function fakeSession() {
		const prompts: string[] = [];
		return {
			prompts,
			session: {
				messages: [],
				prompt: vi.fn(async (text: string) => {
					prompts.push(text);
				}),
			} as unknown as Parameters<typeof drainBackgroundWakes>[0],
		};
	}

	function queuedWake(...texts: string[]) {
		return { next: vi.fn(async () => texts.shift()) };
	}

	it("prompts every wake in turn and returns once nothing is outstanding", async () => {
		const { session, prompts } = fakeSession();
		const wake = queuedWake("first", "second");
		await drainBackgroundWakes(session, wake, { steered: false, hardAborted: false }, 0, undefined);
		expect(prompts).toEqual(["first", "second"]);
		expect(wake.next).toHaveBeenCalledTimes(3);
	});

	it("does not mask a failed parent turn with a later wake", async () => {
		const { session, prompts } = fakeSession();
		session.messages.push(fauxAssistantMessage([], { stopReason: "error" }));
		const wake = queuedWake("never");
		await drainBackgroundWakes(session, wake, { steered: false, hardAborted: false }, 0, undefined);
		expect(prompts).toEqual([]);
		expect(wake.next).not.toHaveBeenCalled();
	});

	it("does not prompt a wake that resolves as the parent stops", async () => {
		const { session, prompts } = fakeSession();
		const controller = new AbortController();
		const wake = {
			next: vi.fn(async () => {
				controller.abort();
				return "stale wake";
			}),
		};
		await drainBackgroundWakes(session, wake, { steered: false, hardAborted: false }, 0, controller.signal);
		expect(wake.next).toHaveBeenCalledOnce();
		expect(prompts).toEqual([]);
	});

	it("does nothing without a wake", async () => {
		const { session, prompts } = fakeSession();
		await drainBackgroundWakes(session, undefined, { steered: false, hardAborted: false }, 0, undefined);
		expect(prompts).toEqual([]);
	});

	it.each([
		["the turn cap steered the run", { steered: true, hardAborted: false }, undefined],
		["the run was hard-aborted", { steered: false, hardAborted: true }, undefined],
		["the parent was stopped", { steered: false, hardAborted: false }, AbortSignal.abort()],
	])("stops waking once %s, leaving outstanding children to the settle", async (_label, run, signal) => {
		const { session, prompts } = fakeSession();
		const wake = queuedWake("never");
		await drainBackgroundWakes(session, wake, run, 0, signal);
		expect(prompts).toEqual([]);
		expect(wake.next).not.toHaveBeenCalled();
	});
});
