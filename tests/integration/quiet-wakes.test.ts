/** Wakes in the real window: the model reads them, the transcript stays empty and the bar shows what runs. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { nextEvent, text } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { expect, test } from "vitest";
import compactTools from "../../packages/compact-tools/src/index.ts";
import { createSessionKit } from "../../packages/session-kit/src/index.ts";
import { ControlledProcesses, configFor } from "../../packages/session-kit/tests/fixtures/session.ts";
import { deferred, IntegrationStack, tool } from "./support.ts";

test("monitor and command wakes reach the model unpainted, and keep the run of tool calls whole", async () => {
	const stack = await IntegrationStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	const release = deferred<void>();
	const childDone = deferred<void>();
	child?.setResponses([
		async () => {
			await release.promise;
			return fauxAssistantMessage("CHILD-RESULT");
		},
	]);
	const cwd = join(stack.home.root, "repo");
	mkdirSync(cwd, { recursive: true });
	for (const name of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(cwd, name), "alpha\n");
	const processes = new ControlledProcesses(stack.clock);
	const tools = ["Agent", "monitor_start", "bash", "read"];
	const host = await createInteractiveHarness({
		cwd,
		columns: 140,
		rows: 60,
		sessionManager: SessionManager.create(cwd, join(stack.home.root, "sessions")),
		...stack.prepareModels(),
		useModelRuntimeStream: true,
		initialActiveToolNames: tools,
		allowedToolNames: tools,
		extensionFactories: [
			compactTools,
			await stack.subagents(),
			stack.router([{ provider: "kid", id: "child" }]),
			createSessionKit({
				config: configFor("monitor", "tasks"),
				agentDir: join(stack.home.root, "agent"),
				monitorRoot: join(stack.home.root, "monitors"),
				clock: stack.clock,
				spawnMonitor: processes.spawn,
			}),
			(pi) => {
				pi.events.on("subagents:completed", () => childDone.resolve());
			},
		],
	});
	const screen = () => host.viewport().join("\n");
	/** Cause a wake whose turn reads `path` and says nothing. Returns the message the model was woken with. */
	const wokenBy = async (cause: () => void | Promise<void>, path: string): Promise<string> => {
		let wake = "";
		host.harness.setResponses([
			(context) => {
				wake = text(context.messages.at(-1));
				return tool("read", { path });
			},
			fauxAssistantMessage([]),
		]);
		const settled = nextEvent(host.harness, "agent_settled");
		await cause();
		await settled;
		await host.harness.session.waitForIdle();
		await host.settle();
		return wake;
	};
	try {
		host.harness.setResponses([
			tool("Agent", {
				subagent_type: "general-purpose",
				description: "slow-child",
				prompt: "p",
				model: "kid/child",
				run_in_background: true,
			}),
			tool("monitor_start", { name: "gates", argv: ["watch"], match: "GATE" }),
			() => {
				// Runs once the command below has started and waits to be sent to the background.
				setImmediate(function promote() {
					if (processes.children.length < 2) setImmediate(promote);
					else stack.clock.advance(500);
				});
				return tool("bash", { command: "build", waitMsBeforeAsync: 500 });
			},
			fauxAssistantMessage("ALL-STARTED"),
		]);
		await host.submit("go");
		expect(screen()).toContain("ALL-STARTED");
		expect(screen()).not.toContain("Run ended with");
		expect(screen()).toMatch(/1 agent · 1 cmd · 1 monitor/);

		const [monitor, command] = processes.children;
		if (!monitor || !command) throw new Error("Expected a monitor and a command");
		const matched = await wokenBy(async () => {
			await monitor.stdout("GATE check EXIT 0\n");
			stack.clock.advance(2_000);
		}, "a.txt");
		expect(matched).toBe('[monitor m1 "gates"]\nmatched line 1: GATE check EXIT 0\nmonitor_read {"id":"m1","since":0}');
		expect(screen()).toContain("Read a.txt");

		const exited = await wokenBy(async () => {
			await command.stdout("BUILD-OUTPUT\n");
			const queued = stack.clock.pending;
			command.exit(0);
			while (stack.clock.pending === queued) await new Promise<void>((resolve) => setImmediate(resolve));
			stack.clock.advance(100);
		}, "b.txt");
		expect(exited).toMatch(/^\[Message\] sender=cmd-1 kind=command .*\n.*exited with code 0\.\nBUILD-OUTPUT$/);

		const expectQuiet = (shown: string) => {
			// Neither wake split the run of reads.
			expect(shown).toContain("Read 2 files (a.txt, +1)");
			for (const hidden of ["Run ended with", "session-kit:", "matched line", "GATE check", "Wakeup", "BUILD-OUTPUT"])
				expect(shown).not.toContain(hidden);
		};
		expectQuiet(screen());
		// A finished command stays in the bar for a moment.
		expect(screen()).toMatch(/1 agent · (1 cmd · )?1 monitor/);
		host.input("/reload");
		host.input("\r");
		await host.settle();
		expect(screen()).toContain("Reloaded");
		expectQuiet(screen());
	} finally {
		release.resolve();
		await childDone.promise;
		await host.dispose();
		await stack.cleanup();
	}
});
