/** A deferred-tools pin on `goal_update` leaves the goal extension as the tool's one owner. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import {
	createHarness,
	createTestUiContext,
	type FauxResponseFactory,
	fauxAssistantMessage,
	type Harness,
} from "@nredd/pi-test-lib/harness";
import { afterEach, expect, it, vi } from "vitest";
import { isolateStackHome, loadExtension } from "../../../subagents/tests/host/support.ts";
import { createSessionKit } from "../../src/index.ts";
import { complete, configFor } from "../fixtures/session.ts";

let home: ReturnType<typeof isolateStackHome> | undefined;
let h: Harness | undefined;

afterEach(async () => {
	await h?.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	h?.cleanup();
	h = undefined;
	home?.cleanup();
	home = undefined;
});

/** A real session with the goal extension and the deferred-context engine under `policy`. */
async function start(policy: Record<string, unknown>) {
	home = isolateStackHome();
	const agentDir = join(home.root, "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "deferred-tools.json"),
		JSON.stringify({ deferByDefault: true, promotionLifetime: "session", ...policy }),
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
			createSessionKit({ config: configFor("goal"), agentDir, clock: new FakeClock() }),
			await loadExtension("deferred-context-engine"),
		],
	});
	await loader.reload();
	h = await createHarness({ cwd: home.root, resourceLoader: loader });
	await h.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext() });
	return h;
}

/** The tool list of each provider request across two idle turns, a goal and two more idle turns. */
async function goalLifetime(policy: Record<string, unknown>): Promise<string[][]> {
	const harness = await start(policy);
	const offered: string[][] = [];
	const listTools: FauxResponseFactory = (context) => {
		offered.push(getCurrentTools(context.messages).map((tool) => tool.name));
		return fauxAssistantMessage("TOOLS");
	};
	harness.setResponses([listTools, listTools, listTools, complete(), listTools, listTools, listTools]);
	const idleTurn = async (prompt: string) => {
		await harness.session.prompt(prompt);
		await harness.session.waitForIdle();
	};
	await idleTurn("one");
	await idleTurn("two");
	// The command starts the goal run itself: one request, the completing call, one more request.
	await harness.session.prompt("/goal ship it");
	await vi.waitFor(() => expect(offered).toHaveLength(4));
	await harness.session.waitForIdle();
	await idleTurn("three");
	await idleTurn("four");
	return offered;
}

it("offers a pinned goal tool only while a goal runs, with the same list on idle turns", async () => {
	const offered = await goalLifetime({ alwaysActive: ["goal_update"], neverDefer: ["goal_update"] });
	expect(offered).toHaveLength(6);
	const [one, two, during, afterComplete, three, four] = offered;
	expect(one).toContain("search_tools");
	expect(one).not.toContain("goal_update");
	expect(two).toEqual(one);
	expect(during).toContain("goal_update");
	expect(during?.filter((name) => name !== "goal_update")).toEqual(one);
	expect(afterComplete).toEqual(one);
	expect(three).toEqual(one);
	expect(four).toEqual(one);
});

it("offers the same lists without the pin", async () => {
	const pinned = await goalLifetime({ alwaysActive: ["goal_update"], neverDefer: ["goal_update"] });
	await h?.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	h?.cleanup();
	home?.cleanup();
	expect(await goalLifetime({ neverDefer: ["goal_update"] })).toEqual(pinned);
});
