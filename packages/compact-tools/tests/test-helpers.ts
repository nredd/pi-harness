import type { AgentToolResult, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { type Component, Text, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { recordDraws } from "@nredd/pi-test-lib/retention";

export { stockTheme } from "@nredd/pi-test-lib/terminal";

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

/** A tool that draws both parts with components that keep the context they were drawn with, and what it drew. */
export function keeper() {
	const keep = (context: object): Component => Object.assign(new Text("kept", 0, 0), { context });
	const call = recordDraws((_args: unknown, _theme: unknown, context: object) => keep(context));
	const result = recordDraws((_result: unknown, _options: unknown, _theme: unknown, context: object) => keep(context));
	const renderers = { renderShell: "self", renderCall: call.renderer, renderResult: result.renderer };
	return { records: [call.record, result.record], renderers: renderers as unknown as ToolRenderers };
}
