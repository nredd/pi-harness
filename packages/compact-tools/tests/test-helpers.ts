import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";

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
