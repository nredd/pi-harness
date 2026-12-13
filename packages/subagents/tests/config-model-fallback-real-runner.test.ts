/**
 * config-model-fallback-real-runner.test.ts -- the REAL `runAgent` (real pi
 * session construction, faux provider, real `selectModel`, real
 * manager) for spawns that name no model: cross-extension RPC, a direct
 * @mention, and a scheduled job without a stored model. An UNAVAILABLE
 * `agentModels` override must be honored and disclosed on each, even over a
 * definition `model:` that resolves. Nothing here replaces model selection, so
 * bypassing the shared selector's configured precedence fails these tests.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.ts";
import { getDefaultMaxTurns, setDefaultMaxTurns } from "../src/agent-runner.ts";
import { registerAgents } from "../src/agent-types.ts";
import { loadCustomAgents } from "../src/custom-agents.ts";
import { modelFallbackNote, setAgentModels } from "../src/model-resolver.ts";
import { SubagentScheduler } from "../src/schedule.ts";
import { ScheduleStore } from "../src/schedule-store.ts";
import { bootPi, flush, startSession, textOf } from "./fixtures/boot-extension.ts";
import { fauxModelBackend } from "./fixtures/faux-model-backend.ts";
import { writeFauxModels } from "./fixtures/faux-models-json.ts";
import subagentsExtension from "./fixtures/home-extension.ts";
import { registerFauxProvider } from "./fixtures/pi-ai.ts";

vi.setConfig({ testTimeout: 30_000 });

let cwd: string;
let faux: ReturnType<typeof registerFauxProvider>;
let saved: { cwd: string; agentDir?: string };

/** A registry like the e2e one: only the faux model exists, so any other input is unavailable. */
function ctxFor(model: any, extra: Record<string, unknown> = {}) {
	return {
		hasUI: false,
		mode: "tui",
		cwd,
		model,
		ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn(), addAutocompleteProvider: vi.fn() },
		isProjectTrusted: () => true,
		getSystemPrompt: () => "PARENT",
		sessionManager: { getSessionId: () => "s1", getBranch: () => [] },
		modelRegistry: {
			find: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
			getAll: () => [model],
			getAvailable: () => [model],
			hasConfiguredAuth: () => true,
			getRegisteredProviderConfig: () => undefined,
			getRegisteredNativeProvider: () => undefined,
			getProviderAuthStatus: () => ({ source: "stored" }),
			isUsingOAuth: () => false,
			getApiKeyAndHeaders: async () => ({ apiKey: "faux", headers: {} }),
			registerProvider: () => {},
			unregisterProvider: () => {},
		},
		...extra,
	} as any;
}

const parentRef = () => `${faux.getModel().provider}/${faux.getModel().id}`;
const note = (inputs: string) => `Note: configured ${inputs} not resolve; running on parent model ${parentRef()}.`;
const NOTE = () => note('model "claude-haiku-4-5" did');

function writeScout(model: string): void {
	const dir = join(cwd, ".pi", "agents");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "scout.md"), `---\ndescription: scout\ntools: read\nmodel: ${model}\n---\nscout.\n`);
}

beforeEach(({ onTestFinished }) => {
	saved = { cwd: process.cwd(), agentDir: process.env.PI_CODING_AGENT_DIR };
	cwd = makeTestTempDir("config-model-real-", onTestFinished);
	process.chdir(cwd);
	process.env.PI_CODING_AGENT_DIR = join(cwd, "agent-dir");
	faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
	writeFauxModels([faux]);
});

afterEach(() => {
	setAgentModels(undefined);
	faux.unregister();
	delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
	process.chdir(saved.cwd);
	if (saved.agentDir == null) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = saved.agentDir;
	registerAgents(new Map());
});

async function bootWithBus() {
	const handlers = new Map<string, Array<(data: any) => void>>();
	const bus = {
		on: (event: string, handler: (data: any) => void) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			return () => {};
		},
		emit: (event: string, data: unknown) => {
			for (const h of handlers.get(event) ?? []) h(data);
		},
	};
	const booted = bootPi();
	booted.pi.events = bus;
	subagentsExtension(booted.pi);
	const c = ctxFor(faux.getModel());
	await startSession(booted.lifecycle, true, { model: c.model, modelRegistry: c.modelRegistry });
	return { ...booted, bus };
}

const manager = () => (globalThis as any)[Symbol.for("pi-subagents:manager")];

