import type { CompactionResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it, vi } from "vitest";
import { register as registerCompaction } from "../../src/compaction/index.ts";
import {
	collectOrchestrationSpine,
	enrichCompactionResult,
	formatOrchestrationSpine,
	hasOrchestrationState,
	MAX_SPINE_CHARS,
	withoutRenderedState,
} from "../../src/compaction/spine.ts";
import { defaultConfig } from "../../src/config.ts";
import { PLAN_MODE_STATE_SNAPSHOT_EVENT, STEPS_QUERY_EVENT, TASKS_QUERY_EVENT } from "../../src/contracts.ts";
import { register as registerGoal } from "../../src/goal/index.ts";
import { coordination } from "../../src/shared.ts";
import { register as registerWatchdog } from "../../src/watchdog/index.ts";
import { startAssignment, stop, type WatchdogState, type WatchdogStatus } from "../../src/watchdog/state.ts";

function fakeCtx(sessionId = "s1"): ExtensionContext {
	return {
		sessionManager: {
			getSessionId: () => sessionId,
			getBranch: () => [],
		},
	} as unknown as ExtensionContext;
}

describe("Orchestration Spine", () => {
	it("returns an empty spine cleanly when zero listeners and no state exist", () => {
		const { pi } = createRecordingPi();
		const spine = collectOrchestrationSpine(pi, fakeCtx());
		expect(hasOrchestrationState(spine)).toBe(false);
		expect(formatOrchestrationSpine(spine)).toBe("");

		const base: CompactionResult = {
			summary: "Existing summary",
			firstKeptEntryId: "e1",
			tokensBefore: 1000,
		};
		const enriched = enrichCompactionResult(base, spine);
		expect(enriched.summary).toBe("Existing summary");
		expect((enriched.details as { orchestrationSpine: unknown }).orchestrationSpine).toEqual(spine);
	});

	it("collects all 6 live sources, renders bounded <orchestration_state>, and enriches idempotently", () => {
		const { pi } = createRecordingPi();
		const shared = coordination(pi);
		shared.getGoal = () => ({
			objective: "Ship #1791",
			status: "active",
			turns: 3,
			maxTurns: 30,
			tokens: 1000,
			reason: "working",
		});
		shared.getWatchdog = () => ({
			assignment: "a-1",
			status: "active",
			epoch: 2,
			events: [],
			nudges: 0,
			deferrals: 0,
			actionables: 0,
			receipt: { assignment: "a-1", epoch: 2, result: "actionable" },
			stall: "cap",
		});
		pi.events.on(PLAN_MODE_STATE_SNAPSHOT_EVENT, (raw) => {
			(raw as { reply: (s: unknown) => void }).reply({
				active: true,
				mode: "manual",
				phase: "executing",
				planTitle: "Core Upgrade",
				plan: "Step 1: build engine",
				replanTriggers: ["API changed"],
			});
		});
		pi.events.on(STEPS_QUERY_EVENT, (raw) => {
			(raw as { reply: (s: unknown) => void }).reply({
				version: 1,
				sessionId: "s1",
				steps: [{ title: "Build tasks", status: "in_progress" }],
				updatedAt: 1,
			});
		});
		pi.events.on(TASKS_QUERY_EVENT, (raw) => {
			(raw as { reply: (s: unknown) => void }).reply({
				version: 1,
				sessionId: "s1",
				tasks: [
					{
						id: "cmd-1",
						kind: "command",
						title: "npm test",
						status: "running",
						startedAt: 1,
						summary: "running tests",
					},
				],
				getControls: () => undefined,
			});
		});

		const spine = collectOrchestrationSpine(pi, fakeCtx(), {
			read: new Set(["src/a.ts", "src/b.ts"]),
			written: new Set(["src/b.ts"]),
			edited: new Set(["src/c.ts"]),
		});
		expect(hasOrchestrationState(spine)).toBe(true);
		expect(spine.fileOps).toEqual({ read: ["src/a.ts"], modified: ["src/b.ts", "src/c.ts"] });

		const rendered = formatOrchestrationSpine(spine);
		expect(rendered).toContain("<orchestration_state>");
		expect(rendered).toContain("Goal: [active] Ship #1791");
		expect(rendered).toContain("Orchestrator: [active] assignment=a-1 epoch=2 receipt=actionable stall=cap");
		expect(rendered).toContain('Plan: mode=manual phase=executing active=true "Core Upgrade"');
		expect(rendered).toContain("Replan triggers: API changed");
		expect(rendered).toContain("- [in_progress] Build tasks");
		expect(rendered).toContain("- cmd-1 [command/running] npm test: running tests");
		expect(rendered).toContain("Modified files: src/b.ts, src/c.ts");
		expect(rendered).toContain("Read files: src/a.ts");

		// Bounded truncation
		const tiny = formatOrchestrationSpine(spine, 120);
		expect(tiny).toContain("...[truncated]");
		expect(tiny.length).toBeLessThanOrEqual(120);

		// Idempotent enrichment
		const first = enrichCompactionResult(
			{ summary: "Summary body", firstKeptEntryId: "e2", tokensBefore: 5000, details: { extra: 1 } },
			spine,
		);
		const second = enrichCompactionResult(first, spine);
		expect(second.summary).toBe(first.summary);
		expect((second.details as { extra: number }).extra).toBe(1);
	});

	// Pi copies the previous summary word for word when only the start of a turn is summarized.
	it("keeps no earlier state block, wherever it is and with or without a new one", () => {
		const old = "<orchestration_state>\nGoal: stale\n</orchestration_state>";
		const summary = `${old}\n\nHistory, which names the <orchestration_state> tag.\n\n${old}\n\nTurn`;
		const base = { summary, firstKeptEntryId: "e1", tokensBefore: 1 };
		const left = "History, which names the <orchestration_state> tag.\n\nTurn";
		expect(enrichCompactionResult(base, { version: 1, sessionId: "s" }).summary).toBe(left);
		const fresh = enrichCompactionResult(base, {
			version: 1,
			sessionId: "s",
			steps: [{ title: "Now", status: "pending" }],
		}).summary;
		expect(fresh).not.toContain("stale");
		expect(fresh.endsWith(left)).toBe(true);
		expect(withoutRenderedState(summary)).toBe(left);
		// What follows a tag that nothing closes stays.
		const open = "<orchestration_state>\nQuoted, never closed";
		expect(withoutRenderedState(`${open}\n\n${old}\n\nTurn`)).toBe(`${open}\n\nTurn`);
	});

	it("handles minimal sections, empty fileOps, and malformed query replies", async () => {
		const { pi } = createRecordingPi();
		const shared = coordination(pi);
		shared.getGoal = () => ({
			objective: "Minimal goal",
			status: "active",
			turns: 1,
			maxTurns: 5,
			tokens: 0,
		});
		shared.getWatchdog = () => ({
			assignment: "a-2",
			status: "active",
			epoch: 0,
			events: [],
			nudges: 0,
			deferrals: 0,
			actionables: 0,
		});
		pi.events.on(PLAN_MODE_STATE_SNAPSHOT_EVENT, (raw) => {
			(raw as { reply: (s: unknown) => void }).reply(undefined);
		});
		pi.events.on(STEPS_QUERY_EVENT, (raw) => {
			(raw as { reply: (s: unknown) => void }).reply({ version: 2, steps: [] });
		});
		pi.events.on(TASKS_QUERY_EVENT, (raw) => {
			(raw as { reply: (s: unknown) => void }).reply({ version: 2, tasks: [] });
		});

		const emptyOpsSpine = collectOrchestrationSpine(pi, fakeCtx(), {
			read: new Set(),
			written: new Set(),
			edited: new Set(),
		});
		expect(emptyOpsSpine.fileOps).toBeUndefined();
		const text = formatOrchestrationSpine(emptyOpsSpine);
		expect(text).toContain("Goal: [active] Minimal goal (1/5 turns)");
		expect(text).toContain("Orchestrator: [active] assignment=a-2 epoch=0");

		// Plan with active=true, no title/plan/replanTriggers, and read-only fileOps + modified-only fileOps
		const { pi: pi2 } = createRecordingPi();
		pi2.events.on(PLAN_MODE_STATE_SNAPSHOT_EVENT, (raw) => {
			(raw as { reply: (s: unknown) => void }).reply({ active: true, mode: "auto", phase: "planning" });
		});
		const readOnlySpine = collectOrchestrationSpine(pi2, fakeCtx(), {
			read: new Set(["only-read.ts"]),
			written: new Set(),
			edited: new Set(),
		});
		expect(formatOrchestrationSpine(readOnlySpine)).toContain("Read files: only-read.ts");
		expect(formatOrchestrationSpine(readOnlySpine)).not.toContain("Modified files:");

		const modOnlySpine = collectOrchestrationSpine(pi2, fakeCtx(), {
			read: new Set(),
			written: new Set(["only-mod.ts"]),
			edited: new Set(),
		});
		expect(formatOrchestrationSpine(modOnlySpine)).toContain("Modified files: only-mod.ts");
		expect(formatOrchestrationSpine(modOnlySpine)).not.toContain("Read files:");

		// Plan inactive with planTitle / plan / neither
		for (const planSnap of [
			{ active: false, mode: "off", phase: "idle", planTitle: "Draft" },
			{ active: false, mode: "off", phase: "idle", plan: "Body" },
			{ active: false, mode: "off", phase: "idle" },
		]) {
			const { pi: pi3 } = createRecordingPi();
			pi3.events.on(PLAN_MODE_STATE_SNAPSHOT_EVENT, (raw) => {
				(raw as { reply: (s: unknown) => void }).reply(planSnap);
			});
			collectOrchestrationSpine(pi3, fakeCtx());
		}

		// Live getters registered by goal and watchdog modules stay bound across session_shutdown -> session_start
		const liveRec = createRecordingPi({
			overrides: { getSessionName: () => undefined, getActiveTools: () => [], setActiveTools: () => {} },
		});
		registerGoal(liveRec.pi, defaultConfig());
		registerWatchdog(liveRec.pi);
		const liveCtx = {
			...fakeCtx(),
			ui: { setStatus: () => {}, notify: () => {} },
		} as unknown as ExtensionContext;
		const liveSpine = collectOrchestrationSpine(liveRec.pi, liveCtx);
		expect(liveSpine.goal).toBeUndefined();
		expect(liveSpine.watchdog).toBeUndefined();

		for (const h of liveRec.handlers.get("session_start") ?? []) await h({}, liveCtx);
		expect(coordination(liveRec.pi).getGoal).toBeTypeOf("function");
		expect(coordination(liveRec.pi).getWatchdog).toBeTypeOf("function");
		for (const h of liveRec.handlers.get("session_shutdown") ?? []) await h({}, liveCtx);
		expect(coordination(liveRec.pi).getGoal).toBeUndefined();
		expect(coordination(liveRec.pi).getWatchdog).toBeUndefined();
		for (const h of liveRec.handlers.get("session_start") ?? []) await h({}, liveCtx);
		expect(coordination(liveRec.pi).getGoal).toBeTypeOf("function");
		expect(coordination(liveRec.pi).getWatchdog).toBeTypeOf("function");
	});

	describe("the line that sends the root back to the orchestrator skill", () => {
		const path = "/synthetic/skills/orchestrator/SKILL.md";
		const line = `You are the orchestrator and a compaction may have summarized your instructions away, so read \`${path}\` before you go on.`;
		const assigned = (status: WatchdogStatus, skill = true) => {
			const { pi } = createRecordingPi(
				skill ? { commands: [{ name: "skill:orchestrator", source: "skill", sourceInfo: { path } as never }] } : {},
			);
			let state: WatchdogState = { ...startAssignment("a-1"), status };
			coordination(pi).getWatchdog = () => state;
			return { pi, stopAssignment: () => (state = stop(state)) };
		};
		const compact = (pi: ExtensionAPI, summary = "Summary body") =>
			enrichCompactionResult(
				{ summary, firstKeptEntryId: "e1", tokensBefore: 1000 },
				collectOrchestrationSpine(pi, fakeCtx()),
			).summary;
		const count = (text: string) => text.split(line).length - 1;

		it.each<WatchdogStatus>(["active", "suspended"])("is there once while the assignment is %s", (status) => {
			expect(count(compact(assigned(status).pi))).toBe(1);
		});

		it("is left out for a stopped assignment, without the skill and outside a compaction", () => {
			expect(compact(assigned("stopped").pi)).not.toContain(path);
			expect(compact(assigned("active", false).pi)).not.toContain("You are the orchestrator");
			// `/handoff` renders the same block for a session that has no assignment.
			const { pi } = assigned("active");
			expect(formatOrchestrationSpine(collectOrchestrationSpine(pi, fakeCtx()))).not.toContain(path);
		});

		it("survives the cut behind a long block", () => {
			const { pi } = assigned("active");
			pi.events.on(STEPS_QUERY_EVENT, (query) => {
				(query as { reply: (snapshot: unknown) => void }).reply({
					version: 1,
					steps: Array.from({ length: 20 }, () => ({ title: "Land it. ".repeat(40), status: "pending" })),
				});
			});
			const summary = compact(pi);
			expect(summary).toContain("\n...[truncated]");
			expect(count(summary)).toBe(1);
		});

		it("keeps the steps behind a long goal and reason, and says that those are cut", () => {
			const { pi } = assigned("active");
			coordination(pi).getGoal = () => ({
				objective: `${"o".repeat(1_000)}OVER`,
				reason: "r".repeat(MAX_SPINE_CHARS),
				status: "blocked",
				turns: 1,
				maxTurns: 5,
				tokens: 0,
			});
			pi.events.on(STEPS_QUERY_EVENT, (query) => {
				(query as { reply: (snapshot: unknown) => void }).reply({
					version: 1,
					steps: [{ title: "Land it", status: "in_progress" }],
				});
			});
			const summary = compact(pi);
			expect(summary).toContain("\nSteps:\n- [in_progress] Land it");
			expect(summary).toContain(
				`${"o".repeat(1_000)} ...[truncated] (1/5 turns) (${"r".repeat(1_000)} ...[truncated])`,
			);
		});

		it("stays single over a second compaction, and goes once the assignment is stopped", () => {
			const { pi, stopAssignment } = assigned("active");
			const second = compact(pi, compact(pi));
			expect(count(second)).toBe(1);
			stopAssignment();
			const third = compact(pi, second);
			expect(third).toContain("Orchestrator: [stopped]");
			expect(third).not.toContain(path);
		});

		// A summarizer is asked to preserve the previous summary, so it could copy the line past its assignment.
		it("is taken out of the previous summary the next compaction reads", async () => {
			const { pi, handlers } = createRecordingPi();
			const runCompact = vi.fn(async () => undefined);
			registerCompaction(pi, { runCompact });
			const previousSummary = `${compact(assigned("active").pi)}\n\n- ${line}\nKept text`;
			await handlers.get("session_before_compact")?.[0]?.(
				{ preparation: { previousSummary }, customInstructions: "focus" },
				fakeCtx(),
			);
			expect(runCompact).toHaveBeenCalledWith(
				{ previousSummary: expect.stringContaining("Summary body") },
				expect.anything(),
				undefined,
				"focus",
			);
			// The whole state block goes with the line: the next render says what holds then.
			expect(JSON.stringify(runCompact.mock.calls)).not.toContain("You are the orchestrator");
			expect(JSON.stringify(runCompact.mock.calls)).not.toContain("<orchestration_state>");
			expect(JSON.stringify(runCompact.mock.calls)).toContain("Kept text");
		});
	});
});
