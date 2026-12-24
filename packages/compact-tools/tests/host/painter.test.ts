/**
 * The painter against the rows stock `InteractiveMode` really paints: raw ANSI and blank lines,
 * with only running clocks normalised.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, expect, it } from "vitest";
import { openTranscript, type Transcript } from "../../src/transcript.ts";

const WIDTH = 100;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Keeps ANSI styles and blank lines, and drops only running clocks. */
function stable(lines: readonly string[]): string[] {
	return lines.map((line) => line.replace(/\d[\d.]*(ms|s)\b/g, "T"));
}

/** The container stock interactive mode keeps its transcript rows in. */
function chatOf(host: InteractiveHarness): Component {
	const seen = new Set<unknown>();
	type Node = Component & { children?: unknown[]; child?: unknown; content?: unknown; component?: unknown };
	const walk = (node: unknown): Component | undefined => {
		if (!node || typeof node !== "object" || seen.has(node)) return undefined;
		seen.add(node);
		const { children = [], child, content, component } = node as Node;
		if (children.some((c) => c instanceof ToolExecutionComponent || c instanceof UserMessageComponent)) {
			return node as Component;
		}
		for (const next of [...children, child, content, component]) {
			const found = walk(next);
			if (found) return found;
		}
		return undefined;
	};
	const chat = walk(host.tui);
	if (!chat) throw new Error("No chat container");
	return chat;
}

interface Scene {
	host: InteractiveHarness;
	pi: ExtensionAPI;
	ui: ExtensionContext["ui"];
	open(): Transcript;
	main(): string[];
}

async function open(factories: ((pi: ExtensionAPI) => void)[] = [], settings = {}): Promise<Scene> {
	const scratch = makeOwnedTempDir("painter-host-");
	cleanups.push(scratch.remove);
	const cwd = join(scratch.dir, "repo");
	mkdirSync(cwd);
	for (const name of ["a.txt", "b.txt"]) writeFileSync(join(cwd, name), "alpha\nbeta\n");
	const scene = {} as Scene;
	const host = await createInteractiveHarness({
		cwd,
		columns: WIDTH,
		rows: 50,
		initialActiveToolNames: ["bash", "read", "edit", "write", "grep", "find", "ls"],
		settings: { terminal: { showImages: false }, ...settings },
		extensionFactories: [
			(pi) => {
				scene.pi = pi;
				pi.on("session_start", (_event, ctx) => {
					scene.ui = ctx.ui;
				});
			},
			...factories,
		],
	});
	cleanups.push(() => host.dispose());
	scene.host = host;
	scene.open = () => {
		const painter = openTranscript({ session: host.harness.session, tui: host.tui, host: scene.pi });
		cleanups.push(() => painter.dispose());
		return painter;
	};
	scene.main = () => stable(chatOf(host).render(WIDTH));
	return scene;
}

const calls = (...blocks: Parameters<typeof fauxAssistantMessage>[0] & unknown[]) =>
	fauxAssistantMessage(blocks, { stopReason: "toolUse" });

const RUN = [
	calls(
		fauxThinking("**Plan**"),
		fauxText("Reading"),
		fauxToolCall("read", { path: "a.txt" }),
		fauxToolCall("bash", { command: "echo one; echo two" }),
	),
	calls(fauxToolCall("read", { path: "missing" })),
	calls(fauxToolCall("edit", { path: "a.txt", edits: [{ oldText: "alpha", newText: "gamma" }] })),
	fauxAssistantMessage("Done"),
];

it("paints replayed and live user, assistant and tool rows as the main transcript does", async () => {
	const scene = await open();
	const live = scene.open();
	scene.host.harness.setResponses(RUN);
	await scene.host.submit("go");
	await scene.host.settle();
	for (const part of ["go", "Reading", "alpha", "gamma", "Done"]) expect(scene.main().join("\n")).toContain(part);
	expect(stable(live.render(WIDTH))).toEqual(scene.main());
	expect(stable(scene.open().render(WIDTH))).toEqual(scene.main());
});
