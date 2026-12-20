/** The Fleet Deck's `pi-harness:ui:v1:open` receiver on the stock interactive host. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { afterEach, expect, it } from "vitest";
import { GoalStack } from "../../../session-kit/tests/host/goal-support.ts";
import { UI_OPEN_EVENT, type UiOpenPayload } from "../../src/events.ts";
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
