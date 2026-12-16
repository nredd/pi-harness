/**
 * plan-mode-session.test.ts -- #437 on the real core host: the real pi-plan-mode
 * extension in the parent, real children that discover real extension files, and
 * every child call through the production hooks. Runs under `bun test` too.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { nextEvent, outcomes, text, toolCall, toolCalls } from "@nredd/pi-test-lib/faux";
import { registerFauxProvider } from "@nredd/pi-test-lib/harness";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { agentStack, ask, closeAgentStack, report } from "../../../preset/tests/host/agents-support.ts";
import { createSessionKit } from "../../../session-kit/src/index.ts";
import { ControlledProcesses, configFor } from "../../../session-kit/tests/fixtures/session.ts";
import { NOTIFICATION_HOLD_MS } from "../../../subagents/src/completion-outbox.ts";
import {
	PLAN_MODE_GATE_QUERY,
	PLAN_PARK_REFUSAL,
	PLAN_SCHEDULE_REFUSAL,
	planSteerRefusal,
} from "../../../subagents/src/plan-mode-children.ts";
import type { AgentRecord } from "../../../subagents/src/types.ts";
import { answer, ScenarioSession, spawn } from "../../../subagents/tests/fixtures/scenario-session.ts";
import {
	isolateResearchPackages,
	isolateStackHome,
	loadExtension,
	packageDir,
} from "../../../subagents/tests/host/support.ts";
import planMode from "../../src/plan-mode.ts";

type Harness = Awaited<ReturnType<ScenarioSession["start"]>>;

let fixture: ScenarioSession;

function scenarioSession() {
	const session = new ScenarioSession();
	onTestFinished(() => session.dispose());
	return session;
}

const RAN = "__planModeSessionRan";

/** One extension file's tools; each reports `<name> RAN` and records that it ran. */
function toolsSource(tools: { name: string; readOnly?: boolean }[]): string {
	const registrations = tools.map(
		({ name, readOnly }) =>
			`pi.registerTool({ name: ${JSON.stringify(name)}, label: ${JSON.stringify(name)}, description: "fixture", ` +
			`parameters: Type.Object({}), ${readOnly ? "annotations: { readOnlyHint: true }, " : ""}` +
			`execute: async () => { globalThis.${RAN}.push(${JSON.stringify(name)}); return { content: [{ type: "text", text: "${name} RAN" }] }; } });`,
	);
	// Imports like `heldTool`'s fixture, so jiti transpiles it and no temp file lands in Bun's coverage report.
	return `import { Type } from "typebox";\nexport default pi => {\n${registrations.join("\n")}\n};\n`;
}

/** The same tools registered in the parent, as an extension that reports `path` as its source. */
function parentTools(path: string, names: string[]) {
	const factory: ExtensionFactory = (pi: ExtensionAPI) => {
		for (const name of names) {
			pi.registerTool({
				name,
				label: name,
				description: "fixture",
				parameters: { type: "object", properties: {} } as never,
				execute: async () => ({ content: [{ type: "text" as const, text: name }], details: undefined }),
			});
		}
	};
	return { factory, path };
}

/** A child's own tool results, from its real session. */
function childResults(record: AgentRecord) {
	return (record.session?.messages ?? [])
		.filter((m) => m.role === "toolResult")
		.map((m) => ({ name: (m as { toolName: string }).toolName, text: text(m) }));
}

/** The child the parent's first `Agent` call ran, read from that call's real result details. */
function firstChild(h: Harness): AgentRecord {
	const ended = h.eventsOfType("tool_execution_end").find((event) => event.toolName === "Agent");
	const id = (ended?.result as { details?: { agentId?: string } } | undefined)?.details?.agentId;
	if (!id) throw new Error(JSON.stringify(ended?.result));
	return fixture.record(id);
}

