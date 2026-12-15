/**
 * End-to-end parent/child todo deferral handling across real pi-subagents and
 * real rpiv-todo extensions (#1475, Option B). Runs on Node and Bun.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { nextEvent, outcomes, text, toolCalls } from "@nredd/pi-test-lib/faux";
import { afterEach, describe, expect, it } from "vitest";
import { NOTIFICATION_HOLD_MS } from "../../../../packages/subagents/src/completion-outbox.ts";
import { CHILD_DEFERRED_FLAG } from "../../../../packages/subagents/src/status-note.ts";
import type { AgentRecord } from "../../../../packages/subagents/src/types.ts";
import {
	answer,
	notices,
	ScenarioSession,
	spawn,
} from "../../../../packages/subagents/tests/fixtures/scenario-session.ts";
import { loadFork } from "../../../subagents/tests/host/support.ts";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const CHILD_GUIDANCE =
	"Updated #1 (pending → deferred). Deferring does not end the delegated task: continue the work now, or hand back with a named blocker (missing permission, failing gate you cannot fix, or a decision only the parent can make).";

let fixture: ScenarioSession | undefined;
afterEach(async () => {
	await fixture?.dispose();
	fixture = undefined;
});

function childToolResults(record: AgentRecord): { name: string; text: string }[] {
	return (record.session?.messages ?? [])
		.filter((m) => m.role === "toolResult")
		.map((m) => ({ name: (m as { toolName: string }).toolName, text: text(m) }));
}

function firstSpawnId(h: Awaited<ReturnType<ScenarioSession["start"]>>): string {
	const ended = h.eventsOfType("tool_execution_end").find((event) => event.toolName === "Agent");
	const id = (ended?.result as { details?: { agentId?: string } } | undefined)?.details?.agentId;
	if (!id) throw new Error(`Missing Agent id: ${JSON.stringify(ended?.result)}`);
	return id;
}

describe("child todo deferrals across real subagents + todo (#1475)", () => {
	it("warns the child in todo tool output and flags deferred-by-child with reasons on the parent notice", async () => {
		fixture = new ScenarioSession();
		writeFileSync(join(fixture.agentDir, "settings.json"), JSON.stringify({ packages: [join(ROOT, "packages/todo")] }));
		fixture.physical("kid", "child", [
			toolCalls({ name: "todo", args: { action: "create", subject: "Write migration" } }),
			toolCalls({
				name: "todo",
				args: { action: "update", id: 1, status: "deferred", reason: "waiting on schema" },
			}),
			answer("Handing back"),
		]);
		const h = await fixture.start({ factories: [await loadFork("rpiv-todo")] });
		const completed = fixture.completion();
		let notified = false;
		const settled = nextEvent(h, (e) => {
			if (e.type === "message_end" && e.message.role === "custom" && e.message.customType === "subagent-notification")
				notified = true;
			return notified && e.type === "agent_settled";
		});

		h.setResponses([
			toolCalls(spawn("delegate work", { run_in_background: true })),
			answer("STARTED"),
			answer("NOTICED"),
		]);
		await h.session.prompt("Delegate migration work.");
		await completed;
		const childRecord = fixture.record(firstSpawnId(h));
		const childTodos = childToolResults(childRecord).filter((r) => r.name === "todo");
		expect(childTodos.map((r) => r.text)).toContain(CHILD_GUIDANCE);

		fixture.clock.advance(NOTIFICATION_HOLD_MS);
		await settled;

		const noticeText = notices(h).at(-1) ?? "";
		expect(noticeText).toContain(CHILD_DEFERRED_FLAG);
		expect(noticeText).toContain("#1 Write migration: waiting on schema");
	});

	it("clears the flag when the child continues and completes its deferred todo before settling", async () => {
		fixture = new ScenarioSession();
		writeFileSync(join(fixture.agentDir, "settings.json"), JSON.stringify({ packages: [join(ROOT, "packages/todo")] }));
		fixture.physical("kid", "child", [
			toolCalls({ name: "todo", args: { action: "create", subject: "Write migration" } }),
			toolCalls({
				name: "todo",
				args: { action: "update", id: 1, status: "deferred", reason: "will retry" },
			}),
			toolCalls({ name: "todo", args: { action: "update", id: 1, status: "in_progress" } }),
			toolCalls({
				name: "todo",
				args: { action: "update", id: 1, status: "completed", evidence: "migration test passed" },
			}),
			answer("Finished everything"),
		]);
		const h = await fixture.start({ factories: [await loadFork("rpiv-todo")] });
		const completed = fixture.completion();
		let notified = false;
		const settled = nextEvent(h, (e) => {
			if (e.type === "message_end" && e.message.role === "custom" && e.message.customType === "subagent-notification")
				notified = true;
			return notified && e.type === "agent_settled";
		});

		h.setResponses([
			toolCalls(spawn("self-correcting child", { run_in_background: true })),
			answer("STARTED"),
			answer("NOTICED"),
		]);
		await h.session.prompt("Run worker.");
		await completed;
		const childRecord = fixture.record(firstSpawnId(h));
		expect(
			childToolResults(childRecord)
				.filter((r) => r.name === "todo")
				.map((r) => r.text),
		).toContain(CHILD_GUIDANCE);

		fixture.clock.advance(NOTIFICATION_HOLD_MS);
		await settled;

		expect(notices(h).at(-1) ?? "").not.toContain(CHILD_DEFERRED_FLAG);
	});

	it("keeps parent deferrals unchanged with no child warning", async () => {
		fixture = new ScenarioSession();
		const h = await fixture.start({ factories: [await loadFork("rpiv-todo")] });
		h.setResponses([
			toolCalls({ name: "todo", args: { action: "create", subject: "Optional cleanup" } }),
			toolCalls({
				name: "todo",
				args: { action: "update", id: 1, status: "deferred", reason: "out of scope for now" },
			}),
			answer("Deferred directly"),
		]);
		await h.session.prompt("Defer optional cleanup.");
		expect(outcomes(h, "todo").map((o) => o.text)).toContain("Updated #1 (pending → deferred)");
		expect(notices(h)).toEqual([]);
	});
});