describe("real runAgent honors and discloses an unavailable agentModels override", () => {
	it("cross-extension RPC", async () => {
		writeScout(parentRef());
		const { bus, lifecycle } = await bootWithBus();
		setAgentModels({ scout: "claude-haiku-4-5" });

		const reply = new Promise<any>((resolve) => bus.on("subagents:rpc:spawn:reply:r1", resolve));
		bus.emit("subagents:rpc:spawn", { requestId: "r1", type: "scout", prompt: "go", options: { description: "rpc" } });
		const id = (await reply).data.id;

		await vi.waitFor(() => expect(manager().getRecord(id).modelFallback).toBeDefined());
		expect(modelFallbackNote(manager().getRecord(id).modelFallback)).toBe(NOTE());
		await lifecycle.get("session_shutdown")?.({} as any, ctxFor(faux.getModel()));
	});

	it("cross-extension RPC with `model: null` (inherit) still selects the configured model and discloses", async () => {
		writeScout(parentRef());
		const { bus, lifecycle } = await bootWithBus();
		setAgentModels({ scout: "claude-haiku-4-5" });

		const reply = new Promise<any>((resolve) => bus.on("subagents:rpc:spawn:reply:r1", resolve));
		bus.emit("subagents:rpc:spawn", {
			requestId: "r1",
			type: "scout",
			prompt: "go",
			options: { description: "rpc", model: null },
		});
		const id = (await reply).data.id;

		await vi.waitFor(() => expect(manager().getRecord(id).modelFallback).toBeDefined());
		expect(modelFallbackNote(manager().getRecord(id).modelFallback)).toBe(NOTE());
		await lifecycle.get("session_shutdown")?.({} as any, ctxFor(faux.getModel()));
	});

	it("direct @mention", async () => {
		writeScout(parentRef());
		mkdirSync(join(cwd, "agent-dir"), { recursive: true });
		writeFileSync(join(cwd, "agent-dir", "subagents.json"), JSON.stringify({ agentMentions: "direct" }));
		const { tools, lifecycle } = await bootWithBus();
		setAgentModels({ scout: "claude-haiku-4-5" });

		await lifecycle.get("input")?.(
			{ type: "input", text: "@scout look around", source: "interactive" } as any,
			ctxFor(faux.getModel()),
		);
		await flush();

		await vi.waitFor(async () => {
			const fetched = await tools
				.get("get_subagent_result")
				.execute("tc", { agent_id: "scout" }, undefined, undefined, ctxFor(faux.getModel()));
			expect(textOf(fetched)).toContain(NOTE());
		});
		await lifecycle.get("session_shutdown")?.({} as any, ctxFor(faux.getModel()));
	});

	describe("scheduler job without a stored model", () => {
		const delay = 1_000;
		let tmp: string;
		let transcript: string;
		let clock: FakeClock;
		let scheduler: SubagentScheduler;
		let mgr: AgentManager;

		beforeEach(({ onTestFinished }) => {
			tmp = makeTestTempDir("config-model-real-sched-", onTestFinished);
			clock = new FakeClock();
			scheduler = new SubagentScheduler({ clock });
			transcript = join(tmp, "job.output");
			mgr = new AgentManager(undefined, undefined, (record) => {
				// The bare scheduler fixture doesn't attach an output file like the tool does.
				writeFileSync(transcript, "");
				record.outputFile = transcript;
			});
		});

		afterEach(() => {
			scheduler.stop();
		});

		function schedule(requestedModel?: string, maxTurns?: number) {
			registerAgents(loadCustomAgents(cwd, false, { projectTrusted: true }));
			const pi = {
				events: { emit: vi.fn(), on: vi.fn(() => vi.fn()) },
				exec: async () => ({ code: 1, stdout: "", stderr: "" }),
			} as any;
			const model = faux.getModel();
			const { modelRegistry, modelRuntime } = fauxModelBackend(model);
			scheduler.start(
				pi,
				ctxFor(model, { modelRegistry: { ...modelRegistry, runtime: modelRuntime } }),
				mgr,
				new ScheduleStore(join(tmp, "s.json")),
			);
			// Keep the one-shot in the future until the store write and timer arming finish.
			scheduler.addJob({
				name: "job",
				description: "job",
				schedule: new Date(clock.now() + delay).toISOString(),
				subagent_type: "scout",
				prompt: "go",
				...(requestedModel ? { model: requestedModel } : {}),
				...(maxTurns === undefined ? {} : { max_turns: maxTurns }),
			});
		}

		it("honors the override over a resolving definition model", async () => {
			writeScout(parentRef());
			setAgentModels({ scout: "claude-haiku-4-5" });

			schedule();
			clock.advance(delay);

			const agents = mgr.listAgents();
			expect(agents).toHaveLength(1);
			// The agent is registered at dispatch, but the notice is written at session startup.
			await vi.waitFor(
				() => {
					const notices = readFileSync(transcript, "utf8")
						.split("\n")
						.filter(Boolean)
						.map((line) => JSON.parse(line))
						.filter((entry) => entry.type === "model-fallback");
					expect(notices).toEqual([expect.objectContaining({ agentId: agents[0]!.id, note: NOTE() })]);
				},
				{ timeout: 15_000 },
			);
			// Let the scheduler persist completion before the temp store is removed.
			await vi.waitFor(() => expect(scheduler.list()[0]!.runCount).toBe(1), { timeout: 10_000 });
		});

		it.each([
			{ maxTurns: undefined, status: "steered" },
			{ maxTurns: 0, status: "completed" },
		])("fires a scheduled run with max_turns=$maxTurns and finishes $status", async ({ maxTurns, status }) => {
			writeScout(parentRef());
			faux.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("wrapped up")]);
			const previous = getDefaultMaxTurns();
			try {
				setDefaultMaxTurns(10);
				schedule(undefined, maxTurns);
				setDefaultMaxTurns(1);
				clock.advance(delay);

				await vi.waitFor(() => expect(scheduler.list()[0]!.runCount).toBe(1), { timeout: 10_000 });
				expect(mgr.listAgents().map((agent) => ({ status: agent.status, error: agent.error }))).toEqual([
					expect.objectContaining({ status }),
				]);
				expect(scheduler.list()[0]!.lastStatus).toBe("success");
			} finally {
				setDefaultMaxTurns(previous);
			}
		});

		it("refuses the explicit stored input rather than trying a failing override after it", () => {
			writeScout(parentRef());
			setAgentModels({ scout: "claude-haiku-4-5" });

			schedule("claude-opus-4-6");
			clock.advance(delay);

			expect(mgr.listAgents()).toEqual([]);
			expect(scheduler.list()[0]!.lastStatus).toBe("error");
		});
	});
});