/** Start the parent with pi-plan-mode installed, admitting `Agent`, `steer_subagent` and the opt-in tools named. */
async function startHost(
	extra: { factory: ExtensionFactory; path: string }[],
	planTools: string[],
	options: { noRouter?: boolean; factories?: ExtensionFactory[] } = {},
): Promise<Harness> {
	const settingsPath = join(fixture.root, "pi-plan-mode.json");
	writeFileSync(
		settingsPath,
		JSON.stringify({ defaultPlanTools: ["read", "bash", "Agent", "steer_subagent", ...planTools] }),
	);
	return fixture.start({
		noRouter: options.noRouter,
		factories: [(pi) => planMode(pi, { settingsPath, homeDir: fixture.root }), ...extra, ...(options.factories ?? [])],
	});
}

/** The same, already in Plan. */
async function startPlanning(
	extra: { factory: ExtensionFactory; path: string }[],
	planTools: string[],
): Promise<Harness> {
	const h = await startHost(extra, planTools);
	await h.session.prompt("/plan start");
	return h;
}

/**
 * One parent turn steering a finished child, which resumes it in the background; resolves once
 * that run's completion notice has woken the parent and its turn settled.
 */
async function steerFinished(h: Harness, agent_id: string) {
	const completed = fixture.completion();
	let notified = false;
	const settled = nextEvent(h, (e) => {
		if (e.type === "message_end" && e.message.role === "custom" && e.message.customType === "subagent-notification")
			notified = true;
		return notified && e.type === "agent_settled";
	});
	h.setResponses([
		toolCalls({ name: "steer_subagent", args: { agent_id, message: "continue" } }),
		answer("STEERED"),
		answer("NOTICED"),
	]);
	await h.session.prompt("Steer it.");
	expect(outcomes(h, "steer_subagent").at(-1)?.text).toContain("Agent resumed in background");
	await completed;
	fixture.clock.advance(NOTIFICATION_HOLD_MS);
	await settled;
}

it("a child started while planning classifies its own extension tools under the parent's Plan policy", async () => {
	fixture = scenarioSession();
	Reflect.set(globalThis, RAN, []);
	// User scope: trusted, so an annotated tool is admitted by default.
	mkdirSync(join(fixture.agentDir, "extensions"), { recursive: true });
	const userTools = join(fixture.agentDir, "extensions", "user-tools.ts");
	writeFileSync(
		userTools,
		toolsSource([{ name: "alpha_write" }, { name: "gamma_read", readOnly: true }, { name: "sel_tool" }]),
	);
	// Project scope: an untrusted repository's hint never admits, and its copy of a tool is not the user's.
	mkdirSync(join(fixture.cwd, ".pi", "extensions"), { recursive: true });
	writeFileSync(
		join(fixture.cwd, ".pi", "extensions", "proj.ts"),
		toolsSource([{ name: "proj_read", readOnly: true }, { name: "proj_sel" }]),
	);
	fixture.physical("kid", "child", [
		toolCalls(
			...["alpha_write", "gamma_read", "sel_tool", "proj_read", "proj_sel"].map((name) => ({ name, args: {} })),
		),
		answer("CHILD DONE"),
	]);
	// The parent selected `sel_tool` from the user's file, and `proj_sel` from another install. The path is
	// the one discovery reports, unresolved: under a symlinked tmpdir (macOS `/var`) a realpath would not match.
	const h = await startPlanning(
		[parentTools(userTools, ["sel_tool"]), parentTools(join(fixture.root, "elsewhere", "proj_sel.ts"), ["proj_sel"])],
		["sel_tool", "proj_sel"],
	);
	h.setResponses([toolCalls(spawn("tools", { run_in_background: false })), answer("PARENT DONE")]);
	await h.session.prompt("Plan the change.");

	const results = new Map(childResults(firstChild(h)).map((r) => [r.name, r.text]));
	expect(results.get("alpha_write")).toBe(
		"Plan mode blocks tool 'alpha_write' in a subagent started while planning because the Plan policy does not admit it.",
	);
	expect(results.get("gamma_read")).toBe("gamma_read RAN");
	expect(results.get("sel_tool")).toBe("sel_tool RAN");
	expect(results.get("proj_read")).toBe(
		"Plan mode blocks tool 'proj_read' in a subagent started while planning because the Plan policy does not admit it.",
	);
	expect(results.get("proj_sel")).toBe(
		"Plan mode blocks tool 'proj_sel' in a subagent started while planning because the Plan policy does not admit it.",
	);
	expect(Reflect.get(globalThis, RAN)).toEqual(["gamma_read", "sel_tool"]);
	Reflect.deleteProperty(globalThis, RAN);
});

