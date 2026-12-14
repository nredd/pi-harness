import { AsyncLocalStorage } from "node:async_hooks";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { makeTheme } from "@juicesharp/rpiv-test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyPlanApproval } from "../src/plan/reconcile.ts";
import { commitState, getState } from "../src/state/store.ts";
import { STATE_ENTRY_TYPE } from "../src/tool/types.ts";
import {
	__resetState,
	registerTodoTool,
	setActiveRenderSession,
	type TaskDetails,
	TOOL_NAME,
} from "./fixtures/home-fixtures.ts";
import { createTodoCtx, createTodoPi } from "./fixtures/todo-host.ts";

const theme = makeTheme() as unknown as Theme;

function setup() {
	__resetState();
	setActiveRenderSession("test-session");
	const { pi, captured } = createTodoPi();
	registerTodoTool(pi);
	const tool = captured.tools.get(TOOL_NAME);
	if (!tool) throw new Error("tool not registered");
	return { tool, captured };
}

async function call(tool: ReturnType<typeof setup>["tool"], params: Record<string, unknown>) {
	return tool.execute?.("tc", params as never, undefined as never, undefined as never, createTodoCtx() as never);
}

beforeEach(() => {
	__resetState();
});
afterEach(() => {
	__resetState();
	vi.unstubAllGlobals();
});

describe("registerTodoTool — registration shape", () => {
	it("registers under the tool name 'todo' with the expected label and guidelines", () => {
		const { captured } = setup();
		const tool = captured.tools.get("todo")!;
		expect(tool.name).toBe("todo");
		expect(tool.label).toBe("Todo");
		expect(tool.promptSnippet).toContain("task list");
		expect(Array.isArray(tool.promptGuidelines)).toBe(true);
		expect((tool.promptGuidelines as string[]).length).toBeGreaterThan(0);
	});

	it("exposes a typebox parameters schema declaring the six actions", () => {
		const { tool } = setup();
		const raw = JSON.stringify(tool.parameters);
		for (const action of ["create", "update", "list", "get", "delete", "clear"]) {
			expect(raw).toContain(action);
		}
	});
});

describe("registerTodoTool — execute mutates module state", () => {
	it("rejects a create status instead of silently leaving requested work pending", async () => {
		const { tool, captured } = setup();
		const result = await call(tool, { action: "create", subject: "audit", status: "in_progress" });
		expect(result).toBeDefined();
		expect((result!.details as TaskDetails).error).toContain("status");
		expect(result!.content[0]).toMatchObject({ text: expect.stringContaining("status") });
		const rejectedNode = tool.renderResult?.(
			result as never,
			{} as never,
			theme,
			undefined as never,
		) as unknown as Text;
		expect((rejectedNode as unknown as { text: string }).text).toContain("status");
		expect((result!.details as TaskDetails).tasks).toEqual([]);
		expect(captured.entries).toEqual([]);
		const created = await call(tool, { action: "create", subject: "audit" });
		expect((created!.details as TaskDetails).tasks).toEqual([{ id: 1, subject: "audit", status: "pending" }]);
		await call(tool, { action: "update", id: 1, status: "in_progress", activeForm: "auditing" });
		const listed = await call(tool, { action: "list" });
		expect((listed!.details as TaskDetails).tasks[0]).toMatchObject({
			status: "in_progress",
			activeForm: "auditing",
		});
		expect(captured.entries).toHaveLength(2);
	});

	it("create → list returns the seeded row", async () => {
		const { tool } = setup();
		const r1 = await call(tool, { action: "create", subject: "first" });
		expect((r1!.details as TaskDetails).action).toBe("create");
		const r2 = await call(tool, { action: "list" });
		expect(r2?.content[0]).toMatchObject({ text: expect.stringContaining("first") });
	});

	it("clear resets module state and nextId", async () => {
		const { tool } = setup();
		await call(tool, { action: "create", subject: "a" });
		await call(tool, { action: "create", subject: "b" });
		const r = await call(tool, { action: "clear" });
		const d = r?.details as TaskDetails;
		expect(d.tasks).toEqual([]);
		expect(d.nextId).toBe(1);
	});
});

describe("registerTodoTool — execute persists a state entry for every state change", () => {
	it("appends the call's details snapshot as a state entry on create / update / delete / clear", async () => {
		const { tool, captured } = setup();
		const results = [
			await call(tool, { action: "create", subject: "a" }),
			await call(tool, { action: "update", id: 1, status: "in_progress" }),
			await call(tool, { action: "delete", id: 1 }),
			await call(tool, { action: "clear" }),
		];
		expect(captured.entries.map((e) => e.customType)).toEqual(Array(4).fill(STATE_ENTRY_TYPE));
		expect(captured.entries.map((e) => e.data)).toEqual(
			results.map((r) => ({ ...(r?.details as TaskDetails), persistenceVersion: 1 })),
		);
		const cleared = captured.entries.at(-1)?.data as TaskDetails;
		expect(cleared.tasks).toEqual([]);
		expect(cleared.nextId).toBe(1);
	});

	it("appends nothing for reads, failures, or a no-effect update", async () => {
		const { tool, captured } = setup();
		await call(tool, { action: "create", subject: "a" });
		captured.entries.length = 0;
		await call(tool, { action: "list" });
		await call(tool, { action: "get", id: 1 });
		await call(tool, { action: "update", id: 99, status: "completed" });
		await call(tool, { action: "update", id: 1, status: "pending" });
		expect(captured.entries).toEqual([]);
	});
});

