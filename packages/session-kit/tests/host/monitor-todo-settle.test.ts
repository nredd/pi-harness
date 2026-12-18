/** An in-progress step while a real session-kit monitor is running stays quiet, then reminds once the monitor exits. */
import { join } from "node:path";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { nextEvent } from "@nredd/pi-test-lib/faux";
import type { Harness } from "@nredd/pi-test-lib/harness";
import { createTestUiContext, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runTools } from "../../../dev-tools/tests/fixtures/session.ts";
import { isolateStackHome, loadExtension, startStack } from "../../../subagents/tests/host/support.ts";
import { createSessionKit } from "../../src/index.ts";
import { ControlledProcesses, configFor } from "../fixtures/session.ts";

describe("steps settle with a running session-kit monitor", () => {
	let home: ReturnType<typeof isolateStackHome>;
	let h: Harness | undefined;
	let processes: ControlledProcesses;

	beforeEach(async () => {
		home = isolateStackHome();
		const clock = new FakeClock();
		processes = new ControlledProcesses(clock);
		h = await startStack({
			cwd: home.root,
			factories: [
				await loadExtension("todo"),
				createSessionKit({
					config: configFor("monitor"),
					agentDir: join(home.root, "agent"),
					monitorRoot: join(home.root, "monitors"),
					clock,
					spawnMonitor: processes.spawn,
				}),
			],
			mode: "rpc",
			ui: createTestUiContext(),
			settings: { compaction: { enabled: false } },
		});
	});
	afterEach(async () => {
		await h?.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		h?.cleanup();
		home.cleanup();
	});

	const settleReminders = () =>
		h?.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === "pi-steps-settle-reminder") ?? [];

	it("stays quiet while a monitor is running, then reminds once when the monitor exits", async () => {
		if (!h) throw new Error("no harness");
		const [started, watching] = await runTools(h, [
			{ name: "update_steps", args: { steps: [{ title: "CI green", status: "in_progress" }] } },
			{ name: "monitor_start", args: { name: "ci", argv: ["/bin/echo", "run"], match: "PASS|FAIL" } },
		]);
		for (const outcome of [started, watching]) expect(outcome?.isError, outcome?.text).toBe(false);
		expect(settleReminders()).toHaveLength(0);

		// The monitor exits: its wake turn settles with the step still in_progress and no running tasks.
		h.setResponses([fauxAssistantMessage("woke"), fauxAssistantMessage("finished follow-up")]);
		const settled = nextEvent(h, "agent_settled");
		processes.last.exit(0);
		await settled;
		await h.session.waitForIdle();
		expect(settleReminders()).toHaveLength(1);
	});
});