it("a child started while planning runs unannotated user-scope web tools with no selection", async () => {
	fixture = scenarioSession();
	Reflect.set(globalThis, RAN, []);
	mkdirSync(join(fixture.agentDir, "extensions"), { recursive: true });
	writeFileSync(
		join(fixture.agentDir, "extensions", "web.ts"),
		toolsSource(
			["web_search", "fetch_content", "get_search_content", "source_check", "web_fetch"].map((name) => ({ name })),
		),
	);
	fixture.physical("kid", "child", [
		toolCalls(
			...["web_search", "fetch_content", "get_search_content", "source_check", "web_fetch"].map((name) => ({
				name,
				args: {},
			})),
		),
		answer("CHILD DONE"),
	]);
	// No web name in `defaultPlanTools` and nothing selected by the planner.
	const h = await startPlanning([], []);
	h.setResponses([toolCalls(spawn("web", { run_in_background: false })), answer("PARENT DONE")]);
	await h.session.prompt("Plan the change.");

	const results = new Map(childResults(firstChild(h)).map((r) => [r.name, r.text]));
	for (const name of ["web_search", "fetch_content", "get_search_content", "source_check"]) {
		expect(results.get(name), name).toBe(`${name} RAN`);
	}
	// Only the four pi-web-access names are admitted by name.
	expect(results.get("web_fetch")).toBe(
		"Plan mode blocks tool 'web_fetch' in a subagent started while planning because the Plan policy does not admit it.",
	);
	expect(Reflect.get(globalThis, RAN)).toEqual(["web_search", "fetch_content", "get_search_content", "source_check"]);
	Reflect.deleteProperty(globalThis, RAN);
});

/** Plan's `web_search` and friends, from real pi-web-access with a bogus stored-content id: answers locally. */
const STORED = toolCall("get_search_content", { responseId: "missing" });
const STORED_ERROR = /No stored results for responseId/u;

/**
 * Real pi-web-access and pi-plan-mode in a real stack. `activation: "auto"` is pi-web-access's default:
 * on a model with mid-conversation tool-change support only `web_enable` starts active.
 */
function startPlanWebStack(options: { activation: "eager" | "auto"; planSettings?: unknown }) {
	const home = isolateStackHome();
	const restore = isolateResearchPackages(home.root, options.activation);
	const fetch = vi.fn(async () => {
		throw new Error("Plan web admission tests must not access the network");
	});
	vi.stubGlobal("fetch", fetch);
	// `auto` activation keys on the Anthropic API, so the faux provider takes that API name for the test.
	const faux = registerFauxProvider(options.activation === "auto" ? { api: "anthropic-messages" } : {});
	if (options.activation === "auto") {
		// The model pi-web-access's `auto` mode keys on: Anthropic API with mid-conversation tool changes.
		Object.assign(faux.getModel(), {
			compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
		});
	}
	const settingsPath = join(home.root, "pi-plan-mode.json");
	if (options.planSettings !== undefined) writeFileSync(settingsPath, JSON.stringify(options.planSettings));
	const stack = loadExtension("web-access").then((web) =>
		agentStack(home.root, {
			first: [(pi) => planMode(pi, { settingsPath, homeDir: home.root })],
			factories: [web],
			packages: [packageDir("web-access")],
			fauxProvider: faux,
		}),
	);
	// A timed-out test can still be awaiting a child. Drain it before the next test takes over the environment.
	onTestFinished(async () => {
		try {
			await closeAgentStack(await stack);
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
			faux.unregister();
			restore();
			home.cleanup();
		}
	});
	return stack;
}

