/** `/context <agent>` and `/context <file>.jsonl` with real sessions: whose context it is, and where it's read from. */
import { rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, createTestUiContext, fauxAssistantMessage, type Harness } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { afterEach, expect, it, onTestFinished } from "vitest";
import { agentChanged, agentReport, endAgent, MAX_ENDED, shareAgent } from "../../src/context/agents.ts";
import type { ContextReport } from "../../src/context/report.ts";
import type { SavedSession } from "../../src/context/session.ts";
import { createSessionKit } from "../../src/index.ts";
import { configFor, heldResponse, ScenarioFixture, sessionFile } from "../fixtures/session.ts";

let fixture: ScenarioFixture;
afterEach(async () => {
	await fixture.shutdown();
	fixture.cleanup();
});

const ID = "0123abcd-0000-4000-8000-000000000000";
const usage = {
	input: 1_000,
	output: 10,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 1_010,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
const from = ({ provider, model }: { provider: string; model: string }, timestamp: number) => ({
	...fauxAssistantMessage("Done."),
	provider,
	model,
	usage,
	timestamp,
});

/** The `--json` of an agent, or of a file with what its compactions kept. */
type Answer = ContextReport & { compactions?: ReturnType<SavedSession["compactions"]> };

/** A root whose answers are collected, and what it says to `/context <args>`. */
async function root(options: Parameters<ScenarioFixture["start"]>[1] = {}) {
	fixture = new ScenarioFixture();
	const harness = await fixture.start(configFor("context", "compaction"), options);
	const received: [string, string?][] = [];
	const uiContext = createTestUiContext({ notify: (text, level) => received.push([text, level]) });
	await harness.session.bindExtensions({ mode: "rpc", uiContext });
	const ask = async (args: string) => {
		await harness.session.prompt(`/context ${args}`);
		return received.at(-1) as [string, string?];
	};
	const json = async (args: string) => JSON.parse((await ask(args))[0]) as Answer;
	return { harness, ask, json };
}
/** A session that runs in this process as `pi-subagents` runs one: a named one, with this package loaded. */
const child = (name = "Explore#0123abcd") =>
	fixture.start(configFor("context", "compaction"), {
		extra: [(pi) => void pi.on("session_start", () => pi.setSessionName(name))],
	});
const record = ({ sessionManager }: Pick<Harness, "sessionManager">, data: object) =>
	sessionManager.appendCustomEntry("subagents:record", { id: ID, type: "Explore", status: "running", ...data });
const sources = ({ sources }: ContextReport) => sources.map(({ category, name }) => `${category}: ${name}`);

it("reports on a running agent by each of its names, and not on the session that asks", async () => {
	const { harness, ask, json } = await root();
	const agent = await child();
	record(harness, { alias: "design-1", handle: "explore", sessionFile: sessionFile(agent) });
	const held = heldResponse("Done.");
	agent.setResponses([held.response]);
	const run = agent.session.prompt("Look around.");
	await held.entered;
	const running = await json("design-1 --json");
	expect(running).toMatchObject({ source: "live", exact: false });
	expect(sources(running)).toContain("user: message");
	expect(sources(await json("--json"))).not.toContain("user: message");
	held.release();
	await run;

	const report = await json("--json design-1");
	expect(report).toMatchObject({ source: "live", exact: true, used: agent.session.getContextUsage()?.tokens });
	expect(report).not.toHaveProperty("compactions");
	for (const name of ["@design-1", "explore", "@explore", ID]) expect(await json(`${name} --json`)).toEqual(report);
	expect((await ask("design-1"))[0]).toMatch(/^design-1 · \S+ · \S+ of \S+ tokens/);
});

it("keeps the last report of an agent whose session ended", async () => {
	const { harness, json } = await root();
	const agent = await child();
	const file = sessionFile(agent);
	record(harness, { handle: "explore", sessionFile: file });
	agent.setResponses([fauxAssistantMessage("Done.")]);
	await agent.session.prompt("Look around.");
	const last = await json("explore --json");
	await agent.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	rmSync(file);
	expect(await json("explore --json")).toEqual(last);
});

it("reads an agent from its file when its session went away without a word", async () => {
	const { harness, json } = await root();
	const agent = await child();
	record(harness, { handle: "explore", sessionFile: sessionFile(agent) });
	agent.setResponses([fauxAssistantMessage("Done.")]);
	await agent.session.prompt("Look around.");
	const { source, used } = await json("explore --json");
	expect(source).toBe("live");
	agent.session.dispose();
	expect(await json("explore --json")).toMatchObject({ source: "session", used });
	// The last report of an earlier session of that file is no better.
	const read = () => ({ used: 1 }) as ContextReport;
	shareAgent(sessionFile(agent), read);
	endAgent(sessionFile(agent), read);
	expect(await json("explore --json")).toEqual({ used: 1 });
	const gone = () => {
		throw new Error("This extension ctx is stale");
	};
	shareAgent(sessionFile(agent), gone);
	expect(await json("explore --json")).toMatchObject({ source: "session", used });
	endAgent(sessionFile(agent), gone);
	expect(await json("explore --json")).toMatchObject({ source: "session", used });
});

it("reads an agent that never reported from its file, also after it was resumed under another ID", async () => {
	const { harness, json, ask } = await root();
	const { provider, id: model } = harness.getModel();
	const saved = SessionManager.create(fixture.root, fixture.sessions);
	saved.appendMessage(user("Look around."));
	saved.appendMessage(from({ provider, model }, 2));
	const file = saved.getSessionFile() as string;
	// Neither one without a file nor anything else is an agent to ask about.
	record(harness, { id: "other", handle: "lost" });
	harness.sessionManager.appendCustomEntry("demo", { id: "other", handle: "demo", sessionFile: file });
	record(harness, { handle: "explore", sessionFile: file });
	record(harness, { id: "second", handle: "explore", previousId: ID, sessionFile: file, status: "completed" });
	const report = await json("explore --json");
	expect(report).toMatchObject({ source: "session", exact: false, used: 1_010, model: `${provider}/${model}` });
	expect(report.window).toBe(harness.getModel().contextWindow);
	// The answer has the same shape wherever it comes from.
	expect(report).not.toHaveProperty("compactions");
	for (const name of [ID, "second"]) expect(await json(`${name} --json`)).toEqual(report);
	for (const name of ["lost", "demo"]) expect((await ask(name))[1]).toBe("warning");
});

it("shows the newest state of a saved session, and with `--json` what each compaction of its branch kept", async () => {
	const { harness, ask, json } = await root();
	const { provider, id: model } = harness.getModel();
	const saved = SessionManager.create(fixture.root, fixture.sessions);
	const start = saved.appendMessage(user("Look around."));
	saved.appendMessage(from({ provider, model }, 2));
	saved.appendCompaction("Another branch.", start, 1_010);
	saved.branch(start);
	saved.appendMessage(from({ provider, model }, 2));
	const kept = saved.appendMessage(user("x".repeat(400)));
	saved.appendMessage(from({ provider, model }, 4));
	const compaction = saved.appendCompaction("Short.", kept, 1_010);
	saved.appendMessage(user("Go on."));
	const file = saved.getSessionFile() as string;

	const { compactions, ...newest } = await json(`--json ${file}`);
	expect(newest).toMatchObject({ source: "session", exact: false });
	expect(newest.rows.find(({ category }) => category === "user")?.count).toBe(2);
	expect(compactions).toHaveLength(1);
	const [{ at, before, after }] = compactions as [NonNullable<Answer["compactions"]>[number]];
	expect(at).toBe(saved.getEntry(compaction)?.timestamp);
	expect(before).toMatchObject({ source: "session", exact: false });
	expect(sources(before)).toEqual(expect.arrayContaining(["user: message", "text: text"]));
	expect(sources(before)).not.toContain("summary: compaction");
	expect(sources(after)).toContain("summary: compaction");
	expect(after.rows.find(({ category }) => category === "user")?.count).toBe(1);

	// From the directory of the session that asks, and with the `@` of a mentioned file.
	const relative = join(basename(dirname(file)), basename(file));
	expect(await json(`@${relative} --json`)).toEqual({ ...newest, compactions });
	expect((await ask(relative))[0]).toMatch(new RegExp(`^${basename(file)} · ${provider}/${model} · .* · estimate\n`));
});

it("takes window and limit from the model a saved session picked last, if it's configured here", async () => {
	const { harness, json } = await root();
	const { provider, id: model, contextWindow } = harness.getModel();
	const saved = SessionManager.create(fixture.root, fixture.sessions);
	saved.appendMessage(user("Look around."));
	saved.appendMessage(from({ provider: "gone", model: "gone" }, 2));
	const file = saved.getSessionFile() as string;
	const unknown = await json(`${file} --json`);
	expect(unknown.model).toBe("gone/gone");
	expect(unknown).not.toHaveProperty("window");
	expect(unknown).not.toHaveProperty("compaction");
	saved.appendModelChange("gone", "other");
	expect(await json(`${file} --json`)).toEqual(unknown);
	saved.appendModelChange(provider, model);
	expect(await json(`${file} --json`)).toMatchObject({ model: "gone/gone", window: contextWindow });
	// As in Pi, a later answer of another model counts as the pick.
	saved.appendMessage(from({ provider: "gone", model: "gone" }, 3));
	expect(await json(`${file} --json`)).not.toHaveProperty("window");
});

it("goes by the reserve of a router that a saved session picked, whichever model answered for it", async () => {
	const { harness, json } = await root({
		models: [{ id: "big", contextWindow: 200_000 }],
		settings: { compaction: { modelOverrides: { "router/auto": { reserveTokens: 150_000 } } } },
		extra: [
			(pi) =>
				pi.registerVirtualModel({
					...{ provider: "router", id: "auto", name: "Auto" },
					route: () => ({ model: harness.getModel(), thinkingLevel: "off" }),
				}),
		],
	});
	const { provider, id: model } = harness.getModel();
	const saved = SessionManager.create(fixture.root, fixture.sessions);
	saved.appendModelChange("router", "auto");
	saved.appendMessage(user("Look around."));
	saved.appendMessage(from({ provider, model }, 2));
	const file = saved.getSessionFile() as string;
	const compaction = { tokens: 50_000, by: "pi" };
	expect(await json(`${file} --json`)).toMatchObject({ model: `${provider}/${model}`, window: 200_000, compaction });
	saved.appendModelChange(provider, model);
	expect((await json(`${file} --json`)).compaction).toEqual({ tokens: 180_000, by: "session-kit" });
});

it("says what's wrong with a name or a file", async () => {
	const { harness, ask } = await root();
	expect(await ask("nope")).toEqual(['No agent "nope" with a saved session', "warning"]);
	for (let n = 1; n <= 7; n++) record(harness, { id: `id-${n}`, handle: `explore-${n}`, sessionFile: `/x/${n}.jsonl` });
	const [message, level] = await ask("nope --json");
	expect(message).toBe(
		'No agent "nope" with a saved session. Try explore-7, explore-6, explore-5, explore-4, explore-3',
	);
	expect(level).toBe("warning");

	const file = join(fixture.root, "other.jsonl");
	expect(await ask("other.jsonl")).toEqual([expect.stringMatching(/^Can't read \S+other\.jsonl: ENOENT/), "warning"]);
	for (const content of ["", "Not JSON\n", '{"type":"message"}\n']) {
		writeFileSync(file, content);
		expect(await ask("other.jsonl")).toEqual([`Can't read ${file}: it isn't a Pi session`, "warning"]);
	}
	const entry = (id: string, parentId: string) =>
		JSON.stringify({ type: "message", id, parentId, timestamp: new Date(1).toISOString(), message: user("Hi.") });
	writeFileSync(file, ['{"type":"session","version":3,"id":"s"}', entry("a", "b"), entry("b", "a")].join("\n"));
	expect(await ask("other.jsonl")).toEqual([`Can't read ${file}: its entries go round in a circle`, "warning"]);
	// The flag counts before and after a path, and not inside it.
	expect((await ask("two --json words.jsonl"))[0]).toContain("two --json words.jsonl: ENOENT");
});

it("completes the agents of the session, newest first, and the flag before or after one", async () => {
	const { harness } = await root();
	const complete = async (prefix: string) =>
		(await harness.session.extensionRunner.getCommand("context")?.getArgumentCompletions?.(prefix))?.map(
			({ value }) => value,
		);
	expect(await complete("")).toEqual(["--json"]);
	record(harness, { id: "a", alias: "design-1", handle: "explore", sessionFile: "/x/a.jsonl" });
	record(harness, { id: "b", handle: "explore-2", sessionFile: "/x/b.jsonl" });
	record(harness, { id: "a", alias: "design-1", handle: "explore", sessionFile: "/x/a.jsonl", status: "completed" });
	record(harness, { id: "c", sessionFile: "/x/c.jsonl" });
	// Whatever else a session has, also a damaged one.
	harness.sessionManager.appendMessage(user("Look around."));
	for (const data of [null, "text", { id: 1 }, { id: "e", handle: 5, sessionFile: 6 }])
		harness.sessionManager.appendCustomEntry("subagents:record", data);
	expect(await complete("")).toEqual(["c", "explore-2", "design-1", "--json"]);
	// A resumed one is the newest.
	record(harness, { id: "d", alias: "design-1", handle: "explore", sessionFile: "/x/a.jsonl" });
	expect(await complete("")).toEqual(["design-1", "c", "explore-2", "--json"]);
	expect(await complete("des")).toEqual(["design-1"]);
	expect(await complete("@des")).toEqual(["design-1"]);
	expect(await complete("design-1 ")).toEqual(["design-1 --json"]);
	expect(await complete("--json ex")).toEqual(["--json explore-2"]);
	// With an offer on the screen, Enter would take it instead of running the command, also that of a longer name.
	record(harness, { id: "g", handle: "explore-22", sessionFile: "/x/g.jsonl" });
	for (const typed of ["nope", "design-1", "@design-1", "design-1 --json", "explore-2", "explore"])
		expect(await complete(typed)).toBeUndefined();
	record(harness, { id: "f", handle: "last", description: "look\u001b[2J around", sessionFile: "/x/f.jsonl" });
	expect(await harness.session.extensionRunner.getCommand("context")?.getArgumentCompletions?.("la")).toEqual([
		{ value: "last", label: "last", description: "Explore · look^[[2J around" },
	]);
});

it("completes only the flag while there's no session to ask", async () => {
	fixture = new ScenarioFixture();
	const harness = await createHarness({ extensionFactories: [createSessionKit({ config: configFor("context") })] });
	onTestFinished(harness.cleanup);
	const command = harness.session.extensionRunner.getCommand("context");
	const flag = [{ value: "--json", label: "--json" }];
	record(harness, { handle: "explore", sessionFile: "/x/a.jsonl" });
	expect(command?.getArgumentCompletions?.("")).toEqual(flag);
	await harness.session.bindExtensions({});
	expect(command?.getArgumentCompletions?.("")).toHaveLength(2);
	await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	expect(command?.getArgumentCompletions?.("")).toEqual(flag);
});

it("follows an agent in the open view, under its name, and not another one", async () => {
	fixture = new ScenarioFixture();
	const host = await createInteractiveHarness({
		columns: 120,
		rows: 40,
		extensionFactories: [createSessionKit({ config: configFor("context") })],
	});
	onTestFinished(() => host.dispose());
	const [agent, other] = [await child(), await child("Explore#4567abcd")];
	record(host.harness, { handle: "explore", sessionFile: sessionFile(agent) });
	const responses = () => [fauxAssistantMessage("One."), fauxAssistantMessage("Two."), fauxAssistantMessage("Three.")];
	agent.setResponses(responses());
	other.setResponses(responses());
	await agent.session.prompt("first");
	await host.submit("/context explore");
	const used = () => /(\S+) of \S+ tokens \(/.exec(host.viewport().join("\n"))?.[1];
	expect(host.viewport().join("\n")).toMatch(/explore · \S+ · /);
	const before = used();
	await other.session.prompt("second ".repeat(8_000));
	await host.settle();
	expect(used()).toBe(before);
	await agent.session.prompt("second ".repeat(4_000));
	await host.settle();
	const after = used();
	expect(after).not.toBe(before);
	// It never goes back to what it opened with, also when a later session of the agent can't be read.
	const gone = () => {
		throw new Error("This extension ctx is stale");
	};
	shareAgent(sessionFile(agent), gone);
	agentChanged(sessionFile(agent));
	await host.settle();
	expect(used()).toBe(after);

	// A saved session doesn't change, whatever runs.
	host.input("\x1b");
	await host.settle();
	await host.submit(`/context ${sessionFile(agent)}`);
	const saved = used();
	expect(saved).toBeDefined();
	await agent.session.prompt("third ".repeat(8_000));
	await host.settle();
	expect(used()).toBe(saved);
});

it("reads a saved session in which no model has answered", async () => {
	const { harness, json } = await root();
	const file = join(fixture.root, "asked.jsonl");
	const entry = {
		type: "message",
		id: "a",
		parentId: null,
		timestamp: new Date(1).toISOString(),
		message: user("Hi."),
	};
	writeFileSync(file, `{"type":"session","version":3,"id":"s"}\n${JSON.stringify(entry)}\n`);
	// Without a type and a description, too.
	harness.sessionManager.appendCustomEntry("subagents:record", { id: "bare", sessionFile: file });
	const report = await json("bare --json");
	expect(report).toMatchObject({ source: "session", used: 1 });
	for (const key of ["model", "window", "compaction"]) expect(report).not.toHaveProperty(key);
});

it("keeps a limited number of last reports, and none that a newer session of the same file has replaced", () => {
	fixture = new ScenarioFixture();
	const read = (used: number) => () => ({ used }) as ContextReport;
	const [first, second] = [read(1), read(2)];
	shareAgent("/x/same", first);
	shareAgent("/x/same", second);
	endAgent("/x/same", first);
	expect(agentReport("/x/same")?.used).toBe(2);
	endAgent("/x/same", second);
	for (let n = 1; n <= MAX_ENDED; n++) {
		expect(agentReport("/x/same")?.used).toBe(2);
		const next = read(n);
		shareAgent(`/x/${n}`, next);
		endAgent(`/x/${n}`, next);
	}
	expect(agentReport("/x/same")).toBeUndefined();
	expect(agentReport(`/x/${MAX_ENDED}`)?.used).toBe(MAX_ENDED);
});