describe("registerTodoTool — renderCall", () => {
	it("create action emits 'todo +' and includes the subject", () => {
		const { tool } = setup();
		const node = tool.renderCall?.(
			{ action: "create", subject: "hello" } as never,
			theme,
			undefined as never,
		) as unknown as Text;
		expect(node).toBeInstanceOf(Text);
		const text = (node as unknown as { text: string }).text;
		expect(text).toContain("todo ");
		expect(text).toContain("+");
		expect(text).toContain("hello");
	});

	it("update action renders '#id' when the task has not been registered yet", () => {
		const { tool } = setup();
		const node = tool.renderCall?.({ action: "update", id: 42 } as never, theme, undefined as never) as unknown as Text;
		expect((node as unknown as { text: string }).text).toContain("#42");
	});

	it("update action renders the task subject when seeded", async () => {
		const { tool } = setup();
		await call(tool, { action: "create", subject: "seeded-subject" });
		const node = tool.renderCall?.({ action: "update", id: 1 } as never, theme, undefined as never) as unknown as Text;
		expect((node as unknown as { text: string }).text).toContain("seeded-subject");
	});

	it("list action with a status filter renders the humanized status label", () => {
		const { tool } = setup();
		const node = tool.renderCall?.(
			{ action: "list", status: "in_progress" } as never,
			theme,
			undefined as never,
		) as unknown as Text;
		expect((node as unknown as { text: string }).text).toContain("in progress");
	});

	it("omits the glyph for a call without an action", () => {
		const { tool } = setup();
		const node = tool.renderCall?.(
			{ subject: "flat args", id: 1 } as never,
			theme,
			undefined as never,
		) as unknown as Text;
		expect((node as unknown as { text: string }).text).toBe("todo ");
	});

	it("clear action renders only the base prefix + glyph", () => {
		const { tool } = setup();
		const node = tool.renderCall?.({ action: "clear" } as never, theme, undefined as never) as unknown as Text;
		expect((node as unknown as { text: string }).text).toContain("∅");
	});
});

