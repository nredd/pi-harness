/** Exercise the real prompt-template expansion and root settlement with a fake clock. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DefaultResourceLoader, type ExtensionAPI, SettingsManager } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import {
	createHarness,
	createTestUiContext,
	fauxAssistantMessage,
	fauxToolCall,
	getUserTexts,
	type Harness,
} from "@nredd/pi-test-lib/harness";
import { afterEach, describe, expect, it } from "vitest";
import { createSessionKit } from "../../packages/session-kit/src/index.ts";
import { ControlledProcesses, configFor, spoken } from "../../packages/session-kit/tests/fixtures/session.ts";
import { advance, type Notify, notifyMock, reconcileTurn } from "../../packages/session-kit/tests/fixtures/watchdog.ts";
import { isolateStackHome, loadFork } from "./support.ts";

const HOUR = 3_600_000;

describe("orchestrator watchdog at the real yield boundary", () => {
	let home: Awaited<ReturnType<typeof isolateStackHome>> | undefined;
	let h: Harness | undefined;
	let events: ExtensionAPI["events"];
	let clock: FakeClock;
	let processes: ControlledProcesses;
	let notify: Notify;

	async function start(): Promise<Harness> {
		home = await isolateStackHome();
		clock = new FakeClock();
		processes = new ControlledProcesses(clock);
		notify = notifyMock();
		const agentDir = join(home.root, "agent");
		mkdirSync(join(agentDir, "prompts"), { recursive: true });
		writeFileSync(
			join(agentDir, "prompts", "orchestrator.md"),
			"---\ndescription: Drive the scoped issue and PR fleet in this main session\n---\nRead `~/.pi/agent/agents/orchestrator.md` and execute its main session loop here. You own dispatch, monitoring and merge admission; do not delegate the driver role.\n\nUser scope and constraints: $ARGUMENTS\n",
		);
		const loader = new DefaultResourceLoader({
			cwd: home.root,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			noExtensions: true,
			noSkills: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [
				await loadFork("rpiv-todo"),
				createSessionKit({
					config: configFor("monitor", "watchdog"),
					agentDir,
					monitorRoot: join(home.root, "monitors"),
					clock,
					spawnMonitor: processes.spawn,
				}),
				(pi) => {
					events = pi.events;
				},
			],
		});
		await loader.reload();
		h = await createHarness({
			cwd: home.root,
			resourceLoader: loader,
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
		});
		await h.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext({ notify }) });
		return h;
	}

	const advanceBy = (ms: number) => advance(h, clock, ms);

	afterEach(async () => {
		await h?.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		h?.cleanup();
		h = undefined;
		await home?.cleanup();
		home = undefined;
	});

	const COMPLETION = {
		id: "worker-0",
		type: "general-purpose",
		description: "Implement the scoped fix",
		handle: "general-purpose-0",
		spawnSeq: 1,
		settleSeq: 2,
		wakesParent: true,
		status: "completed",
		toolUses: 1,
		durationMs: 100,
	};

	/** Each case isolates one material source; a yield without it is quiet, so removing it turns this red. */
	const SOURCES = {
		"todo deferral, monitor stop and worker completion": { monitor: true, completion: true },
		"worker completion alone": { monitor: false, completion: true },
		"monitor stop alone": { monitor: true, completion: false },
	};

	it.each(Object.entries(SOURCES))("nudges once for %s then stalls", async (_name, { monitor, completion }) => {
		const session = await start();
		session.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("todo", { action: "create", subject: "PR awaiting owner decision" }),
					fauxToolCall("todo", { action: "create", subject: "Dispatch independent queue item" }),
					...(monitor
						? [fauxToolCall("monitor_start", { name: "obsolete-ci", argv: ["/bin/echo", "run"], match: "PASS|FAIL" })]
						: []),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[
					fauxToolCall("todo", { action: "update", id: 1, status: "deferred", reason: "Awaiting owner decision" }),
					...(monitor ? [fauxToolCall("monitor_stop", { id: "obsolete-ci" })] : []),
				],
				{ stopReason: "toolUse" },
			),
			() => {
				// A worker finishes while the root is still turning; its notice is a material event.
				if (completion) events.emit("subagents:completed", COMPLETION);
				return fauxAssistantMessage("PR parked for owner; obsolete CI monitor stopped.");
			},
			fauxAssistantMessage("I will check the independent queue."),
			fauxAssistantMessage("unexpected extra turn"),
		]);
		await session.session.prompt("/orchestrator ship the scoped issues");
		expect(getUserTexts(session)[0]).toContain("User scope and constraints: ship the scoped issues");
		expect(session.eventsOfType("tool_execution_end").every((event) => !event.isError)).toBe(true);
		if (monitor) expect(processes.last.terminations).toHaveLength(1);
		await advanceBy(HOUR);
		expect(spoken(session)).toEqual([
			"PR parked for owner; obsolete CI monitor stopped.",
			"I will check the independent queue.",
		]);
		const nudges = session.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === "session-kit:orchestrator-watchdog");
		expect(nudges).toHaveLength(1);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("orchestrator watchdog stalled"), "warning");
		await session.session.prompt("/orchestrator-watchdog");
		expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/epoch [1-9]\d*, stalled/), "info");
		await advanceBy(33 * HOUR);
		expect(spoken(session)).toHaveLength(2);
	});

	it("keeps an owner-only reconciled wait quiet and ignores duplicate completion notices", async () => {
		const session = await start();
		session.setResponses([
			...reconcileTurn("owner_wait"),
			fauxAssistantMessage("Only the owner decision remains."),
			fauxAssistantMessage("unexpected continuation"),
		]);
		await session.session.prompt("/orchestrator wait for owner");
		expect(session.eventsOfType("tool_execution_end").map((event) => event.isError)).toEqual([false, false]);
		expect(spoken(session)).toEqual(["Only the owner decision remains."]);
		await advanceBy(33 * HOUR);
		expect(spoken(session)).toHaveLength(1);
		const completion = {
			id: "worker-1",
			type: "general-purpose",
			description: "Implement the scoped fix",
			handle: "general-purpose-1",
			spawnSeq: 1,
			settleSeq: 2,
			wakesParent: true,
			status: "completed",
			toolUses: 1,
			durationMs: 100,
		};
		const monitor = { id: "m1", name: "ci", sessionId: session.sessionManager.getSessionId() };
		session.setResponses([
			...reconcileTurn("owner_wait"),
			fauxAssistantMessage("checked completion"),
			...reconcileTurn("owner_wait"),
			fauxAssistantMessage("checked monitor"),
			fauxAssistantMessage("duplicate wake"),
		]);
		// Missing sequence or wake authority, foreground completions and another session's monitor
		// must not invalidate the owner's receipt.
		events.emit("subagents:completed", { ...completion, settleSeq: undefined });
		events.emit("subagents:completed", { ...completion, wakesParent: undefined });
		events.emit("subagents:completed", { ...completion, wakesParent: false });
		events.emit("subagents:completed", { ...completion, id: undefined });
		events.emit("session-kit:monitor:stopped", { ...monitor, sessionId: "other-session" });
		events.emit("session-kit:monitor:stopped", { ...monitor, sessionId: undefined });
		await advanceBy(HOUR);
		expect(spoken(session)).toEqual(["Only the owner decision remains."]);
		// A real parent-waking completion invalidates the receipt once, even if replayed later.
		events.emit("subagents:completed", completion);
		await advanceBy(HOUR);
		expect(spoken(session)).toEqual(["Only the owner decision remains.", "checked completion"]);
		expect(session.eventsOfType("tool_execution_end").map((event) => event.isError)).toEqual([
			false,
			false,
			false,
			false,
		]);
		events.emit("subagents:completed", completion);
		await advanceBy(HOUR);
		expect(spoken(session)).toHaveLength(2);
		// The same monitor identity from the current session is material, but its replay is not.
		events.emit("session-kit:monitor:stopped", monitor);
		await advanceBy(HOUR);
		expect(spoken(session)).toEqual(["Only the owner decision remains.", "checked completion", "checked monitor"]);
		expect(session.eventsOfType("tool_execution_end").map((event) => event.isError)).toEqual([
			false,
			false,
			false,
			false,
			false,
			false,
		]);
		events.emit("session-kit:monitor:stopped", monitor);
		await advanceBy(33 * HOUR);
		expect(spoken(session)).toHaveLength(3);
	});

	it("does not wake after an explicit watchdog stop", async () => {
		const session = await start();
		session.setResponses([fauxAssistantMessage("waiting"), fauxAssistantMessage("unexpected wake")]);
		await session.session.prompt("/orchestrator drive the queue");
		// A pending material wake is cancelled by the stop, and later events stay quiet.
		events.emit("subagents:completed", { id: "worker-1", wakesParent: true, settleSeq: 3 });
		await session.session.prompt("/orchestrator-watchdog stop");
		events.emit("subagents:completed", {
			id: "worker-2",
			type: "general-purpose",
			description: "Implement the scoped fix",
			handle: "general-purpose-2",
			spawnSeq: 3,
			settleSeq: 4,
			wakesParent: true,
			status: "completed",
			toolUses: 1,
			durationMs: 100,
		});
		events.emit("session-kit:monitor:stopped", {
			id: "m2",
			name: "ci",
			sessionId: session.sessionManager.getSessionId(),
		});
		await advanceBy(33 * HOUR);
		expect(spoken(session)).toEqual(["waiting"]);
	});

	it("cancels pending wakes and disarms on session teardown", async () => {
		const session = await start();
		session.setResponses([
			...reconcileTurn("external_wait"),
			fauxAssistantMessage("waiting on external"),
			fauxAssistantMessage("unexpected post-shutdown wake"),
		]);
		await session.session.prompt("/orchestrator wait on external");
		events.emit("subagents:completed", {
			id: "worker-3",
			type: "general-purpose",
			description: "Finish work",
			handle: "general-purpose-3",
			spawnSeq: 5,
			settleSeq: 6,
			wakesParent: true,
			status: "completed",
			toolUses: 1,
			durationMs: 100,
		});
		await session.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		await advanceBy(33 * HOUR);
		expect(spoken(session)).toEqual(["waiting on external"]);
	});
});
