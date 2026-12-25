import v8 from "node:v8";
import vm from "node:vm";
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

/** How many of `refs` are still reachable after a full collection, on Node and on Bun. */
export async function reachable(refs: readonly WeakRef<object>[]): Promise<number> {
	const bun = (globalThis as { Bun?: { gc(sync: boolean): void } }).Bun;
	let gc = () => bun?.gc(true);
	if (!bun) {
		v8.setFlagsFromString("--expose-gc");
		gc = vm.runInNewContext("gc") as () => void;
	}
	// A `WeakRef` keeps its target for the job that made or read it.
	for (let pass = 0; pass < 3; pass++) {
		await new Promise((resolve) => setImmediate(resolve));
		gc();
	}
	return refs.filter((ref) => ref.deref() !== undefined).length;
}
