import { createTestUiContext } from "@nredd/pi-test-lib/harness";
import { expect, it, vi } from "vitest";
import { commitState, setActiveRenderSession } from "../src/state/store.ts";
import { registerTodoTool } from "../src/todo.ts";
import { TEST_HOME } from "./fixtures/setup.ts";
import { createTodoPi } from "./fixtures/todo-host.ts";

// Exercise the renderer callbacks without loading a Pi runtime or terminal.
vi.mock("@earendil-works/pi-tui", async (importOriginal) => ({
	...(await importOriginal<typeof import("@earendil-works/pi-tui")>()),
	Text: class {
		readonly text: string;
		constructor(text: string) {
			this.text = text;
		}
	},
}));

it.each(["update", "delete"])("refreshes a settled %s row without a snapshot", (action) => {
	const { pi, captured } = createTodoPi();
	registerTodoTool(pi, { homeDir: TEST_HOME });
	const tool = captured.tools.get("todo");
	if (!tool?.renderCall || !tool.renderResult) throw new Error("Missing todo renderers");
	const theme = createTestUiContext().theme;
	const args = { action, id: 1 };
	const context: Parameters<typeof tool.renderCall>[2] = {
		args,
		toolCallId: "test",
		invalidate: vi.fn(),
		lastComponent: undefined,
		state: {},
		cwd: TEST_HOME,
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded: false,
		showImages: false,
		isError: false,
		durationMs: undefined,
		outputPad: 0,
		keyText: () => "",
		keyHint: () => "",
	};
	const render = () => tool.renderCall?.(args, theme, context);
	const change = (subject: string) =>
		commitState("foreground", { tasks: [{ id: 1, subject, status: "pending" }], nextId: 2 });
	setActiveRenderSession("foreground");
	change("original subject");
	expect(render()).toMatchObject({ text: expect.stringContaining("original subject") });
	tool.renderResult({ content: [], details: undefined }, { expanded: false, isPartial: false }, theme, context);
	expect(context.invalidate).not.toHaveBeenCalled();
	change("changed subject");
	expect(context.invalidate).toHaveBeenCalledOnce();
	const refreshed = render();
	expect(refreshed).toMatchObject({ text: expect.stringContaining("changed subject") });
	expect(refreshed).toMatchObject({ text: expect.not.stringContaining("original subject") });
});
