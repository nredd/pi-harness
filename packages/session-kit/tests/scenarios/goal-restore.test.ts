import { readFileSync, writeFileSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, type Harness } from "@nredd/pi-test-lib/harness";
import { afterEach, expect, it } from "vitest";
import { loadExtension } from "../../../subagents/tests/host/support.ts";
import { complete, configFor, goalStates, nudges, ScenarioFixture, sessionFile, spoken } from "../fixtures/session.ts";

let fixture: ScenarioFixture | undefined;
afterEach(() => fixture?.cleanup());

it("active disk snapshot restores paused", async () => {
	fixture = new ScenarioFixture();
	const config = configFor("goal");
	const original = await fixture.start(config);
	original.setResponses([fauxAssistantMessage("a")]);
	await original.session.prompt("/goal ship it");
	await original.session.prompt("/goal pause");
	await original.session.prompt("go");
	const file = sessionFile(original);
	original.cleanup();
	const entries = readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	const lastGoal = entries.reverse().find((entry) => entry.customType === "session-kit:goal");
	entries.reverse();
	expect(lastGoal.data.goal.status).toBe("paused");
	lastGoal.data.goal.status = "active";
	writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

	const restored = await fixture.start(config, { sessionManager: SessionManager.open(file) });
	restored.setResponses([fauxAssistantMessage("after restore"), fauxAssistantMessage("SHOULD NOT NUDGE")]);
	await restored.session.prompt("again");
	expect(spoken(restored)).toEqual(["after restore"]);
	expect(restored.getPendingResponseCount()).toBe(1);
	expect(nudges(restored)).toEqual([]);
	expect(restored.session.getActiveToolNames()).toContain("goal_update");
	restored.cleanup();

	const resumed = await fixture.start(config, { sessionManager: SessionManager.open(file) });
	resumed.setResponses([fauxAssistantMessage("resumed work"), complete(), fauxAssistantMessage("finished")]);
	await resumed.session.prompt("/goal resume");
	await resumed.session.prompt("go on");
	expect(spoken(resumed)).toEqual(["resumed work", "finished"]);
	expect(nudges(resumed)).toHaveLength(1);
	expect(goalStates(resumed).at(-1)?.status).toBe("complete");
});

/**
 * A session with a paused goal whose transcript lists `goal_update` as removed, as one that ran a goal did when the
 * tool only came with it. Pi keeps such a tool inactive wherever it restores the loadout from the transcript.
 */
async function removedBefore(harness: Harness): Promise<string> {
	harness.setResponses(["a", "b", "c"].map((text) => fauxAssistantMessage(text)));
	await harness.session.prompt("/goal ship it");
	await harness.session.prompt("/goal pause");
	await harness.session.prompt("go");
	harness.session.setActiveToolsByName(harness.session.getActiveToolNames().filter((name) => name !== "goal_update"));
	await harness.session.prompt("on");
	const removed = harness.sessionManager.getBranch().some((entry) => {
		if (entry.type !== "message" || entry.message.role !== "system") return false;
		return entry.message.toolsRemoved?.some((tool) => tool.name === "goal_update") === true;
	});
	expect(removed).toBe(true);
	return harness.sessionManager.getLeafId() as string;
}

async function finishesTheGoal(harness: Harness): Promise<void> {
	harness.setResponses([complete(), fauxAssistantMessage("finished")]);
	await harness.session.prompt("/goal resume");
	await harness.session.prompt("go on");
	expect(goalStates(harness).at(-1)?.status).toBe("complete");
}

it("offers the goal tool again when a session that had removed it is reopened", async () => {
	fixture = new ScenarioFixture();
	const config = configFor("goal");
	const original = await fixture.start(config);
	await removedBefore(original);
	const file = sessionFile(original);
	original.cleanup();

	const resumed = await fixture.start(config, { sessionManager: SessionManager.open(file) });
	expect(resumed.session.getActiveToolNames()).toContain("goal_update");
	await finishesTheGoal(resumed);
});

it("offers the goal tool again when `/tree` goes to where it was removed", async () => {
	fixture = new ScenarioFixture();
	const harness = await fixture.start(configFor("goal"));
	const removed = await removedBefore(harness);
	harness.session.setActiveToolsByName([...harness.session.getActiveToolNames(), "goal_update"]);
	harness.setResponses([fauxAssistantMessage("d")]);
	await harness.session.prompt("later");

	await harness.session.navigateTree(removed);
	expect(harness.session.getActiveToolNames()).toContain("goal_update");
	await finishesTheGoal(harness);
});

it("has the goal tool after a session reopened in Plan mode leaves it", async () => {
	fixture = new ScenarioFixture();
	const config = configFor("goal");
	const planMode = await loadExtension("plan-mode");
	const original = await fixture.start(config, { extra: [planMode] });
	await removedBefore(original);
	await original.session.prompt("/plan start");
	// Plan mode's entry reaches the file with the next message.
	original.setResponses([fauxAssistantMessage("planning")]);
	await original.session.prompt("plan it");
	const file = sessionFile(original);
	original.cleanup();

	const resumed = await fixture.start(config, { extra: [planMode], sessionManager: SessionManager.open(file) });
	expect(resumed.session.getActiveToolNames()).not.toContain("goal_update");
	await resumed.session.prompt("/plan exit");
	resumed.setResponses([fauxAssistantMessage("out")]);
	await resumed.session.prompt("go");
	expect(resumed.session.getActiveToolNames()).toContain("goal_update");
});