describe("registerTodoTool — renderResult", () => {
	it("create renders the new task's status label (pending)", async () => {
		const { tool } = setup();
		const r = await call(tool, { action: "create", subject: "a" });
		const node = tool.renderResult?.(r as never, {} as never, theme, undefined as never) as unknown as Text;
		expect((node as unknown as { text: string }).text).toContain("pending");
		expect((node as unknown as { text: string }).text).toContain("○");
	});

	it("update renders the transitioned status (in progress)", async () => {
		const { tool } = setup();
		await call(tool, { action: "create", subject: "a" });
		const r = await call(tool, { action: "update", id: 1, status: "in_progress" });
		const node = tool.renderResult?.(r as never, {} as never, theme, undefined as never) as unknown as Text;
		const text = (node as unknown as { text: string }).text;
		expect(text).toContain("in progress");
		expect(text).toContain("◐");
	});

	it("delete renders the deleted-tombstone label", async () => {
		const { tool } = setup();
		await call(tool, { action: "create", subject: "a" });
		const r = await call(tool, { action: "delete", id: 1 });
		const node = tool.renderResult?.(r as never, {} as never, theme, undefined as never) as unknown as Text;
		const text = (node as unknown as { text: string }).text;
		expect(text).toContain("deleted");
		expect(text).toContain("⊘");
	});

	it("list renders the plain '✓' fallback (no status leakage)", async () => {
		const { tool } = setup();
		await call(tool, { action: "create", subject: "a" });
		const r = await call(tool, { action: "list" });
		const node = tool.renderResult?.(r as never, {} as never, theme, undefined as never) as unknown as Text;
		expect((node as unknown as { text: string }).text).toContain("✓");
	});

	it("get renders the plain '✓' fallback", async () => {
		const { tool } = setup();
		await call(tool, { action: "create", subject: "a" });
		const r = await call(tool, { action: "get", id: 1 });
		const node = tool.renderResult?.(r as never, {} as never, theme, undefined as never) as unknown as Text;
		expect((node as unknown as { text: string }).text).toContain("✓");
	});

	it("clear renders the plain '✓' fallback", async () => {
		const { tool } = setup();
		await call(tool, { action: "clear" });
		const r = await call(tool, { action: "clear" });
		const node = tool.renderResult?.(r as never, {} as never, theme, undefined as never) as unknown as Text;
		expect((node as unknown as { text: string }).text).toContain("✓");
	});

	it("renders Pi validation failures with only the first line", () => {
		const { tool } = setup();
		const node = tool.renderResult?.(
			{ content: [{ type: "text", text: "Validation failed\nmore detail" }] } as never,
			{} as never,
			theme,
			{ isError: true } as never,
		) as unknown as Text;
		expect((node as unknown as { text: string }).text).toBe("✗ Validation failed");
	});

	it("renders the full validation failure when expanded", () => {
		const { tool } = setup();
		const node = tool.renderResult?.(
			{ content: [{ type: "text", text: "Validation failed\nmore detail\nlast" }] } as never,
			{ expanded: true } as never,
			theme,
			{ isError: true } as never,
		) as unknown as Text;
		expect((node as unknown as { text: string }).text).toBe("✗ Validation failed\nmore detail\nlast");
	});

	it("renders the full reducer failure when expanded", () => {
		const { tool } = setup();
		const node = tool.renderResult?.(
			{ content: [], details: { error: "bad\nmore" } } as never,
			{ expanded: true } as never,
			theme,
			{} as never,
		) as unknown as Text;
		expect((node as unknown as { text: string }).text).toBe("✗ bad\nmore");
	});

	it("renders a safe batch header when ops is malformed", () => {
		const { tool } = setup();
		for (const ops of [{}, "x", 7]) {
			const node = tool.renderCall?.({ ops } as never, theme, { state: {} } as never) as unknown as Text;
			const text = (node as unknown as { text: string }).text;
			expect(text).not.toContain("undefined");
			expect(text).toContain("invalid ops");
		}
	});

	it("renders an error mark when Pi supplies no error text", () => {
		const { tool } = setup();
		const node = tool.renderResult?.({ content: [] } as never, {} as never, theme, {
			isError: true,
		} as never) as unknown as Text;
		expect((node as unknown as { text: string }).text).toBe("✗");
	});

	it("renders only the first line of a reducer failure", () => {
		const { tool } = setup();
		const node = tool.renderResult?.(
			{ content: [], details: { error: "bad\nmore" } } as never,
			{} as never,
			theme,
			{} as never,
		) as unknown as Text;
		expect((node as unknown as { text: string }).text).toBe("✗ bad");
	});

	it("missing details falls back to plain '✓'", () => {
		const { tool } = setup();
		const node = tool.renderResult?.(
			{ content: [], details: undefined } as never,
			{} as never,
			theme,
			undefined as never,
		) as unknown as Text;
		expect((node as unknown as { text: string }).text).toContain("✓");
	});
});

describe("registerTodoTool — child-activation deferral guidance (#1475)", () => {
	it("captures child activation at registration and warns on non-plan deferrals while allowing the update", async () => {
		__resetState();
		setActiveRenderSession("test-session");
		const context = new AsyncLocalStorage<boolean>();
		vi.stubGlobal(Symbol.for("pi-subagents:child-session-context"), context);
		const { pi, captured } = createTodoPi();
		context.run(true, () => registerTodoTool(pi));
		const tool = captured.tools.get(TOOL_NAME)!;

		// Executes outside context.run(true), matching real child tool execution after loader setup.
		await call(tool, { action: "create", subject: "Finish endpoint" });
		const deferred = await call(tool, {
			action: "update",
			id: 1,
			status: "deferred",
			reason: "tired",
		});
		const text = (deferred?.content[0] as { text: string } | undefined)?.text;
		expect(text).toBe(
			"Updated #1 (pending → deferred). Deferring does not end the delegated task: continue the work now, or hand back with a named blocker (missing permission, failing gate you cannot fix, or a decision only the parent can make).",
		);
		const details = deferred?.details as TaskDetails | undefined;
		expect(details?.tasks[0]?.status).toBe("deferred");
		expect(details?.tasks[0]?.reason).toBe("tired");
		expect(captured.entries.at(-1)?.customType).toBe(STATE_ENTRY_TYPE);

		// Plan items retain the user-disclosure rule even inside a child activation.
		const ctx = createTodoCtx();
		const approved = applyPlanApproval(getState("test-session"), "p1", "# Plan\n## Work\n- Ship feature\n").state;
		commitState("test-session", approved);
		const planDefer = await tool.execute?.(
			"tc",
			{ action: "update", id: 2, status: "deferred", reason: "needs scope approval" } as never,
			undefined as never,
			undefined as never,
			ctx as never,
		);
		expect((planDefer?.content[0] as { text: string } | undefined)?.text).toBe(
			"Updated #2 (pending → deferred). Tell the user this plan item is descoped and why: needs scope approval",
		);
	});

	it("keeps parent deferrals unchanged", async () => {
		const { tool } = setup();
		await call(tool, { action: "create", subject: "Optional polish" });
		const deferred = await call(tool, {
			action: "update",
			id: 1,
			status: "deferred",
			reason: "not needed today",
		});
		expect((deferred?.content[0] as { text: string } | undefined)?.text).toBe("Updated #1 (pending → deferred)");
	});
});
