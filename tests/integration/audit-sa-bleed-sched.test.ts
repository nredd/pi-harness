/**
 * #1933 slice SA evidence conversion: S19 real PTY console.warn bleed
 * and S24 scheduler end-to-end fire.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { expect, test } from "vitest";
import { deferred, IntegrationStack as GoalStack, tool } from "./support.ts";

test("subagents S24: scheduled Agent fires on clock advance, persists S7 record and delivers S2 notice to next request", async () => {
	const stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	const completed = deferred<void>();
	child?.setResponses([fauxAssistantMessage("SCHEDULED_CHILD_RESULT_S24")]);
	const cwd = join(stack.home.root, "repo");
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: true }));
	const manager = SessionManager.create(cwd, join(stack.home.root, "sessions"));
	const host = await createInteractiveHarness({
		cwd,
		columns: 140,
		rows: 60,
		sessionManager: manager,
		...stack.prepareModels(),
		useModelRuntimeStream: true,
		initialActiveToolNames: ["Agent"],
		allowedToolNames: ["Agent"],
		extensionFactories: [
			await stack.subagents(),
			stack.router([{ provider: "kid", id: "child" }]),
			(pi) => {
				pi.events.on("subagents:completed", () => completed.resolve());
			},
		],
	});
	const requests: string[] = [];
	try {
		host.harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return tool("Agent", {
					subagent_type: "general-purpose",
					description: "sched-probe",
					prompt: "run scheduled probe",
					model: "kid/child",
					schedule: "+5s",
				});
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("SCHEDULED_REGISTERED");
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("SCHEDULED_NOTICE_RECEIVED");
			},
		]);
		await host.submit("schedule a child");
		expect(host.viewport().join("\n")).toContain("SCHEDULED_REGISTERED");

		// Advance fake clock past 5s so SubagentScheduler fires the job.
		stack.clock.advance(6_000);
		await completed.promise;
		await sleep(40);
		// Advance fake clock so completion outbox delivers S2 notice.
		stack.clock.advance(5_000);
		await sleep(150);
		await host.settle();

		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).toContain('"customType":"subagents:record"');
		expect(persisted).toContain("SCHEDULED_CHILD_RESULT_S24");
		expect(persisted).toContain('"customType":"subagent-notification"');
		expect(requests.at(-1) ?? "").toContain("SCHEDULED_CHILD_RESULT_S24");
	} finally {
		await host.dispose();
		await stack.cleanup();
	}
}, 20_000);