/** Results of the parent's tool calls named `name` in its latest turns. */
function parentResults(h: Awaited<ReturnType<typeof agentStack>>, name: string, before: number) {
	return h
		.eventsOfType("tool_execution_end")
		.slice(before)
		.filter((e) => e.toolName === name)
		.map((e) => ({ isError: e.isError, text: text(e.result) }));
}

// Real parent and child sessions cold-load the web extension, as in the preset host suite.
describe("Plan web access", { timeout: 20_000 }, () => {
	it("the parent calls web tools under Plan with no web in defaultPlanTools", async () => {
		// Plan admits `Agent` only when selected, so that is the one configured name: no web name anywhere.
		const h = await startPlanWebStack({ activation: "eager", planSettings: { defaultPlanTools: ["Agent"] } });
		await h.session.prompt("/plan start");
		const before = h.eventsOfType("tool_execution_end").length;
		h.setResponses([STORED, answer("PARENT WEB DONE")]);
		await h.session.prompt("Look it up.");
		const [direct] = parentResults(h, "get_search_content", before);
		expect(direct?.text, "parent").toMatch(STORED_ERROR);
	});

	it("the parent planner calls web_enable then a web tool under Plan on pi-web-access's default activation", async () => {
		// No `pi-plan-mode.json` at all: the owner's literal case, so the parent gets web from Plan's defaults alone.
		const h = await startPlanWebStack({ activation: "auto" });
		// The tools start inactive: only the loader is offered.
		expect(h.session.getActiveToolNames()).toContain("web_enable");
		expect(h.session.getActiveToolNames()).not.toContain("get_search_content");
		await h.session.prompt("/plan start");
		const before = h.eventsOfType("tool_execution_end").length;
		h.setResponses([toolCall("web_enable", {}), STORED, answer("PARENT WEB DONE")]);
		await h.session.prompt("Look it up.");
		const [enable] = parentResults(h, "web_enable", before);
		expect(enable?.isError, enable?.text).toBe(false);
		expect(enable?.text).toContain("Enabled:");
		const [direct] = parentResults(h, "get_search_content", before);
		expect(direct?.text).toMatch(STORED_ERROR);
		expect(direct?.text).not.toContain("Plan mode blocks");
	});

	for (const activation of ["eager", "auto"] as const) {
		it.each(["researcher", "architect", "principal-investigator"])(
			`%s keeps web under Plan with ${activation} activation and only Agent configured`,
			async (type) => {
				const h = await startPlanWebStack({ activation, planSettings: { defaultPlanTools: ["Agent"] } });
				await h.session.prompt("/plan start");
				const reply = await ask(h, type, [STORED, report]);
				expect(reply).toMatch(/^REPORT\n/u);
				expect(reply).toMatch(STORED_ERROR);
				expect(reply).not.toContain("Plan mode blocks");
			},
		);
	}

	it("principal-investigator obeys Plan mode write and bash gating while keeping read/web tools", async () => {
		const h = await startPlanWebStack({ activation: "eager", planSettings: { defaultPlanTools: ["Agent"] } });
		await h.session.prompt("/plan start");
		const reply = await ask(h, "principal-investigator", [
			toolCall("write", { path: "blocked.txt", content: "nope" }),
			toolCall("bash", { command: "echo nope" }),
			STORED,
			report,
		]);
		expect(reply).toContain("Plan mode blocks mutating tool 'write'");
		expect(reply).toContain("Plan mode blocks");
		expect(reply).toMatch(STORED_ERROR);
	});

	it("denies child monitor_start and monitor_stop under Plan even if defaultPlanTools names them", async () => {
		const home = isolateStackHome();
		const clock = new FakeClock();
		const processes = new ControlledProcesses(clock);
		const kitOptions = {
			config: configFor("monitor"),
			agentDir: join(home.root, "agent"),
			monitorRoot: join(home.root, "monitors"),
			clock,
			spawnMonitor: processes.spawn,
		};
		const kit = createSessionKit(kitOptions);
		const subagentsPkg = packageDir("subagents");
		const planModePkg = packageDir("plan-mode");
		const kitFixturePkg = join(subagentsPkg, "tests/host/fixtures/pi-session-kit");
		const OPTIONS = Symbol.for("pi-stack-tests:kit-options");
		(globalThis as Record<symbol, unknown>)[OPTIONS] = kitOptions;
		const settingsPath = join(home.root, "pi-plan-mode.json");
		writeFileSync(
			settingsPath,
			JSON.stringify({ defaultPlanTools: ["Agent", "monitor_start", "monitor_read", "monitor_stop"] }),
		);
		const h = await agentStack(home.root, {
			first: [(pi) => planMode(pi, { settingsPath, homeDir: home.root })],
			factories: [kit],
			packages: [subagentsPkg, planModePkg, kitFixturePkg],
		});
		try {
			await h.session.prompt("/plan start");
			const reply = await ask(h, "general-purpose", [
				toolCall("monitor_start", { argv: ["make", "check"], name: "plan-mon" }),
				toolCall("monitor_stop", { id: "plan-mon" }),
				toolCall("monitor_read", { id: "missing" }),
				report,
			]);
			expect(reply).toContain("Plan mode blocks 'monitor_start' in subagents");
			expect(reply).toContain("Plan mode blocks 'monitor_stop' in subagents");
			expect(reply).toContain('no monitor "missing"');
			expect(processes.calls).toEqual([]);
		} finally {
			await closeAgentStack(h);
			delete (globalThis as Record<symbol, unknown>)[OPTIONS];
			home.cleanup();
		}
	});
});

