import { type AgentToolResult, type Theme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Text, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";

/** Minimal passthrough theme for unit tests. */
export const mockTheme = {
	fg: (_token: string, text: string) => text,
	bg: (_token: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

/** Build a minimal click mouse event at `(x, y)`. */
export function clickAt(y: number, x = 0): TuiMouseEvent {
	return { type: "click", button: "left", x, y } as unknown as TuiMouseEvent;
}

/** Build a text-only `AgentToolResult` for unit tests. */
export function textResult(text: string, details: unknown = {}): AgentToolResult<unknown> {
	return { content: [{ type: "text", text }], details };
}

/** The theme stock Pi hands a tool renderer. Call `initTheme` first. */
export function stockTheme(): Theme {
	let theme: Theme | undefined;
	const renderCall = (_args: unknown, given: Theme) => {
		theme = given;
		return new Text("", 0, 0);
	};
	const ui = { requestRender() {} } as unknown as TUI;
	new ToolExecutionComponent("probe", "probe", {}, {}, { renderCall } as never, ui, process.cwd()).render(20);
	if (!theme) throw new Error("Stock Pi did not render the probe row");
	return theme;
}
