/** The expanded body of a grouped `edit` is the same however its row was drawn before. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, expect, it } from "vitest";
import registerCompactTools from "../../src/index.ts";

/** A stretch of reverse video on anything but the blank cell of the editor's cursor. */
const INVERSE_TEXT = new RegExp(`${String.fromCharCode(27)}\\[7m(?! )[^${String.fromCharCode(27)}]*`, "g");
/** Ctrl+O, which expands and collapses tool output. */
const EXPAND = "\x0f";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Each row under a member of the expanded group, with the colors of its cells. */
function bodies(host: InteractiveHarness): string[] {
	return host.viewport().flatMap((line, index) => {
		if (!/^\s+[-+ ]\d+ /.test(line)) return [];
		const styles = host.terminal
			.getStyledLine(index)
			.slice(0, line.trimEnd().length)
			.map((cell) => `${cell.foregroundMode}:${cell.foreground}:${cell.bold}`);
		return [`${line.trim()} ${styles.filter((style, at) => style !== styles[at - 1]).join(",")}`];
	});
}

// Expanded before the run, the first edit is drawn alone until the second joins it. Expanded after, neither is.
it.each(["before", "after"])("draws grouped edits from their saved diffs when expanded %s the run", async (when) => {
	const scratch = makeOwnedTempDir("compact-edit-body-");
	cleanups.push(scratch.remove);
	const cwd = join(scratch.dir, "repo");
	mkdirSync(cwd);
	for (const name of ["a.txt", "b.txt"]) writeFileSync(join(cwd, name), "keep\none alpha two\n");
	const host = await createInteractiveHarness({
		cwd,
		columns: 100,
		rows: 50,
		initialActiveToolNames: ["edit"],
		settings: { terminal: { showImages: false } },
		extensionFactories: [registerCompactTools],
	});
	cleanups.push(() => host.dispose());
	// The painted cells drop the attribute, so read what the TUI writes.
	let written = "";
	const { terminal } = host.tui;
	const write = terminal.write;
	terminal.write = (data) => {
		written += data;
		write.call(terminal, data);
	};
	const edit = (path: string) =>
		fauxAssistantMessage([fauxToolCall("edit", { path, edits: [{ oldText: "alpha", newText: "beta" }] })], {
			stopReason: "toolUse",
		});
	if (when === "before") host.input(EXPAND);
	host.harness.setResponses([edit("a.txt"), edit("b.txt"), fauxAssistantMessage([])]);
	await host.submit("go");
	if (when === "after") {
		host.input(EXPAND);
		await host.settle();
	}
	const live = bodies(host);
	// The head's three rows, then the same three of the other edit.
	expect(live).toHaveLength(6);
	expect(live.slice(3)).toEqual(live.slice(0, 3));
	expect(written.match(INVERSE_TEXT) ?? []).toEqual([]);

	written = "";
	host.input("/reload");
	host.input("\r");
	await host.settle();
	expect(bodies(host)).toEqual(live);
	expect(stripTerminalSequences(written)).toContain("2 files (a.txt, +1)");
	expect(written.match(INVERSE_TEXT) ?? []).toEqual([]);
});