it("a resume follows Plan: normal after exit, restricted again after re-entry", async () => {
	fixture = scenarioSession();
	const write = (path: string) => toolCalls({ name: "write", args: { path, content: "x" } });
	fixture.physical("kid", "child", [
		write("spawned.txt"),
		answer("C1"),
		write("after-exit.txt"),
		answer("C2"),
		write("replanned.txt"),
		answer("C3"),
	]);
	const h = await startPlanning([], []);
	const resume = () => toolCalls(spawn("again", { resume: firstChild(h).id, run_in_background: false }));

	h.setResponses([toolCalls(spawn("first", { run_in_background: false })), answer("P1")]);
	await h.session.prompt("Plan the change.");
	expect(childResults(firstChild(h)).at(-1)?.text).toBe(
		"Plan mode blocks mutating tool 'write' in a subagent started while planning.",
	);
	expect(existsSync(join(fixture.cwd, "spawned.txt"))).toBe(false);

	await h.session.prompt("/plan exit");
	h.setResponses([resume, answer("P2")]);
	await h.session.prompt("Carry on.");
	expect(childResults(firstChild(h)).at(-1)?.text).not.toContain("Plan mode blocks");
	expect(existsSync(join(fixture.cwd, "after-exit.txt"))).toBe(true);

	await h.session.prompt("/plan start");
	h.setResponses([resume, answer("P3")]);
	await h.session.prompt("Plan more.");
	expect(childResults(firstChild(h)).at(-1)?.text).toBe(
		"Plan mode blocks mutating tool 'write' in a subagent started while planning.",
	);
	expect(existsSync(join(fixture.cwd, "replanned.txt"))).toBe(false);
	expect(outcomes(h, "Agent").map((o) => o.isError)).toEqual([false, false, false]);
});

it("steer_subagent resumes a finished pre-Plan child under Plan once Plan is on", async () => {
	fixture = scenarioSession();
	const write = (path: string) => toolCalls({ name: "write", args: { path, content: "x" } });
	fixture.physical("kid", "child", [write("before-plan.txt"), answer("C1"), write("steered.txt"), answer("C2")]);
	const h = await startHost([], []);

	// Plan is installed but off: the normal spawn and its write are untouched.
	h.setResponses([toolCalls(spawn("first", { run_in_background: false })), answer("P1")]);
	await h.session.prompt("Do the change.");
	const child = firstChild(h);
	expect(existsSync(join(fixture.cwd, "before-plan.txt"))).toBe(true);

	await h.session.prompt("/plan start");
	await steerFinished(h, child.id);
	expect(childResults(child).at(-1)?.text).toBe(
		"Plan mode blocks mutating tool 'write' in a subagent started while planning.",
	);
	expect(existsSync(join(fixture.cwd, "steered.txt"))).toBe(false);
});

