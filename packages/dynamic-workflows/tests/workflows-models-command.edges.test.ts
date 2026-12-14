/** Coverage for the models command: cancelled tier edits, a redundant scope switch and the picker's theme callbacks. */

import assert from "node:assert/strict";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, it, onTestFinished, vi } from "vitest";
import { editSingleTier, registerWorkflowModelsCommand } from "../src/workflows-models-command.js";
import { withFakeHomeAsync } from "./fixtures/fake-home.js";

const captured = vi.hoisted(() => ({ themes: [] as Record<string, (text: string) => string>[] }));

vi.mock("@earendil-works/pi-tui", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-tui")>();
	class CapturingSelectList extends actual.SelectList {
		constructor(...args: ConstructorParameters<typeof actual.SelectList>) {
			super(...args);
			captured.themes.push(args[2] as unknown as Record<string, (text: string) => string>);
		}
	}
	return { ...actual, SelectList: CapturingSelectList };
});

afterEach(() => {
	captured.themes.length = 0;
});

const MODELS = [
	{ provider: "p", id: "mini-model", cost: { output: 1 }, contextWindow: 1000 },
	{ provider: "p", id: "mid-model", cost: { output: 5 }, contextWindow: 2000 },
];

const theme = {
	fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
	bg: (color: string, text: string) => `[${color}]${text}[/${color}]`,
	bold: (text: string) => `*${text}*`,
};

describe("editSingleTier picker", () => {
	it("styles the list through the host theme and invalidates with its container", async () => {
		let rendered: string[] = [];
		let invalidated = false;
		const ctx = {
			modelRegistry: { getAvailable: () => MODELS },
			ui: {
				custom: async (
					factory: (...args: unknown[]) => {
						render: (width: number) => string[];
						invalidate: () => void;
						handleInput: (data: string) => void;
					},
				) => {
					let result: unknown;
					const component = factory({ requestRender: () => {} }, theme, {}, (value: unknown) => {
						result = value;
					});
					rendered = component.render(80);
					component.invalidate();
					invalidated = true;
					component.handleInput("\x1b");
					return result;
				},
			},
		};
		const updated = await editSingleTier(ctx as never, { small: "p/mini-model" }, "small");
		assert.equal(updated, null);
		assert.ok(invalidated);
		assert.ok(rendered.length > 0);
		const [styles] = captured.themes;
		assert.equal(styles.selectedPrefix("> "), "[selectedBg]<accent>> </accent>[/selectedBg]");
		assert.equal(styles.selectedText("x"), "[selectedBg]*x*[/selectedBg]");
		assert.equal(styles.description("d"), "<muted>d</muted>");
		assert.equal(styles.scrollInfo("1/2"), "<dim>1/2</dim>");
		assert.equal(styles.noMatch("none"), "<warning>none</warning>");
		// A stored tier that is not in the registry preselects nothing.
		assert.equal(await editSingleTier(ctx as never, { small: "gone/model" }, "small"), null);
	});
});

describe("/workflows-models menu", () => {
	it("keeps the scope when a tier edit is cancelled or the current scope is chosen again", async () => {
		const home = makeTestTempDir("dw-models-cov-home-", onTestFinished);
		const cwd = makeTestTempDir("dw-models-cov-cwd-", onTestFinished);
		let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
		registerWorkflowModelsCommand({
			registerCommand: (_name: string, options: { handler: typeof handler }) => {
				handler = options.handler;
			},
		} as never);
		assert.ok(handler);
		const answers: Array<(options: string[]) => string | undefined> = [
			(options) => options.find((option) => option.startsWith("small tier")),
			() => "Switch to global",
			() => "Exit",
		];
		const notices: string[] = [];
		const ctx = {
			cwd,
			model: { provider: "p", id: "mid-model" },
			modelRegistry: { getAvailable: () => MODELS },
			waitForIdle: async () => {},
			ui: {
				notify: (message: string) => notices.push(message),
				confirm: async () => true,
				select: async (_title: string, options: string[]) => answers.shift()?.(options),
				custom: async () => null,
			},
		};
		await withFakeHomeAsync(home, () => handler?.("", ctx) as Promise<void>);
		assert.equal(answers.length, 0);
		assert.deepEqual(notices, []);
	});
});
