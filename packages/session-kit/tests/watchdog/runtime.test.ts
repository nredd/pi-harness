import { readFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import {
	createHarness,
	createTestUiContext,
	fauxAssistantMessage,
	fauxToolCall,
	getMessageText,
	type Harness,
} from "@nredd/pi-test-lib/harness";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, expect, it } from "vitest";
import { collectOrchestrationSpine } from "../../src/compaction/spine.ts";
import { createSessionKit } from "../../src/index.ts";
import { PLAN_STATE_ENTRY } from "../../src/shared.ts";
import { configFor, spoken } from "../fixtures/session.ts";
import {
	advance,
	loadOrchestrator,
	type Notify,
	notifyMock,
	nudgeArguments,
	reconcileNudge,
	reconcileTurn,
} from "../fixtures/watchdog.ts";

describe("watchdog runtime", () => {
	let cleanup: (() => void) | undefined;
	let h: Harness | undefined;
	let events: ExtensionAPI["events"];
	let extensionApi: ExtensionAPI;
	/** The runtime the kit registered on, which holds its live state. */
	let kitApi: ExtensionAPI;
	let notify: Notify;
	let clock: FakeClock;

	async function start(
		options: {
			template?: boolean;
			skill?: boolean;
			sessionName?: string;
			mode?: "rpc" | "tui" | "print";
			useRealClock?: boolean;
			extra?: (pi: ExtensionAPI) => void;
		} = {},
	): Promise<Harness> {
		const { template = true, skill = false, sessionName, mode = "rpc", useRealClock = false, extra } = options;
		clock = new FakeClock();
		notify = notifyMock();
		const root = makeTestTempDir("watchdog-runtime-", (fn) => {
			cleanup = fn;
		});
		const kit = (agentDir: string) =>
			createSessionKit({ config: configFor("watchdog"), agentDir, ...(useRealClock ? {} : { clock }) });
		const loader = await loadOrchestrator(root, {
			template,
			skill,
			factories: (agentDir) => [
				...(extra ? [extra] : []),
				(pi) => {
					kitApi = pi;
					return kit(agentDir)(pi);
				},
				(pi) => {
					extensionApi = pi;
					events = pi.events;
				},
			],
		});
		h = await createHarness({
			cwd: root,
			resourceLoader: loader,
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
		});
		if (sessionName) h.session.sessionManager.appendSessionInfo(sessionName);
		await h.session.bindExtensions({ mode, uiContext: createTestUiContext({ notify }) });
		return h;
	}

	const advanceBy = (ms?: number) => advance(h, clock, ms);

	async function teardown(): Promise<void> {
		await h?.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		h?.cleanup();
		h = undefined;
		cleanup?.();
		cleanup = undefined;
	}

	afterEach(teardown);

	it("arms on /skill:orchestrator and transforms /orchestrator to /skill:orchestrator when the skill is loaded", async () => {
		const session = await start({ template: false, skill: true, useRealClock: true });
		session.setResponses([fauxAssistantMessage("from transformed"), fauxAssistantMessage("from direct skill")]);
		await session.session.prompt("/orchestrator ship #1773");
		expect(spoken(session)).toEqual(["from transformed"]);
		const firstUser = session.session.messages.find((m) => m.role === "user");
		if (!firstUser) throw new Error("expected first user message");
		expect(getMessageText(firstUser)).toContain('<skill name="orchestrator"');
		expect(getMessageText(firstUser)).toContain("ship #1773");
		await session.session.prompt("/orchestrator-watchdog");
		expect(notify).toHaveBeenLastCalledWith("orchestrator watchdog: active, epoch 0", "info");

		// Zero-argument transform and direct `/skill:orchestrator` invocation also arm cleanly.
		const zeroArg = await start({ template: false, skill: true, useRealClock: true });
		zeroArg.setResponses([fauxAssistantMessage("zero arg")]);
		await zeroArg.session.prompt("/orchestrator");
		await zeroArg.session.prompt("/orchestrator-watchdog");
		expect(notify).toHaveBeenLastCalledWith("orchestrator watchdog: active, epoch 0", "info");

		const directSkill = await start({ template: false, skill: true, useRealClock: true });
		directSkill.setResponses([fauxAssistantMessage("direct")]);
		await directSkill.session.prompt("/skill:orchestrator direct queue");
		await directSkill.session.prompt("/orchestrator-watchdog");
		expect(notify).toHaveBeenLastCalledWith("orchestrator watchdog: active, epoch 0", "info");
		// A compaction after it names the file Pi loaded the skill from.
		const { watchdog } = collectOrchestrationSpine(kitApi, {
			sessionManager: directSkill.session.sessionManager,
		} as unknown as ExtensionContext);
		expect(readFileSync(watchdog?.instructions ?? "", "utf8")).toContain("Skill fleet loop.");
	});

	it("does not arm when /skill:orchestrator fails to expand", async () => {
		const session = await start({ template: true, skill: false });
		session.setResponses([fauxAssistantMessage("unexpanded")]);
		await session.session.prompt("/skill:orchestrator missing");
		await session.session.prompt("/orchestrator-watchdog");
		expect(notify).toHaveBeenLastCalledWith("no orchestrator assignment", "info");
	});

	it("arms only a real expanded template, including zero arguments", async () => {
		const session = await start({ useRealClock: true });
		session.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("unexpected nudge")]);
		await session.session.prompt("/orchestrator");
		// A genuine wait with no material event stays quiet even before any self-report.
		expect(spoken(session)).toEqual(["first"]);
		expect(notify).not.toHaveBeenCalled();
		// Prove arming happened rather than silence from a broken arm.
		await session.session.prompt("/orchestrator-watchdog");
		expect(notify).toHaveBeenLastCalledWith("orchestrator watchdog: active, epoch 0", "info");
	});

	it("does not arm in print mode", async () => {
		const session = await start({ mode: "print" });
		session.setResponses([fauxAssistantMessage("first")]);
		await session.session.prompt("/orchestrator queue");
		await session.session.prompt("/orchestrator-watchdog");
		expect(notify).toHaveBeenLastCalledWith("no orchestrator assignment", "info");
	});

	it("does not arm without an orchestrator template, and ignores events with no assignment", async () => {
		const session = await start({ template: false });
		// Material events, quota parking and provider errors with no active assignment are no-ops.
		events.emit("subagents:completed", { id: "idle-worker", wakesParent: true, settleSeq: 1 });
		events.emit("subagents:scheduled", {
			type: "added",
			job: { id: "q0", quotaParked: true, enabled: true, lastStatus: "pending" },
		});
		await Promise.resolve();
		events.emit("subagents:scheduled", { type: "removed", jobId: "q0" });
		await Promise.resolve();
		session.setResponses([
			fauxAssistantMessage("error without assignment", { stopReason: "error", errorMessage: "boom" }),
			fauxAssistantMessage("first"),
			fauxAssistantMessage("unexpected"),
		]);
		await session.session.prompt("trigger error");
		await session.session.prompt("/orchestrator");
		expect(spoken(session)).toEqual(["error without assignment", "first"]);

		await session.session.prompt("/orchestrator-watchdog");
		expect(notify).toHaveBeenCalledWith("no orchestrator assignment", "info");
	});

	it("processes actual terminal payload once even while another worker is running, and filters other sessions", async () => {
		const session = await start();
		session.setResponses([
			...reconcileTurn("owner_wait"),
			fauxAssistantMessage("waiting"),
			...reconcileTurn("owner_wait"),
			fauxAssistantMessage("checked"),
			fauxAssistantMessage("monitor stopped"),
		]);
		await session.session.prompt("/orchestrator queue");
		events.emit("session-kit:monitor:stopped", { id: "foreign", sessionId: "different" });
		events.emit("subagents:completed", { id: "fg", wakesParent: false, settleSeq: 1 });
		await advanceBy();
		expect(spoken(session)).toEqual(["waiting"]);
		events.emit("subagents:created", { id: "running", wakesParent: true });
		const completion = { id: "finished", wakesParent: true, settleSeq: 42, status: "done" };
		events.emit("subagents:completed", completion);
		events.emit("subagents:completed", completion);
		// Second distinct event before timer fires coalesces onto the pending wake timer.
		events.emit("subagents:completed", { id: "second", wakesParent: true, settleSeq: 43, status: "done" });
		await advanceBy();
		expect(spoken(session)).toEqual(["waiting", "checked"]);
		// Same-session monitor stop event wakes once.
		events.emit("session-kit:monitor:stopped", { id: "local-mon", sessionId: session.sessionManager.getSessionId() });
		await advanceBy();
		expect(spoken(session)).toEqual(["waiting", "checked", "monitor stopped"]);
		await advanceBy();
		expect(spoken(session)).toHaveLength(3);
	});

	it("tracks monitor custom messages (running match and exit) and session_tree disarm", async () => {
		const session = await start();
		session.setResponses([
			...reconcileTurn("external_wait"),
			fauxAssistantMessage("waiting"),
			...reconcileTurn("external_wait"),
			fauxAssistantMessage("after match"),
			...reconcileTurn("complete"),
			fauxAssistantMessage("done"),
		]);
		await session.session.prompt("/orchestrator queue");
		expect(spoken(session)).toEqual(["waiting"]);

		// Inspect status without suspending the active assignment.
		await session.session.prompt("/orchestrator-watchdog");
		expect(notify).toHaveBeenCalledWith("orchestrator watchdog: active, epoch 0", "info");

		// Monitor match message advances the epoch.
		await session.session.extensionRunner.emit({
			type: "message_end",
			message: {
				role: "custom",
				customType: "session-kit:monitor",
				content: "matched",
				display: true,
				timestamp: 1,
				details: { id: "m1", firstLine: 1, lastLine: 2, status: "running" },
			},
		} as never);
		await advanceBy();
		expect(spoken(session)).toEqual(["waiting", "after match"]);

		// Monitor exit message advances the epoch; root reconciles complete and disarms.
		await session.session.extensionRunner.emit({
			type: "message_end",
			message: {
				role: "custom",
				customType: "session-kit:monitor",
				content: "exited",
				display: true,
				timestamp: 2,
				details: { id: "m1", firstLine: 3, lastLine: 3, status: "exited" },
			},
		} as never);
		await advanceBy();
		expect(spoken(session)).toEqual(["waiting", "after match", "done"]);

		// Completed assignment cannot be resumed, and the notice says why and what to do instead.
		await session.session.prompt("/orchestrator-watchdog resume");
		expect(notify).toHaveBeenLastCalledWith(
			"cannot resume watchdog: the assignment is complete. Start a new /orchestrator to re-arm it",
			"error",
		);

		// session_tree disarms an active assignment cleanly.
		session.setResponses([...reconcileTurn("owner_wait"), fauxAssistantMessage("re-armed")]);
		await session.session.prompt("/orchestrator second");
		const leaf = session.sessionManager.getLeafId();
		await session.session.extensionRunner.emit({
			type: "session_tree",
			newLeafId: leaf,
			oldLeafId: leaf,
		});
		await session.session.prompt("/orchestrator-watchdog");
		expect(notify).toHaveBeenLastCalledWith("no orchestrator assignment", "info");
	});

	it("nudges on actionable receipt, surfaces stall, and supports stop and explicit resume", async () => {
		const session = await start();
		session.setResponses([
			...reconcileTurn("actionable"),
			fauxAssistantMessage("actionable yield"),
			fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", { action: "status" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("ignored nudge"),
			fauxAssistantMessage("resumed"),
		]);
		await session.session.prompt("/orchestrator queue");
		expect(spoken(session)).toEqual(["actionable yield", "ignored nudge"]);
		const nudge = session.session.messages.find(
			(message) => message.role === "custom" && message.customType === "session-kit:orchestrator-watchdog",
		);
		// A deferred schema is invisible up front, so the wake text carries the exact reconcile arguments.
		expect(nudge).toMatchObject({
			content: expect.stringMatching(
				/Call orchestrator_checkpoint with \{"action":"reconcile","assignment":"[0-9a-f-]{36}","epoch":0\} plus "result": "actionable"\|"owner_wait"\|"external_wait"\|"complete"\. Keep "epoch" an integer and send no other fields; every nudge requires a fresh reconcile, even at the same epoch\./,
			),
		});
		const statusResult = session.eventsOfType("tool_execution_end").at(-1);
		expect(statusResult?.isError).toBe(false);
		expect(JSON.parse(getMessageText(statusResult?.result as never))).toMatchObject({
			epoch: 0,
			receipt: { epoch: 0, result: "actionable" },
		});
		expect(notify).toHaveBeenCalledWith(
			"orchestrator watchdog stalled: reconciliation was not completed; /orchestrator-watchdog resume or stop",
			"warning",
		);

		await session.session.prompt("/orchestrator-watchdog");
		expect(notify).toHaveBeenLastCalledWith("orchestrator watchdog: active, epoch 0, stalled", "info");

		await session.session.prompt("/orchestrator-watchdog resume");
		expect(notify).toHaveBeenLastCalledWith("orchestrator watchdog resumed", "info");
		await advanceBy();
		expect(spoken(session)).toEqual(["actionable yield", "ignored nudge", "resumed"]);

		await session.session.prompt("/orchestrator-watchdog stop");
		expect(notify).toHaveBeenLastCalledWith("orchestrator watchdog stopped", "info");
		// A stop is terminal, and is named apart from a completed assignment.
		await session.session.prompt("/orchestrator-watchdog resume");
		expect(notify).toHaveBeenLastCalledWith(
			"cannot resume watchdog: the assignment was stopped. Start a new /orchestrator to re-arm it",
			"error",
		);
	});

	it("keeps the assignment active across human input and quota parking", async () => {
		const session = await start();
		session.setResponses([
			...reconcileTurn("owner_wait"),
			fauxAssistantMessage("waiting"),
			fauxAssistantMessage("human reply"),
			...reconcileTurn("owner_wait"),
			fauxAssistantMessage("rechecked"),
			...reconcileTurn("owner_wait"),
			fauxAssistantMessage("after unpark"),
		]);
		await session.session.prompt("/orchestrator queue");

		// Human input is a material event: the watchdog stays active and the next yield is evaluated.
		await session.session.prompt("check something else");
		expect(spoken(session)).toEqual(["waiting", "human reply", "rechecked"]);
		await session.session.prompt("/orchestrator-watchdog");
		expect(notify).toHaveBeenLastCalledWith("orchestrator watchdog: active, epoch 1", "info");

		// Quota parking defers wakes but does not suspend the assignment.
		events.emit("subagents:scheduled", {
			type: "added",
			job: { id: "q1", quotaParked: true, enabled: true, lastStatus: "pending" },
		});
		events.emit("subagents:completed", { id: "w1", wakesParent: true, settleSeq: 1 });
		await advanceBy();
		expect(spoken(session)).toHaveLength(3);
		await session.session.prompt("/orchestrator-watchdog");
		expect(notify).toHaveBeenLastCalledWith("orchestrator watchdog: active, epoch 2", "info");
		await session.session.prompt("/orchestrator-watchdog resume");
		expect(notify).toHaveBeenLastCalledWith(
			"cannot resume watchdog: quota is parked. It wakes without a resume when the park lifts",
			"error",
		);

		// Unparking restores the wake without an explicit resume.
		events.emit("subagents:scheduled", { type: "removed", jobId: "q1" });
		await Promise.resolve(); // the unpark is observed a microtask after the event
		await advanceBy();
		expect(spoken(session)).toEqual(["waiting", "human reply", "rechecked", "after unpark"]);
	});

	it("blocks resume in plan mode and suspends on a provider error until explicit resume", async () => {
		const session = await start();
		session.setResponses([
			...reconcileTurn("owner_wait"),
			fauxAssistantMessage("waiting"),
			fauxAssistantMessage("provider failed", { stopReason: "error", errorMessage: "boom" }),
		]);
		await session.session.prompt("/orchestrator queue");

		extensionApi.appendEntry(PLAN_STATE_ENTRY, { enabled: true });
		await session.session.prompt("/orchestrator-watchdog resume");
		expect(notify).toHaveBeenLastCalledWith(
			"cannot resume watchdog: Plan mode is active. Leave Plan mode, then resume",
			"error",
		);
		extensionApi.appendEntry(PLAN_STATE_ENTRY, { enabled: false });

		events.emit("subagents:completed", { id: "w1", wakesParent: true, settleSeq: 1 });
		await advanceBy();
		await session.session.prompt("/orchestrator-watchdog");
		expect(notify).toHaveBeenLastCalledWith("orchestrator watchdog: suspended, epoch 1", "info");
		await session.session.prompt("/orchestrator-watchdog resume");
		expect(notify).toHaveBeenLastCalledWith("orchestrator watchdog resumed", "info");
	});

	it("stays quiet after resuming an assignment that never saw a material change", async () => {
		const session = await start();
		session.setResponses([
			fauxAssistantMessage("provider failed", { stopReason: "error", errorMessage: "boom" }),
			fauxAssistantMessage("unexpected nudge"),
		]);
		await session.session.prompt("/orchestrator queue");
		await session.session.prompt("/orchestrator-watchdog resume");
		expect(notify).toHaveBeenLastCalledWith("orchestrator watchdog resumed", "info");
		await advanceBy();
		expect(spoken(session)).toEqual(["provider failed"]);
	});

	it("surfaces a stall when the nudge was ignored while quota was parked at settle", async () => {
		const session = await start();
		session.setResponses([
			...reconcileTurn("actionable"),
			fauxAssistantMessage("actionable yield"),
			() => {
				// Quota parks mid-run, so the settle hook sees the watchdog ineligible.
				events.emit("subagents:scheduled", {
					type: "added",
					job: { id: "q1", quotaParked: true, enabled: true, lastStatus: "pending" },
				});
				return fauxAssistantMessage("ignored nudge");
			},
			fauxAssistantMessage("unexpected"),
		]);
		await session.session.prompt("/orchestrator queue");
		expect(spoken(session)).toEqual(["actionable yield", "ignored nudge"]);
		expect(notify).not.toHaveBeenCalled();
		events.emit("subagents:scheduled", { type: "removed", jobId: "q1" });
		await advanceBy();
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("orchestrator watchdog stalled"), "warning");
		expect(spoken(session)).toHaveLength(2);
	});

	it("keeps an armed wake across Plan mode and re-checks until it is left", async () => {
		const session = await start();
		session.setResponses([
			...reconcileTurn("owner_wait"),
			fauxAssistantMessage("waiting"),
			fauxAssistantMessage("after plan"),
		]);
		await session.session.prompt("/orchestrator queue");
		extensionApi.appendEntry(PLAN_STATE_ENTRY, { enabled: true });
		events.emit("subagents:completed", { id: "w1", wakesParent: true, settleSeq: 1 });
		await advanceBy();
		await advanceBy(60_000);
		expect(spoken(session)).toEqual(["waiting"]);
		extensionApi.appendEntry(PLAN_STATE_ENTRY, { enabled: false });
		await advanceBy(60_000);
		expect(spoken(session)).toEqual(["waiting", "after plan"]);
	});

	it("gives up re-checking Plan mode after a bounded time and re-arms on the next material event", async () => {
		const session = await start();
		session.setResponses([
			...reconcileTurn("owner_wait"),
			fauxAssistantMessage("waiting"),
			fauxAssistantMessage("late"),
		]);
		await session.session.prompt("/orchestrator queue");
		extensionApi.appendEntry(PLAN_STATE_ENTRY, { enabled: true });
		events.emit("subagents:completed", { id: "w1", wakesParent: true, settleSeq: 1 });
		await advanceBy();
		for (let i = 0; i < 200; i++) await advanceBy(30_000);
		extensionApi.appendEntry(PLAN_STATE_ENTRY, { enabled: false });
		await advanceBy(60_000);
		expect(spoken(session)).toEqual(["waiting"]);
		events.emit("subagents:completed", { id: "w2", wakesParent: true, settleSeq: 2 });
		await advanceBy();
		expect(spoken(session)).toEqual(["waiting", "late"]);
	});

	it("keeps giving up on Plan mode while unrelated schedule updates keep arriving", async () => {
		const session = await start();
		session.setResponses([
			...reconcileTurn("owner_wait"),
			fauxAssistantMessage("waiting"),
			fauxAssistantMessage("late"),
		]);
		await session.session.prompt("/orchestrator queue");
		extensionApi.appendEntry(PLAN_STATE_ENTRY, { enabled: true });
		events.emit("subagents:completed", { id: "w1", wakesParent: true, settleSeq: 1 });
		for (let i = 0; i < 5; i++) {
			await advanceBy(30 * 60_000);
			events.emit("subagents:scheduled", { type: "updated", job: { id: "cron", enabled: true, lastStatus: "ok" } });
		}
		expect(clock.pending).toBe(0);
		extensionApi.appendEntry(PLAN_STATE_ENTRY, { enabled: false });
		await advanceBy(60_000);
		expect(spoken(session)).toEqual(["waiting"]);
	});

	it("stalls a root that answers every nudge with actionable but never dispatches", async () => {
		const session = await start();
		session.setResponses([
			...reconcileTurn("actionable"),
			fauxAssistantMessage("yield 1"),
			...reconcileTurn("actionable"),
			fauxAssistantMessage("yield 2"),
			...reconcileTurn("actionable"),
			fauxAssistantMessage("yield 3"),
			fauxAssistantMessage("unexpected"),
		]);
		await session.session.prompt("/orchestrator queue");
		expect(spoken(session)).toEqual(["yield 1", "yield 2", "yield 3"]);
		expect(notify).toHaveBeenCalledExactlyOnceWith(
			"orchestrator watchdog stalled: actionable retry limit reached with no material change; /orchestrator-watchdog resume or stop",
			"warning",
		);
		expect(clock.pending).toBe(0);
	});

	it("clears a cap stall on a later material event and keeps counting only answered nudges", async () => {
		const session = await start();
		session.setResponses([
			// Several dispatches reconciled in one turn answer no nudge and never count toward the cap.
			...reconcileTurn("actionable"),
			...reconcileTurn("actionable"),
			...reconcileTurn("actionable"),
			fauxAssistantMessage("yield 1"),
			...reconcileTurn("actionable"),
			fauxAssistantMessage("yield 2"),
			...reconcileTurn("actionable"),
			fauxAssistantMessage("yield 3"),
			fauxAssistantMessage("after event"),
			fauxAssistantMessage("unexpected"),
		]);
		await session.session.prompt("/orchestrator queue");
		expect(spoken(session)).toEqual(["yield 1", "yield 2", "yield 3"]);
		expect(notify.mock.calls.filter(([m]) => m.includes("stalled"))).toHaveLength(1);
		expect(clock.pending).toBe(0);
		events.emit("subagents:completed", { id: "w1", wakesParent: true, settleSeq: 1 });
		await advanceBy();
		expect(spoken(session)).toEqual(["yield 1", "yield 2", "yield 3", "after event"]);
	});

	it("lets a live continuation from another handler supersede the nudge", async () => {
		// Loaded before the kit, like a todo reminder: it continues the run at the first yield.
		const reminder = (pi: ExtensionAPI): void => {
			let sent = false;
			pi.on("agent_before_settle", (settle) => {
				if (sent) return;
				sent = true;
				return {
					entries: [
						...settle.entries,
						{ type: "custom_message", customType: "test:reminder", content: "todo reminder", display: false },
					],
					continue: true,
				};
			});
		};
		const session = await start({ extra: reminder });
		session.setResponses([
			...reconcileTurn("actionable"),
			fauxAssistantMessage("yield"),
			fauxAssistantMessage("reminder handled"),
			fauxAssistantMessage("nudged"),
			fauxAssistantMessage("unexpected"),
		]);
		await session.session.prompt("/orchestrator queue");
		// The continuation owns the first yield; the nudge arrives only at the next real one.
		expect(spoken(session)).toEqual(["yield", "reminder handled", "nudged"]);
		const kinds = session.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom_message")
			.map((entry) => entry.customType);
		expect(kinds).toEqual(["test:reminder", "session-kit:orchestrator-watchdog"]);
	});

	it("does not nudge from a wake that fires while a turn is running", async () => {
		const session = await start();
		session.setResponses([
			...reconcileTurn("owner_wait"),
			() => {
				events.emit("subagents:completed", { id: "w1", wakesParent: true, settleSeq: 1 });
				clock.advance(4_000);
				return fauxAssistantMessage("still working");
			},
			...reconcileTurn("owner_wait"),
			fauxAssistantMessage("settle nudge handled"),
		]);
		await session.session.prompt("/orchestrator queue");
		expect(spoken(session)).toEqual(["still working", "settle nudge handled"]);
	});

	it("nudges after Plan mode exit even when a new agent run started in between", async () => {
		const session = await start();
		session.setResponses([
			...reconcileTurn("owner_wait"),
			fauxAssistantMessage("waiting"),
			fauxAssistantMessage("plan question answered"),
			...reconcileTurn("owner_wait"),
			fauxAssistantMessage("after plan"),
		]);
		await session.session.prompt("/orchestrator queue");
		extensionApi.appendEntry(PLAN_STATE_ENTRY, { enabled: true });
		events.emit("subagents:completed", { id: "w1", wakesParent: true, settleSeq: 1 });
		// A new run (human input) starts and settles in Plan mode; its yield must not drop the wake.
		await session.session.prompt("what is left?");
		expect(spoken(session)).toEqual(["waiting", "plan question answered"]);
		expect(clock.pending).toBe(1);
		extensionApi.appendEntry(PLAN_STATE_ENTRY, { enabled: false });
		await advanceBy(60_000);
		expect(spoken(session)).toEqual(["waiting", "plan question answered", "after plan"]);
	});

	it("does not stall a root that re-reconciles actionable after each nudge, but stalls an ignored one", async () => {
		const session = await start();
		session.setResponses([
			...reconcileTurn("actionable"),
			fauxAssistantMessage("yield 1"),
			...reconcileTurn("actionable"),
			fauxAssistantMessage("yield 2"),
			fauxAssistantMessage("ignored"),
			fauxAssistantMessage("unexpected"),
		]);
		await session.session.prompt("/orchestrator queue");
		expect(spoken(session)).toEqual(["yield 1", "yield 2", "ignored"]);
		expect(notify.mock.calls.filter(([m]) => m.includes("stalled"))).toHaveLength(1);
		await advanceBy(33 * 3_600_000);
		expect(spoken(session)).toHaveLength(3);
		expect(clock.pending).toBe(0);
	});

	it("never leaves an unaddressed material change without exactly one pending wake, a nudge or a stall", async () => {
		const STATUS = /^orchestrator watchdog: (active|suspended), epoch (\d+)/;
		const statusOf = async (session: Harness): Promise<{ text: string; epoch: number; stalled: boolean }> => {
			await session.session.prompt("/orchestrator-watchdog");
			const text = notify.mock.calls.at(-1)?.[0] ?? "";
			const match = STATUS.exec(text);
			expect(match, `status was not an armed assignment: ${text}`).not.toBeNull();
			return { text, epoch: Number(match?.[2]), stalled: text.includes("stalled") };
		};
		for (let seed = 1; seed <= 12; seed++) {
			const session = await start();
			let rng = seed * 7919;
			const next = (n: number): number => {
				rng = (rng * 1103515245 + 12345) % 2147483648;
				return rng % n;
			};
			session.setResponses(Array.from({ length: 400 }, (_, i) => fauxAssistantMessage(`ok ${i}`)));
			await session.session.prompt("/orchestrator queue");
			let parked = false;
			let plan = false;
			let seq = 0;
			let armedSteps = 0;
			const emitCompletion = (step: number): void => {
				events.emit("subagents:completed", { id: `w${seed}-${step}`, wakesParent: true, settleSeq: ++seq });
			};
			const setParked = (value: boolean): void => {
				parked = value;
				events.emit(
					"subagents:scheduled",
					parked
						? { type: "added", job: { id: "q", quotaParked: true, enabled: true, lastStatus: "pending" } }
						: { type: "removed", jobId: "q" },
				);
			};
			const setPlan = (value: boolean): void => {
				plan = value;
				extensionApi.appendEntry(PLAN_STATE_ENTRY, { enabled: plan });
			};
			for (let step = 0; step < 30; step++) {
				// Step 0 is always a worker completion so every seed exercises the armed branch.
				switch (step === 0 ? 0 : next(8)) {
					case 0:
						emitCompletion(step);
						break;
					case 1:
						events.emit("session-kit:monitor:stopped", {
							id: `m${step}`,
							sessionId: session.sessionManager.getSessionId(),
						});
						break;
					case 2:
						setParked(!parked);
						break;
					case 3:
						setPlan(!plan);
						break;
					case 4:
						await session.session.prompt(`human ${step}`);
						break;
					case 5:
						await session.session.prompt("/orchestrator-watchdog resume");
						break;
					default:
						await advanceBy(next(2) ? 4_000 : 30_000);
				}
				await session.session.waitForIdle();
				const { text, epoch, stalled } = await statusOf(session);
				// No reconciliation ever happens here, so any epoch above 0 is an unaddressed change.
				const armed = epoch > 0 && !stalled;
				if (armed) armedSteps++;
				expect(clock.pending, `seed ${seed} step ${step}: ${text}`).toBe(armed ? 1 : 0);
			}
			expect(armedSteps, `seed ${seed} never exercised the armed branch`).toBeGreaterThanOrEqual(1);
			// Unblock the root: the unaddressed change must now turn into a nudge and then a stall.
			if (parked) setParked(false);
			if (plan) setPlan(false);
			await advanceBy(30_000);
			await advanceBy(30_000);
			const final = await statusOf(session);
			expect(final.stalled, `seed ${seed} ended unnudged: ${final.text}`).toBe(true);
			expect(clock.pending).toBe(0);
			await h?.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			expect(clock.pending).toBe(0);
			await teardown();
		}
	});

	/** A background agent this session saw start and finish; its completion notice is still due. */
	const finishBackground = (id: string, settleSeq: number): void => {
		events.emit("subagents:created", { id, isBackground: true });
		events.emit("subagents:started", { id });
		events.emit("subagents:completed", { id, wakesParent: true, settleSeq });
	};

	it("waits one re-check for a completion notice, then wakes without it", async () => {
		const session = await start();
		session.setResponses([
			...reconcileTurn("external_wait"),
			fauxAssistantMessage("waiting"),
			...reconcileTurn("external_wait"),
			fauxAssistantMessage("no notice came"),
			...reconcileTurn("external_wait"),
			fauxAssistantMessage("prompt again"),
		]);
		await session.session.prompt("/orchestrator drive the queue");
		finishBackground("held-1", 1);
		await advanceBy(4_000);
		await advanceBy(29_999);
		expect(spoken(session)).toEqual(["waiting"]);
		await advanceBy(1);
		expect(spoken(session)).toEqual(["waiting", "no notice came"]);
		// The notice that never came no longer holds anything: the next event wakes at the prompt cadence.
		events.emit("subagents:completed", { id: "plain-2", wakesParent: true, settleSeq: 2 });
		await advanceBy(4_000);
		expect(spoken(session)).toEqual(["waiting", "no notice came", "prompt again"]);
	});

	type CheckpointMessages = { messages: readonly { role: string; toolName?: string }[] };
	/** The JSON of the latest checkpoint tool result the model was shown. */
	const lastCheckpoint = (ctx: CheckpointMessages) => {
		const result = ctx.messages
			.filter((m) => m.role === "toolResult" && m.toolName === "orchestrator_checkpoint")
			.at(-1);
		return JSON.parse(getMessageText(result as never)) as {
			assignment: string;
			epoch: number;
			status: string;
			stale?: boolean;
			note?: string;
			receipt?: unknown;
			reconcile?: { action: "reconcile"; assignment: string; epoch: number };
			results?: string[];
		};
	};
	/** Read `status`, let a worker finish, then reconcile the epoch that just went stale. */
	const staleReconcile = [
		fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", { action: "status" })], { stopReason: "toolUse" }),
		(ctx: CheckpointMessages) => {
			const { assignment, epoch } = lastCheckpoint(ctx);
			events.emit("subagents:completed", { id: "racing-worker", wakesParent: true, settleSeq: 1 });
			return fauxAssistantMessage(
				[fauxToolCall("orchestrator_checkpoint", { action: "reconcile", assignment, epoch, result: "owner_wait" })],
				{ stopReason: "toolUse" },
			);
		},
	];

	it("answers a stale epoch with a normal result that carries the retry, and records the retry", async () => {
		const session = await start();
		let stale: ReturnType<typeof lastCheckpoint> | undefined;
		session.setResponses([
			...staleReconcile,
			(ctx: CheckpointMessages) => {
				stale = lastCheckpoint(ctx);
				if (!stale.reconcile) throw new Error("expected ready-to-send reconcile arguments");
				return fauxAssistantMessage(
					[fauxToolCall("orchestrator_checkpoint", { ...stale.reconcile, result: "owner_wait" })],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("recovered"),
		]);
		await session.session.prompt("/orchestrator queue");
		expect(stale).toEqual({
			assignment: expect.any(String),
			epoch: 1,
			status: "active",
			stale: true,
			note: "Stale checkpoint: epoch 0 is no longer current, so nothing was recorded. Send the returned reconcile object with result added.",
			reconcile: { action: "reconcile", assignment: stale?.assignment, epoch: 1 },
			results: ["actionable", "owner_wait", "external_wait", "complete"],
		});
		expect(spoken(session)).toEqual(["recovered"]);
		// A stale epoch is not a failed call: no row of the turn is an error.
		const ends = session.eventsOfType("tool_execution_end");
		expect(ends.map((event) => event.isError)).toEqual([false, false, false]);
		expect(ends[1]?.result.details).toEqual({ assignment: stale?.assignment, epoch: 1, status: "active", stale: true });
		// The retry was recorded: the wait receipt keeps later wakes quiet.
		await advanceBy(3_600_000);
		expect(spoken(session)).toEqual(["recovered"]);
		expect(notify).not.toHaveBeenCalled();
	});

	it("nudges again when a stale checkpoint is left unrecorded", async () => {
		const session = await start();
		session.setResponses([
			...staleReconcile,
			fauxAssistantMessage("moved on without retrying"),
			...reconcileTurn("owner_wait"),
			fauxAssistantMessage("reconciled after the nudge"),
			fauxAssistantMessage("unexpected extra turn"),
		]);
		await session.session.prompt("/orchestrator queue");
		expect(spoken(session)).toEqual(["moved on without retrying", "reconciled after the nudge"]);
		const nudges = session.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === "session-kit:orchestrator-watchdog");
		expect(nudges).toHaveLength(1);
		expect(session.eventsOfType("tool_execution_end").every((event) => !event.isError)).toBe(true);
		await advanceBy(3_600_000);
		expect(notify).not.toHaveBeenCalled();
		expect(session.getPendingResponseCount()).toBe(1);
	});

	it("answers each nudge with one checkpoint call, naming the epoch it was raised for", async () => {
		const session = await start();
		const named: ReturnType<typeof nudgeArguments>[] = [];
		const answer = (ctx: CheckpointMessages) => {
			named.push(nudgeArguments(ctx));
			return reconcileNudge("external_wait")(ctx);
		};
		session.setResponses([
			fauxAssistantMessage("armed"),
			answer,
			fauxAssistantMessage("first"),
			answer,
			fauxAssistantMessage("second"),
			fauxAssistantMessage("unexpected"),
		]);
		await session.session.prompt("/orchestrator queue");
		events.emit("subagents:completed", { id: "w1", wakesParent: true, settleSeq: 1 });
		await advanceBy();
		events.emit("subagents:completed", { id: "w2", wakesParent: true, settleSeq: 2 });
		await advanceBy();
		await advanceBy(3_600_000);
		expect(spoken(session)).toEqual(["armed", "first", "second"]);
		const assignment = named[0]?.assignment;
		expect(named).toEqual([
			{ action: "reconcile", assignment, epoch: 1 },
			{ action: "reconcile", assignment, epoch: 2 },
		]);
		const ends = session.eventsOfType("tool_execution_end");
		expect(ends.map((event) => event.isError)).toEqual([false, false]);
		expect(notify).not.toHaveBeenCalled();
	});

	it("answers a nudge whose epoch has moved as stale, and records the retry", async () => {
		const session = await start();
		let stale: ReturnType<typeof lastCheckpoint> | undefined;
		session.setResponses([
			fauxAssistantMessage("armed"),
			(ctx: CheckpointMessages) => {
				events.emit("subagents:completed", { id: "racing-worker", wakesParent: true, settleSeq: 2 });
				return reconcileNudge("owner_wait")(ctx);
			},
			(ctx: CheckpointMessages) => {
				stale = lastCheckpoint(ctx);
				return fauxAssistantMessage(
					[fauxToolCall("orchestrator_checkpoint", { ...stale.reconcile, result: "owner_wait" })],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("recovered"),
			fauxAssistantMessage("unexpected"),
		]);
		await session.session.prompt("/orchestrator queue");
		events.emit("subagents:completed", { id: "w1", wakesParent: true, settleSeq: 1 });
		await advanceBy();
		await advanceBy(3_600_000);
		expect(stale).toMatchObject({ epoch: 2, stale: true, reconcile: { epoch: 2 } });
		expect(spoken(session)).toEqual(["armed", "recovered"]);
		expect(session.eventsOfType("tool_execution_end").map((event) => event.isError)).toEqual([false, false]);
		expect(notify).not.toHaveBeenCalled();
	});

	it.each([
		["an epoch above the current one", (epoch: number) => epoch + 5, /^Stale checkpoint; re-read status/],
		[
			"a negative epoch",
			() => -1,
			/^Validation failed for tool "orchestrator_checkpoint":\n {2}- epoch: expected >= 0/,
		],
	])("rejects %s for the current assignment as wrong input", async (_name, wrong, message) => {
		const session = await start();
		let error = "";
		session.setResponses([
			fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", { action: "status" })], { stopReason: "toolUse" }),
			(ctx: CheckpointMessages) => {
				const { assignment, epoch } = lastCheckpoint(ctx);
				return fauxAssistantMessage(
					[
						fauxToolCall("orchestrator_checkpoint", {
							action: "reconcile",
							assignment,
							epoch: wrong(epoch),
							result: "owner_wait",
						}),
					],
					{ stopReason: "toolUse" },
				);
			},
			(ctx: CheckpointMessages) => {
				const result = ctx.messages
					.filter((m) => m.role === "toolResult" && m.toolName === "orchestrator_checkpoint")
					.at(-1);
				error = getMessageText(result as never);
				return fauxAssistantMessage("rejected");
			},
		]);
		await session.session.prompt("/orchestrator queue");
		// The epoch never existed, so it did not go stale: an error row, not a retry offer.
		expect(error).toMatch(message);
		expect(session.eventsOfType("tool_execution_end").map((event) => event.isError)).toEqual([false, true]);
		expect(spoken(session)).toEqual(["rejected"]);
	});

	it("requires explicit resume for a suspended assignment", async () => {
		const session = await start();
		session.setResponses([fauxAssistantMessage("failed", { stopReason: "error", errorMessage: "boom" })]);
		await session.session.prompt("/orchestrator queue");
		let error = "";
		session.setResponses([
			...reconcileTurn("owner_wait"),
			(ctx: { messages: readonly { role: string; toolName?: string }[] }) => {
				const result = ctx.messages
					.filter((m) => m.role === "toolResult" && m.toolName === "orchestrator_checkpoint")
					.at(-1);
				error = getMessageText(result as never);
				return fauxAssistantMessage("suspended");
			},
		]);
		await session.session.prompt("check");
		expect(error).toBe("Suspended assignment; request explicit resume");
	});

	it("returns ready-to-send reconcile arguments from status and still rejects malformed calls", async () => {
		const session = await start();
		const checkpoint = (args: Parameters<typeof fauxToolCall>[1]) =>
			fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", args)], { stopReason: "toolUse" });
		session.setResponses([
			checkpoint({}),
			checkpoint({ action: "status" }),
			checkpoint({ action: "reconcile", assignment: "a", epoch: "0", state: "complete" }),
			checkpoint({ action: "reconcile", assignment: "a", epoch: 0, result: "done" }),
			...reconcileTurn("complete"),
			fauxAssistantMessage("finished"),
		]);
		await session.session.prompt("/orchestrator queue");
		const ends = session.eventsOfType("tool_execution_end");
		const text = (index: number) => getMessageText(ends[index]?.result as never);
		expect(ends.map((end) => end.isError)).toEqual([true, false, true, true, false, false]);
		expect(text(0)).toContain('- action: expected one of ["status","reconcile"]');
		const status = JSON.parse(text(1)) as { assignment: string; reconcile: unknown; results: unknown };
		expect(status.reconcile).toEqual({ action: "reconcile", assignment: status.assignment, epoch: 0 });
		expect(status.results).toEqual(["actionable", "owner_wait", "external_wait", "complete"]);
		expect(text(2)).toContain("- result: missing");
		expect(text(2)).toContain("- epoch: expected integer, got string");
		expect(text(3)).toContain('- result: expected one of ["actionable","owner_wait","external_wait","complete"]');
		// Only `status` offers follow-up arguments: an accepted receipt has nothing left to send.
		const receipt = JSON.parse(text(5)) as Record<string, unknown>;
		expect(receipt).toMatchObject({ status: "stopped", receipt: { epoch: 0, result: "complete" } });
		expect(receipt).not.toHaveProperty("reconcile");
		expect(receipt).not.toHaveProperty("results");
	});

	it("rejects checkpoint calls without an active assignment or for a stale assignment", async () => {
		const session = await start();
		session.setResponses([
			fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", { action: "status" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("no assignment"),
		]);
		await session.session.prompt("just chatting");
		const noAssignment = session.eventsOfType("tool_execution_end").at(-1);
		expect(noAssignment?.isError).toBe(true);

		session.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("orchestrator_checkpoint", {
						action: "reconcile",
						assignment: "wrong",
						epoch: 0,
						result: "owner_wait",
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("stale"),
			fauxAssistantMessage("nudged"),
		]);
		await session.session.prompt("/orchestrator queue");
		const stale = session.eventsOfType("tool_execution_end").at(-1);
		expect(stale?.isError).toBe(true);
	});

	it("defers a wake in Plan mode, handles array user message content, and stays inactive in child sessions", async () => {
		const session = await start();
		session.setResponses([...reconcileTurn("owner_wait"), fauxAssistantMessage("waiting")]);
		await session.session.prompt("/orchestrator queue");

		// Arm timer via material event, then enter Plan mode before it fires so the wake defers without nudging.
		events.emit("subagents:completed", { id: "w2", wakesParent: true, settleSeq: 2 });
		extensionApi.appendEntry(PLAN_STATE_ENTRY, { enabled: true });
		await advanceBy();
		expect(spoken(session)).toEqual(["waiting"]);
		extensionApi.appendEntry(PLAN_STATE_ENTRY, { enabled: false });

		// Emit extension-sourced input and message_start with both string and array content blocks.
		await session.session.extensionRunner.emitInput("extension-injected", undefined, "extension");
		await session.session.extensionRunner.emit({
			type: "message_start",
			message: { role: "user", content: "plain string", timestamp: 2 },
		});
		await session.session.extensionRunner.emit({
			type: "message_start",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "expanded text" },
					{ type: "image", data: "", mimeType: "image/png" },
				],
				timestamp: 3,
			},
		});
		await session.session.extensionRunner.emit({
			type: "agent_before_settle",
			outcome: "completed",
			continue: true,
			entries: [],
			context: { pendingMessages: [] },
		} as never);
		expect(spoken(session)).toEqual(["waiting"]);

		// Child session ignores watchdog commands and cannot arm or call checkpoint.
		await teardown();

		const child = await start({ sessionName: "worker#deadbeef" });
		child.setResponses([
			fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", { action: "status" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("child done"),
		]);
		await child.session.prompt("/orchestrator child");
		await child.session.prompt("/orchestrator-watchdog");
		expect(notify).not.toHaveBeenCalled();
		const leaf = child.sessionManager.getLeafId();
		await child.session.extensionRunner.emit({ type: "session_tree", newLeafId: leaf, oldLeafId: leaf });
		expect(spoken(child)).toEqual(["child done"]);
	});
});
