import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { afterEach, expect, it, vi } from "vitest";
import { type InspectorHandle, type InspectorReport, openInspector } from "../../src/inspector-client.ts";
import { configFor, heldResponse } from "../fixtures/session.ts";
import { CONTEXT_FOOTER, TerminalFixture } from "../fixtures/terminal.ts";

let fixture: TerminalFixture;
afterEach(async () => fixture?.dispose());

const BODY = Array.from(
	{ length: 80 },
	(_, i) => `row ${String(i + 1).padStart(2, "0")} ${"x".repeat(i % 7 === 0 ? 150 : 5)}`,
);
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const PGDN = "\x1b[6~";
const HOME = "\x1b[H";
const END = "\x1b[F";

interface Rig {
	pi: ExtensionAPI;
	ctx: () => ExtensionContext;
	copied: string[];
}

/** Real kit + stock interactive host; the emitter side is a plain extension on the same event bus. */
async function start(columns = 100, rows = 20, copy?: (text: string) => Promise<void>): Promise<Rig> {
	fixture = new TerminalFixture();
	let pi!: ExtensionAPI;
	let ctx: ExtensionContext | undefined;
	const copied: string[] = [];
	await fixture.startTerminal(
		configFor("inspector"),
		{
			columns,
			rows,
			extensionFactories: [
				(api) => {
					pi = api;
					api.on("session_start", (_e, c) => {
						ctx = c;
					});
				},
			],
		},
		{
			copy:
				copy ??
				(async (text) => {
					copied.push(text);
				}),
		},
	);
	return {
		pi,
		ctx: () => {
			if (!ctx) throw new Error("no ctx");
			return ctx;
		},
		copied,
	};
}

const screen = () => fixture.requireHost().viewport().join("\n");

async function open(
	rig: Rig,
	report: InspectorReport = { title: "Report", body: BODY.join("\n") },
): Promise<InspectorHandle> {
	const handle = openInspector(rig.pi, rig.ctx(), report);
	if (!handle) throw new Error("not claimed");
	await fixture.requireHost().settle();
	return handle;
}

/** Nothing of the inspector may leak into the transcript, the session file or a provider request. */
function expectClean(marker: string): void {
	expect(screen()).not.toContain(marker);
	const harness = fixture.requireHost().harness;
	expect(JSON.stringify(harness.session.messages)).not.toContain(marker);
	const file = harness.session.sessionManager.getSessionFile();
	if (file && existsSync(join(file, ".."))) {
		for (const name of readdirSync(join(file, ".."))) {
			expect(readFileSync(join(file, "..", name), "utf8")).not.toContain(marker);
		}
	}
}

it("idle: open, scroll to the last row, copy, close, reopen, focus returns", async () => {
	const rig = await start();
	const handle = await open(rig);
	expect(screen()).toContain("Report");
	expect(screen()).toContain("row 01");
	await fixture.key(DOWN);
	expect(screen()).not.toContain("row 01");
	await fixture.key(UP);
	expect(screen()).toContain("row 01");
	await fixture.key(PGDN);
	await fixture.key(END);
	expect(screen()).toContain("row 80");
	await fixture.key(HOME);
	expect(screen()).toContain("row 01");
	await fixture.key("y");
	expect(rig.copied).toEqual([BODY.join("\n")]);
	expect(screen()).toContain("Copied");
	await fixture.key("\x1b");
	await handle.closed;
	await fixture.requireHost().settle();
	expectClean("row 01");
	// Focus is back on the editor: typed text reaches it.
	await fixture.key("hello");
	expect(screen()).toContain("hello");
	expect(screen()).toMatch(CONTEXT_FOOTER);
	const second = await open(rig, { title: "Again", body: "short" });
	expect(screen()).toContain("Again");
	await fixture.key("q");
	await second.closed;
});

it("repeated open replaces the report and retires the earlier handle", async () => {
	const rig = await start();
	const first = await open(rig, {
		title: "One",
		body: Array.from({ length: 40 }, (_, i) => `first-${i + 1}`).join("\n"),
		copyText: "raw-one",
	});
	await fixture.key(END);
	expect(screen()).toContain("first-40");
	const second = await open(rig, {
		title: "Two",
		body: ["second", ...Array.from({ length: 39 }, (_, i) => `two-${i + 2}`)].join("\n"),
	});
	expect(screen()).toContain("Two");
	expect(screen()).toContain("second");
	await first.closed;
	first.update({ body: "stale" });
	first.close();
	await fixture.requireHost().settle();
	expect(screen()).toContain("second");
	expect(screen()).not.toContain("stale");
	second.update({ body: "progress 50%" });
	await fixture.requireHost().settle();
	expect(screen()).toContain("progress 50%");
	await fixture.key("y");
	expect(rig.copied).toEqual(["progress 50%"]);
	second.close();
	await second.closed;
	await fixture.requireHost().settle();
	second.update({ body: "after close" });
	await fixture.requireHost().settle();
	expectClean("after close");
	expectClean("progress");
});

it("ignores invalid updates without changing the report", async () => {
	const rig = await start();
	const handle = await open(rig, { title: "Original", body: "original body", copyText: "original copy" });
	for (const patch of [
		null,
		"invalid",
		{ title: 1, body: "changed" },
		{ body: null },
		{ copyText: 1, body: "changed" },
	]) {
		expect(() => handle.update(patch as never)).not.toThrow();
	}
	await fixture.requireHost().settle();
	expect(screen()).toContain("Original");
	expect(screen()).toContain("original body");
	expect(screen()).not.toContain("changed");
	await fixture.key("y");
	expect(rig.copied).toEqual(["original copy"]);
	handle.close();
	await handle.closed;
});

