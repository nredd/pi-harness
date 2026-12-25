/** A deferred-tools pin on `goal_update` leaves the goal extension as the tool's one owner. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { DefaultResourceLoader, type ExtensionFactory, SettingsManager } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { outcomes } from "@nredd/pi-test-lib/faux";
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

/** `preset` is the order the preset's package list loads the two extensions in. */
type Order = "preset" | "kit first";
const ORDERS: Order[] = ["preset", "kit first"];
const PINNED = { alwaysActive: ["goal_update"], neverDefer: ["goal_update"] };

/** Every active-tool list the session held: after each write, starting with the bound session. */
let lists: string[][] = [];

/** A real session with the goal extension and the deferred-context engine under `policy`. */
async function start(policy: Record<string, unknown>, order: Order, extra: ExtensionFactory[] = []) {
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
		// The preset loads `plan-mode` before the engine, which so repairs what Plan mode narrows at a request.
		extensionFactories: [...extra, ...(order === "preset" ? [engine, kit] : [kit, engine])],
	});
	await loader.reload();
	h = await createHarness({ cwd: home.root, resourceLoader: loader });
	const session = h.session;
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

it.each(ORDERS)("keeps one tool list before, during and after a goal (%s)", async (order) => {
	const offered = await goalLifetime(PINNED, order);
	expect(offered).toHaveLength(6);
	expect(offered[0]).toEqual(expect.arrayContaining(["search_tools", "goal_update"]));
	for (const list of offered) expect(list).toEqual(offered[0]);
});

it.each(ORDERS)("activates a pinned goal tool at session start, and warns of nothing (%s)", async (order) => {
	const { harness, notices } = await start(PINNED, order);
	harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
	for (const prompt of ["one", "two"]) {
		await harness.session.prompt(prompt);
		await harness.session.waitForIdle();
	}
	expect(lists.at(-1)).toContain("goal_update");
	expect(notices.filter((notice) => notice.includes("alwaysActive pins withheld"))).toEqual([]);
});

/** Plan mode's own tools, which the preset pins too. */
const PLAN_TOOLS = ["exit_plan_mode", "plan_mode_complete", "plan_mode_question", "request_plan_review"];

it.each(ORDERS)("declares a pinned goal tool in Plan mode too, where Plan mode blocks it (%s)", async (order) => {
	const { harness } = await start(
		{ alwaysActive: ["goal_update", ...PLAN_TOOLS], neverDefer: ["goal_update", ...PLAN_TOOLS] },
		order,
		[await loadExtension("plan-mode")],
	);
	const offered: string[][] = [];
	const then =
		(message: ReturnType<typeof fauxAssistantMessage>): FauxResponseFactory =>
		(context) => {
			offered.push(getCurrentTools(context.messages).map((tool) => tool.name));
			return message;
		};
	const call = () => [then(complete()), then(fauxAssistantMessage("answered"))];
	harness.setResponses([
		then(fauxAssistantMessage("before")),
		...call(),
		...call(),
		// The command starts the goal's run, which is paused so that it ends.
		async (context) => {
			await harness.session.prompt("/goal pause");
			return then(fauxAssistantMessage("paused"))(context, undefined as never, undefined as never, undefined as never);
		},
		...call(),
		then(fauxAssistantMessage("after")),
	]);
	const prompts = ["one", "/plan start", "two", "/plan exit", "three", "/goal ship it", "/plan start", "four"];
	for (const prompt of [...prompts, "/plan exit", "five"]) {
		await harness.session.prompt(prompt);
		await harness.session.waitForIdle();
	}
	expect(offered).toHaveLength(9);
	expect(offered[0]).toContain("goal_update");
	for (const list of offered) expect(list).toEqual(offered[0]);
	const blocked = expect.stringContaining("Plan mode blocks tool 'goal_update'");
	expect(outcomes(harness, "goal_update")).toEqual([
		expect.objectContaining({ isError: true, text: blocked }),
		expect.objectContaining({ isError: true, text: expect.stringContaining("no active goal") }),
		expect.objectContaining({ isError: true, text: blocked }),
	]);
});

it.each(ORDERS)("offers the same lists without the pin (%s)", async (order) => {
	const pinned = await goalLifetime(PINNED, order);
	await h?.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	h?.cleanup();
	home?.cleanup();
	expect(await goalLifetime({ neverDefer: ["goal_update"] }, order)).toEqual(pinned);
});