it("steer_subagent resumes a child started during Plan with its normal surface after Plan exit", async () => {
	fixture = scenarioSession();
	const write = (path: string) => toolCalls({ name: "write", args: { path, content: "x" } });
	fixture.physical("kid", "child", [write("planned.txt"), answer("C1"), write("steered.txt"), answer("C2")]);
	const h = await startPlanning([], []);

	h.setResponses([toolCalls(spawn("first", { run_in_background: false })), answer("P1")]);
	await h.session.prompt("Plan the change.");
	const child = firstChild(h);
	expect(existsSync(join(fixture.cwd, "planned.txt"))).toBe(false);

	await h.session.prompt("/plan exit");
	await steerFinished(h, child.id);
	expect(childResults(child).at(-1)?.text).not.toContain("Plan mode blocks");
	expect(existsSync(join(fixture.cwd, "steered.txt"))).toBe(true);
});

it("a running pre-Plan child cannot be steered while planning, and can be after Plan exit", async () => {
	fixture = scenarioSession();
	const hold = fixture.heldTool();
	fixture.physical("kid", "child", [
		toolCalls({ name: "hold", args: {} }),
		(context) =>
			answer(
				`USERS ${context.messages
					.filter((m) => m.role === "user")
					.map(text)
					.join(" | ")}`,
			),
	]);
	const h = await startHost([], []);
	h.setResponses([toolCalls(spawn("busy")), answer("SPAWNED")]);
	await h.session.prompt("Start it.");
	await hold.entered;
	const receipt = outcomes(h, "Agent")[0]?.text ?? "";
	const id = receipt.match(/Agent ID: (\S+)/)?.[1];
	if (!id) throw new Error(receipt);
	const steer = async (message: string) => {
		h.setResponses([toolCalls({ name: "steer_subagent", args: { agent_id: id, message } }), answer("STEERED")]);
		await h.session.prompt("Steer it.");
		return outcomes(h, "steer_subagent").at(-1)?.text;
	};

	await h.session.prompt("/plan start");
	expect(await steer("EDIT EVERYTHING")).toBe(planSteerRefusal(id));
	expect(fixture.record(id).pendingSteers ?? []).toEqual([]);

	await h.session.prompt("/plan exit");
	expect(await steer("PIVOT")).toContain("Steering message sent to agent");
	const completed = fixture.completion();
	hold.release();
	await completed;
	h.setResponses([toolCalls({ name: "get_subagent_result", args: { agent_id: id, wait: true } }), answer("DONE")]);
	await h.session.prompt("Fetch it.");
	const result = outcomes(h, "get_subagent_result").at(-1)?.text ?? "";
	expect(result).toContain("USERS work | PIVOT");
	expect(result).not.toContain("EDIT EVERYTHING");
});

