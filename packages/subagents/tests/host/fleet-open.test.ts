/** The Fleet Deck's `pi-harness:ui:v1:open` receiver on the stock interactive host. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { afterEach, expect, it } from "vitest";
import { GoalStack } from "../../../session-kit/tests/host/goal-support.ts";
import { STEPS_CHANGED_EVENT, UI_OPEN_EVENT, type UiOpenPayload } from "../../src/events.ts";
import { loadExtension } from "./support.ts";

let stack: GoalStack;
let host: InteractiveHarness;
afterEach(async () => {
	try {
		await host?.dispose();
	} finally {
		await stack?.cleanup();
	}
});

it.each(["fullscreen", "regular"] as const)(
	"routes checklist keys and fleet hints in the %s stock host",
	async (tuiMode) => {
		stack = await GoalStack.create();
		const cwd = join(stack.home.root, "repo");
		mkdirSync(cwd, { recursive: true });
		let events: ExtensionAPI["events"] | undefined;
		host = await createInteractiveHarness({
			cwd,
			columns: 120,
			rows: 30,
			...stack.prepareModels(),
			settings: { tuiMode },
			extensionFactories: [
				await stack.subagents(),
				(pi) => {
					events = pi.events;
				},
			],
		});
		const screen = () => host.viewport().join("\n");
		const press = async (key: string) => {
			host.input(key);
			await host.settle();
		};
		const setSteps = async (count: number) => {
			events!.emit(STEPS_CHANGED_EVENT, {
				version: 1,
				sessionId: host.harness.session.sessionId,
				updatedAt: Date.now(),
				steps: Array.from({ length: count }, (_, index) => ({ title: `Step ${index + 1}`, status: "pending" })),
			});
			await host.settle();
		};
		await setSteps(3);
		await press("\x1b[B");
		expect(screen()).toContain("↑↓ select");
		await press("\x1b[B");
		await press("\r");
		expect(screen()).toContain("Steps checklist");
		expect(screen()).not.toContain("↑↓ scroll");
		expect(screen()).not.toContain("↑↓ select");
		await press("\x1b[B");
		expect(screen()).toContain("Step 1");
		await press("\x1b");
		expect(screen()).not.toContain("Steps checklist");
		expect(screen()).toContain("↑↓ select");
		await setSteps(50);
		await press("\r");
		expect(screen()).toContain("↑↓ scroll");
		expect(screen()).toContain("Step 1");
		await press("\x1b[B");
		expect(screen()).toContain("(2-");
		await press("\x1b[A");
		expect(screen()).toContain("(1-");
		await press("\x1b");
		expect(screen()).toContain("↑↓ select");
		await press("\x1b[A");
		await press("\x1b[B");
		await press("\r");
		expect(screen()).toContain("Steps checklist");
	},
);

it.each(["fullscreen", "regular"] as const)(
	"an open request with nothing to show leaves the %s prompt editor typing",
	async (tuiMode) => {
		stack = await GoalStack.create();
		const cwd = join(stack.home.root, "repo");
		mkdirSync(cwd, { recursive: true });
		let events: ExtensionAPI["events"] | undefined;
		host = await createInteractiveHarness({
			cwd,
			...stack.prepareModels(),
			settings: { tuiMode },
			extensionFactories: [
				await stack.subagents(),
				await loadExtension("todo"),
				(pi) => {
					events = pi.events;
				},
			],
		});
		const ui = host.harness.session.extensionRunner.getUIContext();
		const type = async (text: string) => {
			host.input(text);
			await host.settle();
			return ui.getEditorText();
		};

		await host.submit("/steps");
		expect(await type("a")).toBe("a");
		const screen = host.viewport().join("\n");
		expect(screen).toContain("No active steps.");
		expect(screen).not.toContain("Steps checklist");

		const targets: Pick<UiOpenPayload, "target" | "taskId">[] = [
			{ target: "steps" },
			{ target: "tasks" },
			{ target: "task" },
			{ target: "task", taskId: "missing" },
		];
		let typed = "a";
		for (const request of targets) {
			let claimed = false;
			events?.emit(UI_OPEN_EVENT, {
				version: 1,
				...request,
				handled: () => {
					claimed = true;
				},
			} satisfies UiOpenPayload);
			expect(claimed, JSON.stringify(request)).toBe(false);
			typed += "b";
			expect(await type("b"), JSON.stringify(request)).toBe(typed);
		}
		expect(host.viewport().join("\n")).not.toContain("esc/q close");
	},
);
