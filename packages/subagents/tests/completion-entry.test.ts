import { afterEach, describe, expect, it, vi } from "vitest";
import type * as AgentRunnerModule from "../src/agent-runner.ts";
import { runAgent } from "../src/agent-runner.ts";
import { COMPLETION_ENTRY_TYPE, completionEntries, isCompletionEntryData } from "../src/completion-entry.ts";
import { ENTRY_RENDERERS_QUERY_EVENT } from "../src/events.ts";
import subagentsExtension from "../src/index.ts";
import type { NotificationDetails } from "../src/types.ts";
import { bootPi } from "./fixtures/boot-extension.ts";

vi.mock("../src/agent-runner.ts", async () => {
	const actual = await vi.importActual<typeof AgentRunnerModule>("../src/agent-runner.ts");
	return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

const ctx = {
	hasUI: false,
	ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
	cwd: "/tmp",
	model: undefined,
	modelRegistry: { find: vi.fn(), getAvailable: vi.fn(() => []) },
	sessionManager: { getSessionId: vi.fn(() => "s1"), getBranch: vi.fn(() => []) },
	getSystemPrompt: vi.fn(() => "p"),
} as never;

const run = () =>
	({ responseText: "done", session: { dispose: vi.fn() }, aborted: false, steered: false }) as unknown as Awaited<
		ReturnType<typeof runAgent>
	>;

async function boot(grouping: boolean, count: number) {
	vi.useFakeTimers();
	let settle!: () => void;
	const settled = new Promise<void>((r) => {
		settle = r;
	});
	vi.mocked(runAgent).mockImplementation(async () => {
		await settled;
		return run();
	});
	const booted = bootPi();
	subagentsExtension(booted.pi);
	if (grouping) {
		const register = vi.fn();
		booted.busHandlers.get(ENTRY_RENDERERS_QUERY_EVENT)!({ version: 1, register });
		expect(register).toHaveBeenCalledWith(COMPLETION_ENTRY_TYPE, expect.any(Function));
		const visible = register.mock.calls.find(([t]) => t === COMPLETION_ENTRY_TYPE)![1];
		expect(visible({})).toBe(false);
	}
	const tool = booted.tools.get("Agent")!;
	await Promise.all(
		Array.from({ length: count }, (_, i) =>
			tool.execute(
				`c${i}`,
				{ prompt: "x", description: `child ${i}`, subagent_type: "general-purpose", run_in_background: true },
				undefined,
				undefined,
				ctx,
			),
		),
	);
	settle();
	await vi.advanceTimersByTimeAsync(200);
	return booted;
}

describe("completion presentation entry", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it("hides the message and appends one entry per agent, delivery unchanged", async () => {
		const { pi, handlers, entryRenderers } = await boot(true, 2);
		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
		const [message, opts] = pi.sendMessage.mock.calls[0];
		expect(opts).toEqual({ deliverAs: "steer", triggerTurn: true });
		expect(message).toMatchObject({ customType: "subagent-notification", display: false });
		expect(message.content).toContain("2 background tasks finished");
		const entries = pi.appendEntry.mock.calls.filter(([t]: [string]) => t === COMPLETION_ENTRY_TYPE);
		expect(entries).toHaveLength(2);
		const data: ReturnType<typeof completionEntries> = entries.map(
			([, d]: [string, unknown]) => d as ReturnType<typeof completionEntries>[number],
		);
		expect(data.map((d) => d.order)).toEqual([0, 1]);
		expect(new Set(data.map((d) => d.completionId)).size).toBe(1);
		expect(data.map((d) => d.summary).sort()).toEqual(["child 0: completed", "child 1: completed"]);
		for (const d of data) expect(isCompletionEntryData(d)).toBe(true);
		const renderer = entryRenderers.get(COMPLETION_ENTRY_TYPE)!;
		expect(renderer({ data: data[0] }, { expanded: false }, {})).toBeDefined();
		expect(renderer({ data: null }, { expanded: false }, {})).toBeUndefined();
		await handlers.get("session_shutdown")?.();
	});

	it("keeps the visible message when grouping is unavailable", async () => {
		const { pi, handlers } = await boot(false, 1);
		expect(pi.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ display: true }), {
			deliverAs: "steer",
			triggerTurn: true,
		});
		expect(pi.appendEntry.mock.calls.filter(([t]: [string]) => t === COMPLETION_ENTRY_TYPE)).toEqual([]);
		await handlers.get("session_shutdown")?.();
	});

	it("splits details and rejects malformed data", () => {
		const d = {
			id: "a",
			description: "d",
			status: "completed",
			others: [{ id: "b", description: "e", status: "error" }],
		};
		const entries = completionEntries("x", d as unknown as NotificationDetails);
		expect(entries.map((e) => [e.agentId, e.order, e.summary])).toEqual([
			["a", 0, "d: completed"],
			["b", 1, "e: error"],
		]);
		expect(entries[0]!.details).not.toHaveProperty("others");
		expect(
			completionEntries("y", { id: "c", description: "solo", status: "completed" } as unknown as NotificationDetails),
		).toMatchObject([{ completionId: "y", agentId: "c", order: 0, summary: "solo: completed" }]);
		for (const bad of [null, 1, {}, { ...entries[0], details: null }]) expect(isCompletionEntryData(bad)).toBe(false);
	});
});
