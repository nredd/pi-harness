/** Plan/goal command and execution policy through both real factories. */
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { afterEach, describe, expect, it } from "vitest";
import { loadExtension } from "../../../subagents/tests/host/support.ts";
import { complete, GoalStack, goalStates, nudges, spoken } from "./goal-support.ts";

describe("goals and Plan mode", () => {
	let stack: GoalStack;
	afterEach(async () => {
		await stack?.cleanup();
	});
	async function start() {
		stack = await GoalStack.create();
		return stack.start([await loadExtension("plan-mode"), stack.kit()]);
	}

	it("idle Plan excursion pauses goal", async () => {
		const h = await start();
		h.setResponses([
			fauxAssistantMessage("after plan"),
			fauxAssistantMessage("resumed"),
			complete(),
			fauxAssistantMessage("end"),
		]);
		await h.session.prompt("/goal ship it");
		await h.session.prompt("/plan start");
		await h.session.prompt("/plan exit");
		await h.session.prompt("next");
		stack.clock.advance(120_000);
		await h.session.waitForIdle();
		expect(spoken(h)).toEqual(["after plan"]);
		expect(nudges(h)).toEqual([]);
		expect(goalStates(h).map((s) => [s?.status, s?.reason])).toEqual([
			["active", undefined],
			["paused", "plan mode"],
		]);
		await h.session.prompt("/goal resume");
		await h.session.prompt("go");
		expect(nudges(h)).toHaveLength(1);
		expect(goalStates(h).at(-1)?.status).toBe("complete");
		expect(spoken(h)).toEqual(["after plan", "resumed", "end"]);
		expect(h.getPendingResponseCount()).toBe(0);
	});
});
