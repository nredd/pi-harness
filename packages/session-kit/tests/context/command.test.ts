/** `/context` in a real session: where its answer goes, and that it leaves no trace. */
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { createHarness, createTestUiContext, fauxAssistantMessage, type Harness } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { ContextReport } from "../../src/context/report.ts";
import { createSessionKit } from "../../src/index.ts";
import { INSPECTOR_OPEN_EVENT, type InspectorOpenPayload } from "../../src/inspector-client.ts";
import { configFor, heldResponse, ScenarioFixture } from "../fixtures/session.ts";

let fixture: ScenarioFixture | undefined;
afterEach(() => {
	fixture?.cleanup();
	vi.restoreAllMocks();
});

const start = (extra: ExtensionFactory[] = []) => {
	fixture = new ScenarioFixture();
	return fixture.start(configFor("context"), { extra });
};
/** Rebind the session to a mode whose answers go through the UI, and collect them. */
async function notices(harness: Harness, mode: "rpc" | "tui"): Promise<[string, string?][]> {
	const received: [string, string?][] = [];
	const uiContext = createTestUiContext({ notify: (text, level) => received.push([text, level]) });
	await harness.session.bindExtensions({ mode, uiContext });
	return received;
}

it("reports what the last request held, through hooks of other extensions, and leaves no trace", async () => {
	const harness = await start([
		(pi) => {
			pi.on("context", ({ messages }) => ({
				messages: [
					...messages,
					{ role: "custom", customType: "demo:hidden", content: "x".repeat(400), display: false, timestamp: 0 },
				],
			}));
		},
	]);
	const received = await notices(harness, "rpc");
	harness.setResponses([toolCall("ls", { path: "." }), fauxAssistantMessage("Done.")]);
	await harness.session.prompt("Look around.");
	const entries = harness.sessionManager.getEntries().length;
	const { messages } = harness.session;
	await harness.session.prompt("/context --json");
	await harness.session.prompt("/context");
	expect(harness.sessionManager.getEntries()).toHaveLength(entries);
	expect(harness.session.messages).toEqual(messages);

	const report = JSON.parse(received[0]?.[0] ?? "") as ContextReport;
	expect(report).toMatchObject({ version: 1, source: "live", exact: true });
	expect(report.used).toBe(harness.session.getContextUsage()?.tokens);
	const sources = report.sources.map(({ category, name }) => `${category}: ${name}`);
	expect(sources).toEqual(expect.arrayContaining(["results: ls", "calls: ls", "extensions: demo:hidden"]));
	expect(received[1]?.[0]).toMatch(/^\S+ · \S+ of \S+ tokens \(\d+\.\d%\)\nPi compacts at /);
	expect(received.map(([, level]) => level)).toEqual(["info", "info"]);
});

it("answers while a request is in flight", async () => {
	const harness = await start();
	const received = await notices(harness, "rpc");
	const held = heldResponse("Done.");
	harness.setResponses([held.response]);
	const run = harness.session.prompt("Go.");
	await held.entered;
	await harness.session.prompt("/context --json");
	expect(JSON.parse(received[0]?.[0] ?? "")).toMatchObject({
		exact: false,
		rows: expect.arrayContaining([expect.objectContaining({ category: "user", count: 1 })]),
	});
	held.release();
	await run;
});

it("prints to stderr in print mode, before any request too", async () => {
	// The fixture binds a UI, which gets the answer in print mode too.
	const harness = await createHarness({ extensionFactories: [createSessionKit({ config: configFor("context") })] });
	onTestFinished(harness.cleanup);
	await harness.session.bindExtensions({ mode: "print" });
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
	await harness.session.prompt("/context --json");
	await harness.session.prompt("/context");
	expect(stdout).not.toHaveBeenCalled();
	const [json, text] = stderr.mock.calls.map(([line]) => String(line));
	expect(JSON.parse(json ?? "")).toMatchObject({ version: 1, exact: false });
	expect(text).toMatch(/^No reply yet · .* · estimate\n/);
});

it("opens the view below the prompt in the real window and follows the replies", async () => {
	const host = await createInteractiveHarness({
		columns: 120,
		rows: 40,
		extensionFactories: [createSessionKit({ config: configFor("context") })],
	});
	onTestFinished(() => host.dispose());
	const screen = () => host.viewport().join("\n");
	const used = () => /(\S+) of \S+ tokens \(/.exec(screen())?.[1];
	host.harness.setResponses([fauxAssistantMessage("One."), fauxAssistantMessage("Two.")]);
	await host.submit("first");
	await host.submit("/context");
	const before = used();
	expect(before).toBeDefined();
	expect(screen()).toMatch(/Free +128k/);
	await host.harness.session.prompt("second ".repeat(4_000));
	await host.settle();
	expect(screen()).toContain("Your messages");
	expect(used()).not.toBe(before);
	host.input("\x1b");
	await host.settle();
	expect(used()).toBeUndefined();
	const roles = host.harness.session.messages.map(({ role }) => role);
	expect(roles).toEqual(["system", "user", "assistant", "user", "assistant"]);
});

it("follows the start of a request and another model in the open view", async () => {
	const host = await createInteractiveHarness({
		columns: 120,
		rows: 40,
		models: [
			{ id: "big", contextWindow: 200_000 },
			{ id: "small", contextWindow: 50_000 },
		],
		extensionFactories: [createSessionKit({ config: configFor("context") })],
	});
	onTestFinished(() => host.dispose());
	const screen = () => host.viewport().join("\n");
	const held = heldResponse("Two.");
	host.harness.setResponses([fauxAssistantMessage("One."), held.response]);
	await host.submit("first");
	await host.submit("/context");
	expect(screen()).not.toContain("estimate");
	const run = host.harness.session.prompt("second");
	await held.entered;
	await host.settle();
	expect(screen()).toContain("estimate");
	held.release();
	await run;
	await host.settle();
	expect(screen()).not.toContain("estimate");
	expect(screen()).toContain("window 200k");
	const small = host.harness.getModel("small");
	if (!small) throw new Error("No second model");
	await host.harness.session.setModel(small);
	await host.settle();
	expect(screen()).toContain("window 50k");
});

it("opens the table in the inspector where the view can't open", async () => {
	const opened: string[] = [];
	const harness = await start([
		(pi) => {
			pi.events.on(INSPECTOR_OPEN_EVENT, (raw) => {
				const { title, body, claim } = raw as InspectorOpenPayload;
				opened.push(`${title}: ${body.split("\n")[0]}`);
				claim({ update() {}, close() {}, closed: Promise.resolve() });
			});
		},
	]);
	expect(await notices(harness, "tui")).toEqual([]);
	await harness.session.prompt("/context");
	expect(opened).toEqual([expect.stringMatching(/^Context: No reply yet · /)]);
});

it("refuses anything else, and completes its one flag", async () => {
	const harness = await start();
	const received = await notices(harness, "rpc");
	await harness.session.prompt("/context --nope");
	expect(received).toEqual([["usage: /context [agent | file.jsonl] [--json]", "warning"]]);
	const command = harness.session.extensionRunner.getCommand("context");
	expect(command?.getArgumentCompletions?.("--")).toEqual([{ value: "--json", label: "--json" }]);
	expect(command?.getArgumentCompletions?.("x")).toBeNull();
});