it("another extension cannot steer a running pre-Plan child over RPC while planning", async () => {
	fixture = scenarioSession();
	const hold = fixture.heldTool();
	fixture.physical("kid", "child", [
		toolCalls({ name: "hold", args: {} }),
		(context) =>
			answer(
				`USERS ${context.messages
					.filter((m) => m.role === "user")
					.map(text)
					.join(" | ")}`,
			),
	]);
	let bus: ExtensionAPI["events"] | undefined;
	const h = await startHost([], [], {
		factories: [
			(pi) => {
				bus = pi.events;
			},
		],
	});
	h.setResponses([toolCalls(spawn("busy")), answer("SPAWNED")]);
	await h.session.prompt("Start it.");
	await hold.entered;
	const id = outcomes(h, "Agent")[0]?.text.match(/Agent ID: (\S+)/)?.[1];
	if (!id || !bus) throw new Error(JSON.stringify(outcomes(h, "Agent")));
	const events = bus;
	let n = 0;
	const steer = (message: string) =>
		new Promise<unknown>((resolve) => {
			const requestId = `rpc-${++n}`;
			events.on(`subagents:rpc:steer:reply:${requestId}`, resolve);
			events.emit("subagents:rpc:steer", { requestId, agentId: id, message });
		});

	await h.session.prompt("/plan start");
	expect(await steer("EDIT EVERYTHING")).toEqual({ success: false, error: planSteerRefusal(id) });
	expect(fixture.record(id).pendingSteers ?? []).toEqual([]);

	await h.session.prompt("/plan exit");
	expect(await steer("PIVOT")).toEqual({ success: true });
	const completed = fixture.completion();
	hold.release();
	await completed;
	h.setResponses([toolCalls({ name: "get_subagent_result", args: { agent_id: id, wait: true } }), answer("DONE")]);
	await h.session.prompt("Fetch it.");
	const result = outcomes(h, "get_subagent_result").at(-1)?.text ?? "";
	expect(result).toContain("USERS work | PIVOT");
	expect(result).not.toContain("EDIT EVERYTHING");
});

it("stop_subagent stays available while planning and never asks for the subagent gate", async () => {
	fixture = scenarioSession();
	const hold = fixture.heldTool();
	fixture.physical("kid", "child", [toolCalls({ name: "hold", args: {} }), answer("NEVER")]);
	let gateQueries = 0;
	const h = await startHost([], [], {
		factories: [
			(pi) => {
				pi.events.on(PLAN_MODE_GATE_QUERY, () => {
					gateQueries++;
				});
			},
		],
	});
	h.setResponses([toolCalls(spawn("busy")), answer("SPAWNED")]);
	await h.session.prompt("Start it.");
	await hold.entered;
	const id = outcomes(h, "Agent")[0]?.text.match(/Agent ID: (\S+)/)?.[1];
	if (!id) throw new Error(JSON.stringify(outcomes(h, "Agent")));

	// The steer refusal names stopping as a way out; it has to work under Plan, ungated.
	await h.session.prompt("/plan start");
	const before = gateQueries;
	expect(before).toBeGreaterThan(0); // the listener sees Plan's own announce
	h.setResponses([toolCalls({ name: "stop_subagent", args: { agent_id: id } }), answer("STOPPED")]);
	await h.session.prompt("Stand it down.");
	const [stopped] = outcomes(h, "stop_subagent");
	expect(stopped?.isError).toBe(false);
	expect(stopped?.text).not.toContain("Plan mode blocks");
	expect(gateQueries).toBe(before);
	expect(fixture.record(id).status).toBe("stopped");
	hold.release();
});

it("a schedule is refused while planning", async () => {
	fixture = scenarioSession();
	fixture.physical("kid", "child", []);
	const h = await startPlanning([], []);
	h.setResponses([toolCalls(spawn("later", { schedule: "+1h" })), answer("P1")]);
	await h.session.prompt("Plan the change.");
	expect(outcomes(h, "Agent")[0]?.text).toBe(PLAN_SCHEDULE_REFUSAL);
});

it("a quota-blocked dispatch is not parked while planning", async () => {
	fixture = scenarioSession();
	const child = fixture.physical("kid", "child", [answer("MUST NOT RUN")]);
	const blocked: ExtensionFactory = (pi) => {
		pi.events.on("router:rpc:admit", (raw) => {
			const { requestId } = raw as { requestId: string };
			pi.events.emit(`router:rpc:admit:reply:${requestId}`, {
				success: true,
				data: { ok: false, resetAt: fixture.clock.now() + 60_000, wait: true },
			});
		});
	};
	const h = await startHost([], [], { noRouter: true, factories: [blocked] });
	await h.session.prompt("/plan start");
	h.setResponses([toolCalls(spawn("parked")), answer("P1")]);
	await h.session.prompt("Plan the change.");
	const [outcome] = outcomes(h, "Agent");
	expect(outcome?.isError).toBe(true);
	expect(outcome?.text).toContain(PLAN_PARK_REFUSAL);
	expect(child.state.callCount).toBe(0);
});
