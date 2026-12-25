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
import { complete, configFor, nativeToolChanges } from "../fixtures/session.ts";

let home: ReturnType<typeof isolateStackHome> | undefined;
let h: Harness | undefined;

afterEach(async () => {
	await h?.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	h?.cleanup();
	h = undefined;
	home?.cleanup();
	home = undefined;
});

/** `preset` is the order the preset's package list loads the two extensions in. */
type Order = "preset" | "kit first";
const ORDERS: Order[] = ["preset", "kit first"];
const PINNED = { alwaysActive: ["goal_update"], neverDefer: ["goal_update"] };

/** Every active-tool list the session held: after each write, starting with the bound session. */
let lists: string[][] = [];

/** A real session with the goal extension and the deferred-context engine under `policy`. */
async function start(policy: Record<string, unknown>, order: Order) {
	home = isolateStackHome();
	const agentDir = join(home.root, "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "deferred-tools.json"),
		JSON.stringify({ deferByDefault: true, promotionLifetime: "session", ...policy }),
	);
	const kit = createSessionKit({ config: configFor("goal"), agentDir, clock: new FakeClock() });
	const engine = await loadExtension("deferred-context-engine");
	const loader = new DefaultResourceLoader({
		cwd: home.root,
		agentDir,
		settingsManager: SettingsManager.inMemory(),
		noExtensions: true,
		noSkills: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: order === "preset" ? [engine, kit] : [kit, engine],
	});
	await loader.reload();
	h = await createHarness({ cwd: home.root, resourceLoader: loader });
	const session = h.session;
	for (const model of h.models) nativeToolChanges(model);
	const write = session.setActiveToolsByName.bind(session);
	lists = [];
	vi.spyOn(session, "setActiveToolsByName").mockImplementation((names) => {
		write(names);
		lists.push(session.getActiveToolNames());
	});
	const notices: string[] = [];
	const uiContext = createTestUiContext();
	uiContext.notify = (message) => void notices.push(message);
	await session.bindExtensions({ mode: "rpc", uiContext });
	lists.push(session.getActiveToolNames());
	return { harness: h, notices };
}

/** The tool list of each provider request across two idle turns, a goal and two more idle turns. */
async function goalLifetime(policy: Record<string, unknown>, order: Order): Promise<string[][]> {
	const { harness } = await start(policy, order);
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

it.each(ORDERS)("offers a pinned goal tool only while a goal runs, idle lists alike (%s)", async (order) => {
	const offered = await goalLifetime(PINNED, order);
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

it.each(ORDERS)("never activates a pinned goal tool from session start on (%s)", async (order) => {
	const { harness, notices } = await start(PINNED, order);
	harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
	for (const prompt of ["one", "two"]) {
		await harness.session.prompt(prompt);
		await harness.session.waitForIdle();
	}
	expect(lists.length).toBeGreaterThan(0);
	expect(lists.filter((list) => list.includes("goal_update"))).toEqual([]);
	expect(notices.filter((notice) => notice.includes("alwaysActive pins withheld"))).toEqual([
		"CAUTION: alwaysActive pins withheld tools=[goal_update] -- each is activated only by its own extension, " +
			"so the pin does nothing while it is withheld. Remove the pin; neverDefer alone keeps a tool from being deferred",
	]);
});

it.each(ORDERS)("offers the same lists without the pin (%s)", async (order) => {
	const pinned = await goalLifetime(PINNED, order);
	await h?.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	h?.cleanup();
	home?.cleanup();
	expect(await goalLifetime({ neverDefer: ["goal_update"] }, order)).toEqual(pinned);
});
