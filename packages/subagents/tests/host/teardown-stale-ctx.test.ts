/** #1899: disposing the host with a background child still running must not throw a stale-ctx error from its completion. */
import { join } from "node:path";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage, type Harness } from "@nredd/pi-test-lib/harness";
import { afterAll, beforeAll, expect, it } from "vitest";
import { agentStack, jsonFile } from "../../../preset/tests/host/agents-support.ts";
import { isolateStackHome } from "./support.ts";

let home: ReturnType<typeof isolateStackHome>;
let h: Harness;
beforeAll(async () => {
	home = isolateStackHome();
	jsonFile(join(home.root, "agent/deferred-tools.json"), { alwaysActive: ["Agent"], neverDefer: ["Agent"] });
	h = await agentStack(home.root);
});
afterAll(() => home.cleanup());

it("quit with a running background child leaves no stale-ctx error behind", async () => {
	const errors: string[] = [];
	const onRejection = (reason: unknown) => errors.push(String((reason as Error)?.stack ?? reason));
	const onException = (error: Error) => errors.push(String(error.stack));
	process.on("unhandledRejection", onRejection);
	process.on("uncaughtException", onException);
	const started = deferred();
	const release = deferred();
	h.setResponses([
		toolCall("Agent", {
			subagent_type: "general-purpose",
			description: "slow child",
			prompt: "work",
			model: `${h.getModel().provider}/${h.getModel().id}`,
			run_in_background: true,
		}),
		async () => {
			started.resolve();
			await release.promise;
			return fauxAssistantMessage("late");
		},
		fauxAssistantMessage("PARENT DONE"),
	]);
	try {
		const prompt = h.session.prompt("go").catch(() => {});
		await started.promise;
		await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		h.session.dispose();
		release.resolve();
		await prompt;
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(errors.filter((line) => line.includes("stale"))).toEqual([]);
	} finally {
		process.off("unhandledRejection", onRejection);
		process.off("uncaughtException", onException);
		h.cleanup();
	}
});
