/** Coverage for progress publishing: persisted-run previews, ownership races, disposal and terminal retention. */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, it } from "vitest";
import type { PersistedRunState } from "../src/run-persistence.js";
import type { WorkflowManager } from "../src/workflow-manager.js";
import { installWorkflowProgress, type WorkflowProgress } from "../src/workflow-progress.js";

const SESSION = "session-1";
const flush = async () => {
	for (let i = 0; i < 8; i++) await Promise.resolve();
};

function persisted(runId: string, extra: Record<string, unknown> = {}): PersistedRunState {
	return {
		runId,
		workflowName: "Persisted",
		script: "s",
		status: "completed",
		sessionId: SESSION,
		phases: [],
		agents: [],
		logs: [],
		startedAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		...extra,
	} as PersistedRunState;
}

function harness(options: { withPreview?: boolean; listed?: () => PersistedRunState[] } = {}) {
	const { withPreview = true } = options;
	const disk = new Map<string, PersistedRunState>();
	const listed = options.listed ?? (() => []);
	const manager = Object.assign(new EventEmitter(), {
		getRun: () => undefined,
		listLiveRuns: () => [],
		listRuns: listed,
		getCwd: () => "/project",
		getPersistence: () => ({
			...(withPreview ? { loadPreview: () => undefined } : {}),
			load: (id: string) => disk.get(id),
		}),
	}) as unknown as WorkflowManager;
	const records: Array<WorkflowProgress | { version: 1; runId: string; deleted: true }> = [];
	const dispose = installWorkflowProgress(
		{
			appendEntry: ((_type: string, value: unknown) => records.push(structuredClone(value) as never)) as never,
		} as Pick<ExtensionAPI, "appendEntry">,
		manager,
		SESSION,
	);
	const packets = () => records.filter((value): value is WorkflowProgress => !("deleted" in value));
	return { manager, disk, records, packets, dispose };
}

describe("persisted run previews", () => {
	it("summarises scalar results, pending status and agents with no label, falling back to full persistence", async () => {
		const h = harness({ withPreview: false });
		h.disk.set(
			"p1",
			persisted("p1", {
				status: "pending",
				result: 42,
				agents: [{ id: 1, status: "done", prompt: "p", result: { nested: true } }],
			}),
		);
		h.manager.emit("started", { runId: "p1" });
		await flush();
		const [packet] = h.packets();
		assert.equal(packet.status, "running");
		assert.equal(packet.resultPreview, "42");
		assert.equal(packet.agents[0].label, "");
		assert.equal(packet.agents[0].resultPreview, "Structured result");
		h.dispose();
	});

	it("renders null and boolean results as text", async () => {
		const h = harness();
		for (const [id, result, expected] of [
			["n", null, "null"],
			["b", true, "true"],
		] as const) {
			h.disk.set(id, persisted(id, { result }));
			(h.manager.getPersistence() as { loadPreview: unknown }).loadPreview = undefined;
			h.manager.emit("complete", { runId: id });
			await flush();
			assert.equal(h.packets().find((packet) => packet.runId === id)?.resultPreview, expected);
		}
		h.dispose();
	});
});

describe("ownership and disposal", () => {
	it("skips runs that are gone or belong to another session", async () => {
		const h = harness();
		h.disk.set("other", persisted("other", { sessionId: "session-2" }));
		h.manager.emit("complete", { runId: "missing" });
		h.manager.emit("complete", { runId: "other" });
		await flush();
		assert.equal(h.records.length, 0);
		h.dispose();
	});

	it("does not publish after disposal and never deletes a run it does not own", async () => {
		const late = persisted("late", { pendingDelivery: { kind: "complete" } });
		const pending = harness({ listed: () => [late] });
		pending.manager.emit("complete", { runId: "late" });
		pending.dispose();
		await flush();
		assert.equal(pending.records.length, 0);

		// Not listed at install, so never owned; listed by the time the session hands off.
		let visible: PersistedRunState[] = [];
		const retired = harness({ listed: () => visible });
		visible = [late];
		retired.dispose("handoff");
		await flush();
		assert.equal(retired.records.length, 0);
	});
});

describe("terminal retention", () => {
	it("forgets the oldest terminal runs beyond the retention window", async () => {
		const h = harness();
		for (let i = 0; i < 22; i++) {
			h.disk.set(`t${i}`, persisted(`t${i}`));
			h.manager.emit("complete", { runId: `t${i}` });
			await flush();
		}
		assert.equal(h.packets().length, 22);
		// The first run's previous snapshot was dropped, so republishing it emits a full entry again.
		h.manager.emit("complete", { runId: "t0" });
		await flush();
		assert.equal(h.packets().length, 23);
		h.dispose();
	});
});
