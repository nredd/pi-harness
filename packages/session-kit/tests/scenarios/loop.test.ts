import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { nextEvent } from "@nredd/pi-test-lib/faux";
import { createTestUiContext, fauxAssistantMessage, type Harness } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionKit } from "../../src/index.ts";
import { INSPECTOR_OPEN_EVENT, type InspectorOpenPayload } from "../../src/inspector-client.ts";
import { configFor, heldResponse, ScenarioFixture, spoken, tick } from "../fixtures/session.ts";

describe("loops through a real session", () => {
	let fixture: ScenarioFixture;
	let clock: FakeClock;
	let harness: Harness;
	let notices: string[];

	/** Capture only the UI boundary; scheduling and prompt dispatch belong to the real kit and host. */
	async function start() {
		fixture = new ScenarioFixture();
		clock = new FakeClock();
		notices = [];
		harness = await fixture.start(configFor("loop"), { kit: { clock }, ui: { notify: (text) => notices.push(text) } });
		harness.setResponses(Array.from({ length: 30 }, (_, i) => fauxAssistantMessage(`tick ${i + 1}`)));
	}

	afterEach(async () => {
		await fixture?.shutdown();
		expect(clock.pending).toBe(0);
		fixture?.cleanup();
	});

	it("loop stops at its run cap", async () => {
		await start();
		await harness.session.prompt("/loop 30s ping --max 2");
		await tick(harness, clock);
		await tick(harness, clock);
		expect(spoken(harness)).toEqual(["tick 1", "tick 2"]);
		expect(notices).toContain("loop 1 finished: 2 runs");
		clock.advance(300_000);
		await harness.session.prompt("/loop list");
		expect(notices.at(-1)).toBe("no loops");
		expect(clock.pending).toBe(0);
		expect(harness.getPendingResponseCount()).toBe(28);
		expect(harness.session.getFollowUpMessages()).toEqual([]);
	});

	it("stop cancels future loop prompts", async () => {
		await start();
		await harness.session.prompt("/loop 30s ping");
		await tick(harness, clock);
		await harness.session.prompt("/loop stop 1");
		expect(notices.at(-1)).toBe("stopped 1");
		const seen = spoken(harness);
		clock.advance(300_000);
		await harness.session.prompt("/loop list");
		expect(spoken(harness)).toEqual(seen);
		expect(seen).toEqual(["tick 1"]);
		expect(notices.at(-1)).toBe("no loops");
		expect(clock.pending).toBe(0);
		expect(harness.getPendingResponseCount()).toBe(29);
	});

	it("busy loop ticks skip rather than queue", async () => {
		await start();
		const held = heldResponse("tick 1");
		harness.setResponses([held.response, fauxAssistantMessage("SHOULD NOT RUN")]);
		await harness.session.prompt("/loop 30s slow");
		expect(notices.at(-1)).toContain("loop 1: every 30s");
		const settled = nextEvent(harness, "agent_settled");
		clock.advance(30_000);
		await held.entered;
		expect(harness.session.isIdle).toBe(false);
		clock.advance(120_000);
		await harness.session.prompt("/loop list");
		expect(notices.at(-1)).toBe("1: every 30s, 1/50 runs, 4 skipped: slow");
		expect(harness.session.getFollowUpMessages()).toEqual([]);
		expect(harness.session.getSteeringMessages()).toEqual([]);
		await harness.session.prompt("/loop stop all");
		expect(notices.at(-1)).toBe("stopped 1");
		held.release();
		await settled;
		await harness.session.waitForIdle();
		clock.advance(300_000);
		expect(spoken(harness)).toEqual(["tick 1"]);
		expect(harness.getPendingResponseCount()).toBe(1);
		await harness.session.prompt("/loop list");
		expect(notices.at(-1)).toBe("no loops");
	});

	it("reports a visible diagnostic and stops all loops when tick throws in TUI, RPC and print modes", async () => {
		fixture = new ScenarioFixture();
		clock = new FakeClock();
		const secretPrompt = "secret-loop-prompt-body";

		const failOnTick = (tickClock: FakeClock): ExtensionFactory => {
			return (pi) => {
				const orig = pi.sendUserMessage.bind(pi);
				let armed = false;
				pi.on("before_agent_start", () => {
					armed = true;
				});
				pi.sendUserMessage = (...args) => {
					if (armed) throw new Error("session transport closed");
					return orig(...args);
				};
				createSessionKit({
					config: configFor("loop"),
					agentDir: fixture.agentDir,
					clock: tickClock,
				})(pi);
			};
		};

		const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			// 1. Real interactive TUI (notify fallback when inspector is not enabled)
			const tuiClock = new FakeClock();
			const tui = await createInteractiveHarness({
				cwd: fixture.root,
				extensionFactories: [failOnTick(tuiClock)],
			});
			try {
				await tui.submit(`/loop 30s ${secretPrompt} --max 2`);
				tui.harness.setResponses([() => fauxAssistantMessage("armed")]);
				await tui.submit("arm");
				tuiClock.advance(30_000);
				await tui.settle();
				const view = tui.viewport().join("\n");
				expect(view).toContain("loops stopped: session transport closed");
				expect(view).not.toContain(secretPrompt);
				expect(stderrSpy).not.toHaveBeenCalled();
				expect(tuiClock.pending).toBe(0);
				await tui.submit("/loop list");
				expect(tui.viewport().join("\n")).toContain("no loops");
			} finally {
				await tui.dispose();
			}

			// 2. Real stock host bound in TUI mode with inspector claiming the diagnostic
			const inspectorClock = new FakeClock();
			const opened: Array<{ title: string; body: string }> = [];
			const claimInspector: ExtensionFactory = (pi) => {
				pi.events.on(INSPECTOR_OPEN_EVENT, (raw) => {
					const payload = raw as InspectorOpenPayload;
					opened.push({ title: payload.title, body: payload.body });
					payload.claim({ update() {}, close() {}, closed: Promise.resolve() });
				});
			};
			const tuiInspectorHarness = await fixture.start(configFor(), {
				extra: [claimInspector, failOnTick(inspectorClock)],
			});
			await tuiInspectorHarness.session.bindExtensions({ mode: "tui", uiContext: createTestUiContext() });
			await tuiInspectorHarness.session.prompt(`/loop 30s ${secretPrompt} --max 2`);
			tuiInspectorHarness.setResponses([() => fauxAssistantMessage("armed")]);
			await tuiInspectorHarness.session.prompt("arm");
			inspectorClock.advance(30_000);
			expect(opened).toEqual([{ title: "Loops", body: "loops stopped: session transport closed" }]);
			expect(inspectorClock.pending).toBe(0);
			expect(stderrSpy).not.toHaveBeenCalled();

			// 3. Real stock host bound in RPC mode -> ui.notify receives error diagnostic, zero stderr
			const rpcClock = new FakeClock();
			const rpcNotices: Array<{ text: string; level?: string }> = [];
			const rpcHarness = await fixture.start(configFor(), {
				extra: [failOnTick(rpcClock)],
			});
			await rpcHarness.session.bindExtensions({
				mode: "rpc",
				uiContext: createTestUiContext({ notify: (text, level) => rpcNotices.push({ text, level }) }),
			});
			await rpcHarness.session.prompt(`/loop 30s ${secretPrompt} --max 2`);
			rpcHarness.setResponses([() => fauxAssistantMessage("armed")]);
			await rpcHarness.session.prompt("arm");
			rpcClock.advance(30_000);
			expect(rpcNotices.at(-1)).toEqual({ text: "loops stopped: session transport closed", level: "error" });
			expect(rpcNotices.at(-1)?.text).not.toContain(secretPrompt);
			expect(rpcClock.pending).toBe(0);
			expect(stderrSpy).not.toHaveBeenCalled();

			// 4. Real stock host bound in print mode -> diagnostic written to stderr, not stdout or notify
			const printClock = new FakeClock();
			const printNotices: Array<{ text: string; level?: string }> = [];
			const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
			try {
				const printHarness = await fixture.start(configFor(), {
					extra: [failOnTick(printClock)],
					ui: { notify: (text, level) => printNotices.push({ text, level }) },
				});
				await printHarness.session.prompt(`/loop 30s ${secretPrompt} --max 2`);
				printHarness.setResponses([() => fauxAssistantMessage("armed")]);
				await printHarness.session.prompt("arm");
				printNotices.length = 0;
				printClock.advance(30_000);
				expect(stderrSpy).toHaveBeenCalledWith("loops stopped: session transport closed\n");
				expect(stdoutSpy).not.toHaveBeenCalled();
				expect(printNotices).toEqual([]);
				expect(printClock.pending).toBe(0);
			} finally {
				stdoutSpy.mockRestore();
			}
		} finally {
			stderrSpy.mockRestore();
		}
	});
});
