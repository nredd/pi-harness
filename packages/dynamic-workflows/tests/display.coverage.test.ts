/** Coverage for the display paths the main suite leaves out: empty widget render, idle status, default options. */

import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import {
	createToolUpdateWorkflowDisplay,
	createWidgetWorkflowDisplay,
	createWorkflowSnapshot,
	renderWorkflowLines,
	type WorkflowSnapshot,
} from "../src/display.js";

const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };

function snapshot(statuses: Array<"queued" | "running" | "done">): WorkflowSnapshot {
	const snap = createWorkflowSnapshot({ name: "wf", description: "d", phases: [{ title: "P" }] });
	snap.agents = statuses.map((status, i) => ({
		id: i + 1,
		label: `a${i + 1}`,
		status,
		phase: "P",
		prompt: "p",
	})) as never[];
	snap.agentCount = statuses.length;
	snap.doneCount = statuses.filter((s) => s === "done").length;
	snap.runningCount = statuses.filter((s) => s === "running").length;
	return snap;
}

describe("createWidgetWorkflowDisplay", () => {
	it("renders nothing until the first snapshot arrives", () => {
		const setWidget = vi.fn();
		createWidgetWorkflowDisplay({ hasUI: true, ui: { setWidget, setStatus: vi.fn() } } as never);
		const factory = setWidget.mock.calls[0]?.[1] as (
			tui: unknown,
			theme: unknown,
		) => {
			render(): string[];
			invalidate(): void;
		};
		const component = factory(undefined, theme);
		assert.deepEqual(component.render(), []);
		assert.equal(component.invalidate(), undefined);
	});

	it("reports an idle workflow with no running agents in the status line", () => {
		const setStatus = vi.fn();
		const display = createWidgetWorkflowDisplay({ hasUI: true, ui: { setWidget: vi.fn(), setStatus } } as never, {
			key: "wf",
			showStatus: true,
		});
		display.update(snapshot(["queued", "done"]));
		assert.equal(setStatus.mock.calls[0]?.[1], "workflow wf: 1/2 done");
		display.update(snapshot(["running", "done"]));
		assert.equal(setStatus.mock.calls[1]?.[1], "workflow wf: 1 running, 1/2 done");
		display.complete(snapshot(["done", "done"]));
		assert.equal(setStatus.mock.calls[2]?.[1], "workflow ✓ wf: 2/2");
	});
});

describe("createToolUpdateWorkflowDisplay", () => {
	it("streams tool updates by default when called with only a callback", () => {
		const onUpdate = vi.fn();
		const display = createToolUpdateWorkflowDisplay(onUpdate);
		display.update(snapshot(["running"]));
		display.complete(snapshot(["done"]));
		display.clear();
		assert.equal(onUpdate.mock.calls.length, 2);
		assert.match(onUpdate.mock.calls[0]?.[0].content[0].text, /^Workflow running/);
		assert.match(onUpdate.mock.calls[1]?.[0].content[0].text, /^Workflow completed/);
	});
});

describe("renderWorkflowLines result previews", () => {
	it("appends a preview only when enabled and present, phased or not", () => {
		const snap = snapshot(["done", "done"]);
		const [first, second] = snap.agents as Array<{ resultPreview?: string; phase?: string }>;
		if (first) first.resultPreview = "found 3 issues";
		if (second) second.phase = undefined;
		const withPreviews = renderWorkflowLines(snap, { showResultPreviews: true }, theme).join("\n");
		assert.match(withPreviews, /a1.* — found 3 issues/);
		assert.doesNotMatch(withPreviews, /a2.* — /);
		if (second) second.resultPreview = "unphased ok";
		assert.match(renderWorkflowLines(snap, { showResultPreviews: true }, theme).join("\n"), /a2.* — unphased ok/);
		assert.doesNotMatch(renderWorkflowLines(snap, {}, theme).join("\n"), / — found 3 issues/);
	});
});
