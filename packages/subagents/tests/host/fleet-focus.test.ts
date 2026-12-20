/** The Fleet Deck's keys and the foreground `ctrl+b` handoff, against the focus the stock host reports. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { afterEach, expect, it } from "vitest";
import { deferred, GoalStack, outcomes } from "../../../session-kit/tests/host/goal-support.ts";

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const CTRL_B = "\x02";
/** The deck's header while it is navigating. */
const NAVIGATING = "↑↓ select";

let stack: GoalStack;
let host: InteractiveHarness;
const releases: (() => void)[] = [];
afterEach(async () => {
	for (const release of releases.splice(0)) release();
	try {
		await host?.dispose();
	} finally {
		await stack?.cleanup();
	}
});

it.each(["regular", "fullscreen"] as const)(
	"gives the deck keys and ctrl+b to the %s prompt editor and never takes them from a dialog",
	async (tuiMode) => {
		stack = await GoalStack.create();
		const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
		if (!child) throw new Error("Missing child provider");
		const started = deferred<void>();
		const held = deferred<void>();
		releases.push(() => held.resolve());
		const cwd = join(stack.home.root, "repo");
		mkdirSync(cwd, { recursive: true });
		host = await createInteractiveHarness({
			cwd,
			columns: 120,
			rows: 40,
			...stack.prepareModels(),
			settings: { tuiMode },
			useModelRuntimeStream: true,
			initialActiveToolNames: ["read"],
			allowedToolNames: ["read", "Agent", "get_subagent_result"],
			extensionFactories: [await stack.subagents(), stack.router([{ provider: "kid", id: "child" }])],
		});
		const h = host.harness;
		const ui = h.session.extensionRunner.getUIContext();
		const screen = () => host.viewport().join("\n");
		const press = async (...keys: string[]) => {
			for (const key of keys) host.input(key);
			await host.settle();
		};

		// One foreground run, held open: the deck has a row and ctrl+b has something to hand off.
		child.setResponses([
			async () => {
				// The child's session exists by its first model call, so its deck row can be opened.
				started.resolve();
				await held.promise;
				return fauxAssistantMessage("CHILD DONE");
			},
		]);
		h.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("Agent", {
						subagent_type: "general-purpose",
						description: "held child",
						prompt: "wait",
						model: "kid/child",
						run_in_background: false,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("PARENT DONE"),
			fauxAssistantMessage("PARENT DONE"),
		]);
		const turn = h.session.prompt("go");
		await started.promise;
		await host.settle();
		expect(screen()).toContain("held child");

		// The prompt editor holds the keyboard: the arrows are the deck's.
		await press(DOWN);
		expect(screen()).toContain(NAVIGATING);
		await press(UP);
		expect(screen()).not.toContain(NAVIGATING);

		// A stock selector holds the keyboard: the arrow moves its cursor, not the deck's.
		const pick = ui.select("Pick one", ["first", "second"]);
		await host.settle();
		expect(screen()).toContain("Pick one");
		await press(DOWN);
		expect(screen()).not.toContain(NAVIGATING);
		await press("\r");
		expect(await pick).toBe("second");

		// A stock text input: ctrl+b is its cursor-left, and the run stays in the foreground.
		const typed = ui.input("Name it");
		await host.settle();
		expect(screen()).toContain("Name it");
		await press("a", "b", CTRL_B, "c", "\r");
		expect(await typed).toBe("acb");
		expect(outcomes(h, "Agent")).toEqual([]);

		// The prompt editor has the keyboard back, and the same keys are the extension's again.
		await press(DOWN);
		expect(screen()).toContain(NAVIGATING);
		await press(UP);
		expect(screen()).not.toContain(NAVIGATING);
		// The child is still held, so only the handoff can end the blocked call and its turn.
		await press(CTRL_B);
		await turn;
		expect(outcomes(h, "Agent").map((result) => result.isError)).toEqual([false]);
		expect(screen()).toContain("1 running");
		expect(ui.getEditorText()).toBe("");
	},
);
