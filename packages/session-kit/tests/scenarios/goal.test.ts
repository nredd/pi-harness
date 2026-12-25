import { getCurrentTools } from "@earendil-works/pi-ai/compat";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { nextEvent, outcomes, toolCall } from "@nredd/pi-test-lib/faux";
import { createTestUiContext, type FauxResponseFactory, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import { turnTokens } from "../../src/goal/index.ts";
import { complete, configFor, EVIDENCE, goalStates, nudges, ScenarioFixture, spoken } from "../fixtures/session.ts";

describe("goals through a real session", () => {
	let fixture: ScenarioFixture | undefined;
	async function start() {
		fixture = new ScenarioFixture();
		return fixture.start(configFor("goal"));
	}
	afterEach(() => fixture?.cleanup());

	it("keeps one tool list and answers that there is no goal on a model without native tool changes", async () => {
		fixture = new ScenarioFixture();
		const harness = await fixture.start(configFor("goal"), { plainTools: true });
		const offered: string[][] = [];
		const answer =
			(message: ReturnType<typeof fauxAssistantMessage>): FauxResponseFactory =>
			(context) => {
				offered.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return message;
			};
		harness.setResponses([
			complete(),
			answer(fauxAssistantMessage("no goal then")),
			answer(complete()),
			answer(fauxAssistantMessage("done")),
		]);
		await harness.session.prompt("go");
		await harness.session.prompt("/goal ship it");
		await harness.session.prompt("go on");
		expect(outcomes(harness, "goal_update").map(({ isError }) => isError)).toEqual([true, false]);
		expect(outcomes(harness, "goal_update")[0]?.text).toContain("no active goal");
		expect(offered).toHaveLength(3);
		expect(offered[0]).toContain("goal_update");
		expect(offered[1]).toEqual(offered[0]);
		expect(offered[2]).toEqual(offered[0]);
	});

	it("goal nudges until evidenced completion", async () => {
		const harness = await start();
		harness.setResponses([
			fauxAssistantMessage("step one"),
			fauxAssistantMessage("step two"),
			fauxAssistantMessage("step three"),
			complete(),
			fauxAssistantMessage("all done"),
		]);
		await harness.session.prompt("/goal ship the widget");
		await harness.session.prompt("go");
		expect(spoken(harness)).toEqual(["step one", "step two", "step three", "all done"]);
		const messages = nudges(harness);
		expect(messages).toHaveLength(3);
		expect(messages[0]).toMatchObject({ content: expect.stringContaining("ship the widget"), display: false });
		expect(goalStates(harness).at(-1)).toMatchObject({ status: "complete", evidence: EVIDENCE, turns: 3 });
		expect(harness.eventsOfType("tool_execution_end")).toHaveLength(1);
	});

	it("goal completion rejects empty evidence then accepts proof", async () => {
		const harness = await start();
		harness.setResponses([complete(""), complete("  "), complete(), fauxAssistantMessage("ok")]);
		await harness.session.prompt("/goal ship it");
		await harness.session.prompt("go");
		const results = outcomes(harness, "goal_update");
		expect(results).toHaveLength(3);
		for (const result of results.slice(0, 2)) {
			expect(result.isError).toBe(true);
			expect(result.text).toContain("evidence required");
		}
		expect(results[2]?.isError).toBe(false);
		expect(goalStates(harness).map((state) => state?.status)).toEqual(["active", "active", "active", "complete"]);
		expect(harness.eventsOfType("tool_execution_end").map((event) => event.isError)).toEqual([true, true, false]);
	});

	it("blocked goal settles without another nudge", async () => {
		const harness = await start();
		harness.setResponses([
			toolCall("goal_update", { status: "blocked", evidence: "no API key" }),
			fauxAssistantMessage("cannot go on"),
			fauxAssistantMessage("SHOULD NOT RUN"),
		]);
		await harness.session.prompt("/goal ship it");
		await harness.session.prompt("go");
		expect(spoken(harness)).toEqual(["cannot go on"]);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(nudges(harness)).toEqual([]);
		expect(goalStates(harness).at(-1)).toMatchObject({ status: "blocked", reason: "no API key" });
	});

	it("parent turn cap stops at three", async () => {
		const harness = await start();
		harness.setResponses(Array.from({ length: 8 }, (_, index) => fauxAssistantMessage(`turn ${index + 1}`)));
		await harness.session.prompt("/goal never done --turns 3");
		await harness.session.prompt("go");
		expect(spoken(harness)).toEqual(["turn 1", "turn 2", "turn 3"]);
		expect(nudges(harness)).toHaveLength(2);
		expect(goalStates(harness).at(-1)).toMatchObject({ status: "budget", turns: 3 });
		expect(harness.getPendingResponseCount()).toBe(5);
	});

	it("parent usage exhausts token budget without another nudge", async () => {
		const harness = await start();
		const first = fauxAssistantMessage("turn 1");
		harness.setResponses([
			first,
			...Array.from({ length: 4 }, (_, index) => fauxAssistantMessage(`turn ${index + 2}`)),
		]);
		await harness.session.prompt("/goal never done --tokens 20000");
		// The core faux provider replaces scripted usage with its own estimate from the request.
		await harness.session.prompt(`go ${"token ".repeat(20_000)}`);
		expect(spoken(harness)).toEqual(["turn 1"]);
		expect(goalStates(harness).at(-1)).toMatchObject({
			status: "budget",
			reason: expect.stringContaining("tokens"),
		});
		expect(goalStates(harness).at(-1)?.tokens).toBeGreaterThanOrEqual(20_000);
		const response = harness.session.messages.find((message) => message.role === "assistant");
		expect(goalStates(harness).at(-1)?.tokens).toBe(turnTokens(response));
		expect(nudges(harness)).toEqual([]);
		expect(harness.getPendingResponseCount()).toBe(4);
		expect(turnTokens({ role: "toolResult", usage: { input: 30_000, output: 100 } })).toBe(0);
	});

	it("goal lifetime changes only goal_update exposure", async () => {
		const harness = await start();
		const offered: string[][] = [];
		const listTools: FauxResponseFactory = (context) => {
			offered.push(
				getCurrentTools(context.messages)
					.map((definition) => definition.name)
					.sort(),
			);
			return fauxAssistantMessage("TOOLS");
		};
		harness.setResponses([listTools, listTools, complete(), listTools, listTools]);
		await harness.session.prompt("plain prompt");
		await harness.session.prompt("/goal ship it");
		await harness.session.prompt("go");
		await harness.session.prompt("after");
		expect(offered).toHaveLength(4);
		const [before, during, afterComplete, after] = offered;
		expect(before).not.toContain("goal_update");
		expect(during).toContain("goal_update");
		expect(during?.filter((name) => name !== "goal_update")).toEqual(before);
		expect(afterComplete).toEqual(before);
		expect(after).toEqual(before);
	});

	it("pause suppresses nudges until explicit resume", async () => {
		const harness = await start();
		harness.setResponses([
			fauxAssistantMessage("a"),
			fauxAssistantMessage("b"),
			complete(),
			fauxAssistantMessage("end"),
		]);
		await harness.session.prompt("/goal ship it");
		await harness.session.prompt("/goal pause");
		await harness.session.prompt("one");
		expect(nudges(harness)).toEqual([]);
		await harness.session.prompt("/goal resume");
		await harness.session.prompt("two");
		expect(nudges(harness)).toHaveLength(1);
		expect(
			goalStates(harness)
				.slice(0, 2)
				.map((state) => state?.status),
		).toEqual(["active", "paused"]);
		expect(goalStates(harness).at(-1)?.status).toBe("complete");
		expect(spoken(harness)).toEqual(["a", "b", "end"]);
	});

	it("ordinary prompt leaves goal inert", async () => {
		const harness = await start();
		harness.setResponses([fauxAssistantMessage("plain"), fauxAssistantMessage("SHOULD NOT RUN")]);
		await harness.session.prompt("hello");
		expect(spoken(harness)).toEqual(["plain"]);
		expect(nudges(harness)).toEqual([]);
		expect(goalStates(harness)).toEqual([]);
		expect(harness.getPendingResponseCount()).toBe(1);
	});

	it("provider error pauses goal at host settlement", async () => {
		const harness = await start();
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "boom: upstream exploded" }),
			fauxAssistantMessage("SHOULD NOT RUN"),
		]);
		await harness.session.prompt("/goal ship it");
		await harness.session.prompt("go");
		expect(spoken(harness)).not.toContain("SHOULD NOT RUN");
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(nudges(harness)).toEqual([]);
		expect(goalStates(harness).at(-1)).toMatchObject({ status: "paused", reason: "provider error" });
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
	});

	it("activates goal_update before the kickoff turn in default sessions without warning", async () => {
		const notices: Array<{ text: string; level?: string }> = [];
		const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			fixture = new ScenarioFixture();
			const harness = await fixture.start(configFor("goal"), {
				kit: { clock: new FakeClock() },
				ui: { notify: (text, level) => notices.push({ text, level }) },
			});
			await harness.session.bindExtensions({
				mode: "tui",
				uiContext: createTestUiContext({ notify: (text, level) => notices.push({ text, level }) }),
			});
			expect(harness.session.getActiveToolNames()).not.toContain("goal_update");
			let kickoffToolNames: string[] = [];
			const settled = nextEvent(harness, "agent_settled");
			harness.setResponses([
				(context) => {
					kickoffToolNames = getCurrentTools(context.messages).map((t) => t.name);
					return complete();
				},
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("/goal ship it");
			await settled;
			await harness.session.waitForIdle();
			expect(kickoffToolNames).toContain("goal_update");
			expect(goalStates(harness).at(-1)?.status).toBe("complete");
			expect(notices.some((n) => n.text.includes("excluded by the session tool allowlist"))).toBe(false);
			expect(stderrSpy).not.toHaveBeenCalled();
		} finally {
			stderrSpy.mockRestore();
		}
	});

	it("respects a tools allowlist excluding goal_update and warns the user in TUI/RPC and print modes", async () => {
		const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		try {
			fixture = new ScenarioFixture();

			// TUI/RPC: notify warning on start, zero stderr, allowlist respected
			const notices: Array<{ text: string; level?: string }> = [];
			const tuiHarness = await fixture.start(configFor("goal"), {
				allowedToolNames: ["read"],
				kit: { clock: new FakeClock() },
			});
			await tuiHarness.session.bindExtensions({
				mode: "tui",
				uiContext: createTestUiContext({ notify: (text, level) => notices.push({ text, level }) }),
			});
			let kickoffToolNames: string[] = [];
			const settled = nextEvent(tuiHarness, "agent_settled");
			tuiHarness.setResponses([
				(context) => {
					kickoffToolNames = getCurrentTools(context.messages).map((t) => t.name);
					return fauxAssistantMessage("cannot call goal_update");
				},
			]);
			await tuiHarness.session.prompt("/goal ship it --turns 1");
			await settled;
			await tuiHarness.session.waitForIdle();
			expect(kickoffToolNames).not.toContain("goal_update");
			expect(tuiHarness.session.getActiveToolNames()).not.toContain("goal_update");
			expect(notices).toContainEqual({
				text: "goal_update is excluded by the session tool allowlist; the model cannot call it to mark this goal complete or blocked",
				level: "warning",
			});
			expect(stderrSpy).not.toHaveBeenCalled();

			// Print mode: warning written to stderr on start and resume, zero stdout/notify
			const printNotices: Array<{ text: string; level?: string }> = [];
			const printHarness = await fixture.start(configFor("goal"), {
				allowedToolNames: ["read"],
				kit: { clock: new FakeClock() },
				ui: { notify: (text, level) => printNotices.push({ text, level }) },
			});
			await printHarness.session.prompt("/goal ship it --turns 2");
			await printHarness.session.prompt("/goal pause");
			printNotices.length = 0;
			stderrSpy.mockClear();
			await printHarness.session.prompt("/goal resume");
			expect(stderrSpy).toHaveBeenCalledWith(
				"goal_update is excluded by the session tool allowlist; the model cannot call it to mark this goal complete or blocked\n",
			);
			expect(stdoutSpy).not.toHaveBeenCalled();
			expect(printNotices).toEqual([]);
		} finally {
			stdoutSpy.mockRestore();
			stderrSpy.mockRestore();
		}
	});

	it("routes the allowlist warning through reportDiagnostic with stderr fallback when notify throws", async () => {
		fixture = new ScenarioFixture();
		const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			const harness = await fixture.start(configFor("goal"), {
				allowedToolNames: ["read"],
				kit: { clock: new FakeClock() },
			});
			await harness.session.bindExtensions({
				mode: "tui",
				uiContext: createTestUiContext({
					notify: () => {
						throw new Error("stale ui");
					},
				}),
			});
			await harness.session.prompt("/goal ship it --turns 2");
			expect(stderrSpy).toHaveBeenCalledWith(
				"goal_update is excluded by the session tool allowlist; the model cannot call it to mark this goal complete or blocked\n",
			);
		} finally {
			stderrSpy.mockRestore();
		}
	});
});