it("copies the unwrapped text, reports copy failure and survives narrow width and resize", async () => {
	const long = "w".repeat(300);
	const rig = await start(30, 12, async () => {
		throw new Error("no clipboard");
	});
	const handle = await open(rig, { title: "Wide", body: long, copyText: long });
	for (const row of fixture.requireHost().viewport()) expect(row.length).toBeLessThanOrEqual(30);
	await fixture.key("y");
	expect(screen()).toContain("Copy failed");
	const host = fixture.requireHost();
	for (const [c, r] of [
		[20, 8],
		[120, 30],
		[40, 10],
	] as const) {
		host.resize(c, r);
		await host.settle();
		expect(screen()).toContain("Wide");
	}
	await fixture.key("q");
	await handle.closed;
});

it("streaming: open during a turn, update, close; transcript and next request stay clean", async () => {
	const rig = await start();
	const host = fixture.requireHost();
	const held = heldResponse("streamed");
	host.harness.setResponses([held.response, fauxAssistantMessage("second")]);
	const turn = host.harness.session.prompt("go");
	await held.entered;
	const handle = await open(rig, { title: "Live", body: "MARKER-ONE" });
	expect(screen()).toContain("MARKER-ONE");
	handle.update({ body: "MARKER-TWO" });
	await host.settle();
	expect(screen()).toContain("MARKER-TWO");
	held.release();
	await turn;
	await fixture.key("q");
	await handle.closed;
	await host.settle();
	expectClean("MARKER");
	await host.harness.session.prompt("again");
	await host.settle();
	expectClean("MARKER");
	expect(screen()).toContain("second");
});

it("close() from the emitter unmounts and returns focus", async () => {
	const rig = await start();
	const handle = await open(rig, { title: "Quiet", body: "MARKER" });
	handle.close();
	await handle.closed;
	await fixture.requireHost().settle();
	expectClean("MARKER");
});

it("synchronous reopen after close() keeps the new overlay open", async () => {
	const rig = await start();
	const first = await open(rig, { title: "First", body: "FIRST-BODY" });
	first.close();
	const second = openInspector(rig.pi, rig.ctx(), { title: "Second", body: "SECOND-BODY" });
	if (!second) throw new Error("second open was not claimed");
	let secondClosed = false;
	void second.closed.then(() => {
		secondClosed = true;
	});
	await first.closed;
	await fixture.requireHost().settle();
	expect(secondClosed).toBe(false);
	expect(screen()).toContain("Second");
	expect(screen()).toContain("SECOND-BODY");
	second.close();
	await second.closed;
	await fixture.requireHost().settle();
	expectClean("SECOND-BODY");
});

it("/stats load error opens in the inspector overlay in the interactive TUI", async () => {
	fixture = new TerminalFixture();
	await fixture.startTerminal(configFor("inspector", "stats"), { columns: 100, rows: 20 });
	vi.spyOn(fixture.clock, "now").mockImplementation(() => {
		throw new Error("clock unavailable");
	});
	await fixture.open("/stats");
	expect(screen()).toContain("/stats");
	expect(screen()).toContain("/stats: clock unavailable");
	await fixture.key("q");
	await fixture.requireHost().settle();
	expectClean("clock unavailable");
	vi.restoreAllMocks();
});

it("superseded /stats warnings inspector does not open Stats over the replacement diagnostic", async () => {
	fixture = new TerminalFixture();
	const now = fixture.clock.now() - 3_600_000;
	const validPath = join(fixture.agentDir, "sessions", "--seed--", "valid.jsonl");
	mkdirSync(dirname(validPath), { recursive: true });
	writeFileSync(
		validPath,
		[
			JSON.stringify({
				type: "session",
				version: 3,
				id: "valid",
				timestamp: new Date(now).toISOString(),
				cwd: "/seed",
			}),
			JSON.stringify({
				type: "message",
				id: "m1",
				timestamp: new Date(now).toISOString(),
				message: {
					role: "assistant",
					content: [],
					provider: "anthropic",
					model: "claude-opus-5-5",
					timestamp: now,
					usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { total: 0.01 } },
				},
			}),
		].join("\n"),
	);
	writeFileSync(
		join(fixture.agentDir, "sessions", "--seed--", "broken.jsonl"),
		'{"type":"message","message":{"role":"assistant"\n',
	);
	let pi!: ExtensionAPI;
	let ctx: ExtensionContext | undefined;
	await fixture.startTerminal(configFor("inspector", "stats"), {
		columns: 100,
		rows: 20,
		extensionFactories: [
			(api) => {
				pi = api;
				api.on("session_start", (_e, c) => {
					ctx = c;
				});
			},
		],
	});
	await fixture.open("/stats");
	expect(screen()).toContain("/stats warnings");
	expect(screen()).toContain("1 unreadable lines");
	if (!ctx) throw new Error("no ctx");
	const replacement = openInspector(pi, ctx, { title: "Async diagnostic", body: "LOOP STOPPED: rate limit" });
	if (!replacement) throw new Error("replacement not claimed");
	await fixture.requireHost().settle();
	expect(screen()).toContain("Async diagnostic");
	expect(screen()).toContain("LOOP STOPPED: rate limit");
	expect(screen()).not.toContain("Overview");
	await fixture.key("q");
	await replacement.closed;
});
