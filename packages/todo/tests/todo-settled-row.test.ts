import type { Theme } from "@earendil-works/pi-coding-agent";
import { makeTheme } from "@juicesharp/rpiv-test-utils";
import { expect, it, vi } from "vitest";
import { commitState, setActiveRenderSession } from "../src/state/store.ts";
import { registerTodoTool } from "../src/todo.ts";
import { TEST_HOME } from "./fixtures/setup.ts";
import { createTodoPi } from "./fixtures/todo-host.ts";

// Exercise the renderer callbacks without loading a Pi runtime or terminal.
vi.mock("@earendil-works/pi-ai", () => ({ StringEnum: (values: string[]) => ({ type: "string", enum: values }) }));
vi.mock("@earendil-works/pi-tui", () => ({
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
	const theme = makeTheme() as unknown as Theme;
	const context = { state: {}, invalidate: vi.fn() };
	const render = () => tool.renderCall?.({ action, id: 1 } as never, theme, context as never);
	const change = (subject: string) =>
		commitState("foreground", { tasks: [{ id: 1, subject, status: "pending" }], nextId: 2 });
	setActiveRenderSession("foreground");
	change("original subject");
	expect(render()).toMatchObject({ text: expect.stringContaining("original subject") });
	tool.renderResult(
		{ content: [], details: undefined },
		{ expanded: false, isPartial: false },
		theme,
		context as never,
	);
	expect(context.invalidate).not.toHaveBeenCalled();
	change("changed subject");
	expect(context.invalidate).toHaveBeenCalledOnce();
	const refreshed = render();
	expect(refreshed).toMatchObject({ text: expect.stringContaining("changed subject") });
	expect(refreshed).toMatchObject({ text: expect.not.stringContaining("original subject") });
});
