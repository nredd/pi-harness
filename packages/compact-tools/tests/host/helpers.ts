/** What `painter.test.ts` and `transcript-parity.test.ts` share. Their scenes and `stable` differ. */
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import type { InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { expect, vi } from "vitest";
import type { Transcript } from "../../src/transcript.ts";

/** Columns that both suites render and click their rows at. */
export const WIDTH = 100;

/** An assistant turn that ends in tool calls. */
export const calls = (...blocks: Parameters<typeof fauxAssistantMessage>[0] & unknown[]) =>
	fauxAssistantMessage(blocks, { stopReason: "toolUse" });

/** A built-in editor command, which Pi handles from raw input. */
export async function command({ host }: { host: InteractiveHarness }, line: string, shown: string): Promise<void> {
	host.input(line);
	host.input("\r");
	await vi.waitFor(async () => {
		await host.settle();
		expect(host.viewport().join("\n")).toContain(shown);
	});
}

/** `main` is `rows` followed by nothing but the notice the main transcript adds itself. */
export function expectNoticeOnly(main: readonly string[], rows: readonly string[], notice: string): void {
	expect(main.slice(0, rows.length)).toEqual(rows);
	const rest = main
		.slice(rows.length)
		.map((line) => stripTerminalSequences(line).trim())
		.filter(Boolean);
	expect(rest).toHaveLength(1);
	expect(rest[0]).toContain(notice);
}

/** The main chat or a painter, as far as a test clicks in it. */
export type View = { render(width: number): readonly string[]; handleMouse?: Transcript["handleMouse"] };

/** Left click the `skip`th line after the first that matches. */
export function click(view: View, matches: RegExp, skip = 0): void {
	const lines = view.render(WIDTH).map((line) => stripTerminalSequences(line));
	const y = lines.flatMap((line, row) => (matches.test(line) ? [row] : []))[skip] as number;
	expect(y, `${matches} in:\n${lines.slice(0, 40).join("\n")}`).toBeDefined();
	const at = { type: "click", button: "left", x: 4, y, screenX: 4, screenY: y, width: WIDTH, height: lines.length };
	view.handleMouse?.(at as Parameters<Transcript["handleMouse"]>[0]);
}
