/** Real manager/runner with scripted providers and an auto-acknowledging admission RPC boundary. */
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FauxProviderRegistration } from "@earendil-works/pi-ai/compat";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { initTheme, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { toolCalls } from "@nredd/pi-test-lib/faux";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.ts";
import { getAgentConfig } from "../src/agent-types.ts";
import { createSubagentsExtension } from "../src/index.ts";
import type { AgentRecord } from "../src/types.ts";
import { isWorktreeIsolationEnabled, setWorktreeIsolationEnabled } from "../src/worktree.ts";
import { type BootedPi, bootPi, ctx, type Hermetic, hermeticDir, startSession } from "./fixtures/boot-extension.ts";
import { installChildFauxRuntime } from "./fixtures/child-faux-runtime.ts";
import { answer } from "./fixtures/scenario-session.ts";

let env: Hermetic;
let boot: BootedPi;
let context: ReturnType<typeof ctx>;
let provider: FauxProviderRegistration;
let restoreChildRuntime: () => void;
let clock: FakeClock;
let selections: (string | undefined)[];
let inputs: (string | undefined)[];
const notify = vi.fn();
const confirm = vi.fn();
const definition = "---\ndescription: Generated audit\ntools: read\n---\nKeep inputs private.\n";
function target() {
	return join(env.dir, ".pi", "agents", "generated.md");
}
async function command() {
	await boot.commands.get("agents").handler("", context);
}

beforeEach(async () => {
	env = hermeticDir({
		settings: {
			outputTranscript: false,
			rememberAgents: false,
			disableDefaultAgents: false,
			schedulingEnabled: false,
			workflowsEnabled: false,
			fleetView: true,
			worktreeIsolation: true,
		},
	});
	provider = registerFauxProvider({ provider: "index-generation", models: [{ id: "writer" }] });
	restoreChildRuntime = installChildFauxRuntime(provider);
	const model = provider.getModel();
	const runtime = await ModelRuntime.create({
		authPath: join(env.dir, "auth.json"),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const registry = new ModelRegistry(runtime);
	registry.registerProvider(model.provider, {
		baseUrl: model.baseUrl,
		api: provider.api,
		apiKey: "faux",
		models: provider.models,
	});
	selections = ["Create new agent", "Project", "Generate with Claude (recommended)"];
	inputs = ["Audit private configuration", "generated"];
	notify.mockReset();
	confirm.mockReset();
	confirm.mockResolvedValue(false);
	boot = bootPi();
	const events = new EventEmitter();
	boot.pi.events = {
		emit: vi.fn((event: string, value: unknown) => events.emit(event, value)),
		on: (event: string, handler: (value: unknown) => void) => {
			events.on(event, handler);
			return () => events.off(event, handler);
		},
	};
	events.on("router:rpc:admit", ({ requestId }: { requestId: string }) => {
		events.emit(`router:rpc:admit:reply:${requestId}`, { success: true, data: { ok: true } });
	});
	clock = new FakeClock();
	createSubagentsExtension({ clock })(boot.pi);
	context = ctx({
		cwd: env.dir,
		model: registry.find(model.provider, model.id),
		modelRegistry: registry,
		isProjectTrusted: () => true,
		ui: {
			...ctx().ui,
			notify,
			confirm,
			select: vi.fn(async (_title: string, choices: string[]) => {
				const next = selections.shift();
				if (next === "Running agents") return choices.find((choice) => choice.startsWith("Running agents ("));
				return next === "first" ? choices[0] : next;
			}),
			input: vi.fn(async () => inputs.shift()),
		},
	});
	await startSession(boot.lifecycle, true, context);
});
afterEach(async () => {
	await boot.lifecycle.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, context);
	restoreChildRuntime();
	provider.unregister();
	env.restore();
});

describe("menu conversation viewer", () => {
	it("persists markdown from the fleet entry point and records disclosure changes", async () => {
		initTheme("dark");
		const listeners = new Set<(data: string) => unknown>();
		context.hasUI = true;
		context.ui.onTerminalInput = vi.fn((handler) => {
			listeners.add(handler);
			return () => {
				listeners.delete(handler);
			};
		});
		context.ui.getEditorText = vi.fn(() => "");
		// Intentionally bind the same session after attaching its UI; no agents exist yet.
		// Rebinding must not duplicate listeners, and shutdown must release them and timers.
		await startSession(boot.lifecycle, true, context);
		const listenerCount = listeners.size;
		expect(listenerCount).toBeGreaterThan(0);
		await startSession(boot.lifecycle, true, context);
		expect(listeners.size).toBe(listenerCount);
		provider.setResponses([answer("Private fleet answer.")]);
		const result = await boot.tools.get("Agent").execute(
			"fleet-viewer",
			{
				subagent_type: "general-purpose",
				description: "Private fleet child",
				prompt: "Work",
				run_in_background: false,
			},
			undefined,
			undefined,
			context,
		);
		const rendered = deferred<string>();
		context.ui.custom = vi.fn(async (factory) => {
			const component = await factory(
				{ terminal: { rows: 30, columns: 120 }, requestRender: vi.fn() } as never,
				{ fg: (_color: string, text: string) => text, bold: (text: string) => text } as never,
				undefined as never,
				() => {},
			);
			const content = component.render(120).join("\n");
			expect(component.handleInput).toBeTypeOf("function");
			expect(component.dispose).toBeTypeOf("function");
			component.handleInput("m");
			component.handleInput("q");
			component.dispose();
			rendered.resolve(content);
			return undefined;
		});
		const input = (key: string) => {
			for (const listener of listeners) listener(key);
		};
		input("\u001b[97;6u"); // Ctrl+Shift+A toggles the actual fleet disclosure.
		clock.advance(1000);
		input("\u001b[B");
		input("\u001b[B");
		input("\r");
		expect(await rendered.promise).toContain("Private fleet answer.");
		expect(JSON.parse(readFileSync(join(env.dir, ".pi", "subagents.json"), "utf8")).viewerMarkdown).toBe("all");
		expect(boot.pi.appendEntry).toHaveBeenCalledWith("subagents:fleet-state", expect.objectContaining({ version: 1 }));
		const output = await boot.tools
			.get("get_subagent_result")
			.execute("fleet-read", { agent_id: result.details.agentId, verbose: true }, undefined, undefined, context);
		expect(output.content[0].text).toContain("Private fleet answer.");
		await boot.lifecycle.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" }, context);
		expect(listeners.size).toBe(0);
		expect(clock.pending).toBe(0);
	});

	it.each(["steer", "stop", "background"] as const)(
		"routes the running viewer's %s action to its actual child",
		async (action) => {
			const entered = deferred();
			const release = deferred();
			provider.setResponses([
				async () => {
					entered.resolve();
					await release.promise;
					return answer("Original answer.");
				},
				answer("Redirected answer."),
			]);
			const registry = Reflect.get(globalThis, Symbol.for("pi-subagents:manager")) as {
				hasRunning(): boolean;
				waitForAll(): Promise<void>;
				getRecord(id: string): AgentRecord | undefined;
			};
			const pending = boot.tools.get("Agent").execute(
				"running-viewer",
				{
					subagent_type: "general-purpose",
					description: "Interactive private child",
					prompt: "Begin private work",
					run_in_background: action !== "background",
				},
				undefined,
				undefined,
				context,
			);
			// steer/stop spawn in the background and settle immediately; the background
			// action starts foreground and remains pending until the viewer handles b.
			const initial = action === "background" ? undefined : await pending;
			await entered.promise;
			try {
				expect(registry.hasRunning()).toBe(true);
				context.ui.custom = vi.fn(async (factory, options) => {
					const component = await factory(
						{ terminal: { rows: 30, columns: 120 }, requestRender: vi.fn() } as never,
						{ fg: (_color: string, text: string) => text, bold: (text: string) => text } as never,
						undefined as never,
						() => {},
					);
					expect(options?.overlayOptions?.()).toBeDefined();
					expect(component.render(120).join("\n")).toContain("Interactive private child");
					expect(component.handleInput).toBeTypeOf("function");
					expect(component.dispose).toBeTypeOf("function");
					if (action === "steer") {
						component.handleInput("\r");
						component.handleInput("Prioritize privacy");
						component.handleInput("\r");
					} else if (action === "stop") {
						component.handleInput("x");
						component.handleInput("x");
					} else component.handleInput("b");
					component.handleInput("q");
					component.dispose();
					return undefined;
				});
				selections = ["Running agents", "first", undefined, undefined];
				await command();
				if (action === "stop") expect(notify).toHaveBeenCalledWith('Stopped "Interactive private child".', "info");
				if (action === "background") expect(notify).toHaveBeenCalledWith(expect.stringContaining("background"), "info");
				release.resolve();
				const result = initial ?? (await pending);
				const id = result.details.agentId as string;
				await registry.waitForAll();
				expect(registry.hasRunning()).toBe(false);
				const output = await boot.tools
					.get("get_subagent_result")
					.execute("read-viewer", { agent_id: id, verbose: true }, undefined, undefined, context);
				if (action === "steer") {
					expect(output.content[0].text).toContain("Prioritize privacy");
					expect(output.content[0].text).toContain("Redirected answer.");
				}
				if (action === "stop") expect(registry.getRecord(id)?.status).toBe("stopped");
				else expect(output.content[0].text).toContain("Original answer.");
			} finally {
				release.resolve();
				await pending;
				await registry.waitForAll();
			}
		},
	);

	describe("running agent picker edges", () => {
		async function startHeldChild() {
			const entered = deferred();
			const release = deferred();
			provider.setResponses([
				async () => {
					entered.resolve();
					await release.promise;
					return answer("Held answer.");
				},
			]);
			const registry = Reflect.get(globalThis, Symbol.for("pi-subagents:manager")) as {
				waitForAll(): Promise<void>;
				getRecord(id: string): AgentRecord | undefined;
			};
			const started = await boot.tools.get("Agent").execute(
				"held",
				{
					subagent_type: "general-purpose",
					description: "Held private child",
					prompt: "Begin",
					run_in_background: true,
				},
				undefined,
				undefined,
				context,
			);
			await entered.promise;
			const finish = async () => {
				release.resolve();
				await registry.waitForAll();
			};
			return { id: started.details.agentId as string, registry, finish };
		}

		it("says there is no session to open for a running agent that has none", async () => {
			const { id, registry, finish } = await startHeldChild();
			try {
				registry.getRecord(id)!.session = undefined;
				selections = ["Running agents", "first", undefined, undefined];
				await command();
				expect(notify).toHaveBeenCalledWith("Agent is expired — no session available.", "info");
			} finally {
				await finish();
			}
		});
	});

	it.each([true, false])(
		"offers the isolation field to the generator only when worktrees are on (%s)",
		async (enabled) => {
			const previous = isWorktreeIsolationEnabled();
			setWorktreeIsolationEnabled(enabled);
			const prompts: string[] = [];
			const spawnAndWait = vi
				.spyOn(AgentManager.prototype, "spawnAndWait")
				.mockImplementation(async (_pi, _ctx, _type, prompt) => {
					prompts.push(prompt);
					return { id: "generator", record: { status: "completed" } as AgentRecord };
				});
			try {
				await command();
			} finally {
				setWorktreeIsolationEnabled(previous);
				spawnAndWait.mockRestore();
			}
			expect(prompts).toHaveLength(1);
			expect(prompts[0]!.includes('isolation: <"worktree"')).toBe(enabled);
		},
	);

	it.each([false, true])("cycles and persists markdown with real write failure=%s", async (fail) => {
		provider.setResponses([answer("**Private completed answer**")]);
		await boot.tools.get("Agent").execute(
			"viewer-call",
			{
				subagent_type: "general-purpose",
				description: "Private viewer",
				prompt: "Return a private answer",
				run_in_background: false,
			},
			undefined,
			undefined,
			context,
		);
		const settings = join(env.dir, ".pi", "subagents.json");
		if (fail) {
			rmSync(settings);
			mkdirSync(settings);
		}
		notify.mockClear();
		const rendered: string[] = [];
		context.ui.custom = vi.fn(async (factory) => {
			const viewer = factory(
				{ terminal: { rows: 30, columns: 120 }, requestRender: vi.fn() } as never,
				{ fg: (_color: string, text: string) => text, bold: (text: string) => text } as never,
				undefined as never,
				() => {},
			);
			const component = await viewer;
			rendered.push(...component.render(120));
			expect(component.handleInput).toBeTypeOf("function");
			expect(component.dispose).toBeTypeOf("function");
			component.handleInput("m");
			rendered.push(...component.render(120));
			component.handleInput("q");
			component.dispose();
			return undefined;
		});
		selections = ["Running agents", "first", undefined, undefined];
		await command();
		expect(rendered.join("\n")).toContain("Private completed answer");
		expect(boot.pi.events.emit).toHaveBeenCalledWith("subagents:settings_changed", {
			settings: expect.objectContaining({ viewerMarkdown: "all" }),
			persisted: !fail,
		});
		if (fail)
			expect(notify).toHaveBeenLastCalledWith(
				"Viewer markdown set to all (session only; failed to persist)",
				"warning",
			);
		else {
			expect(JSON.parse(readFileSync(settings, "utf8")).viewerMarkdown).toBe("all");
			expect(notify).not.toHaveBeenCalled();
		}
	});
});

describe("generation wizard", () => {
	it("creates and reloads a real Markdown file through the child write tool", async () => {
		provider.setResponses([
			toolCalls({ name: "write", args: { path: target(), content: definition } }),
			answer("Written."),
		]);
		await command();
		expect(readFileSync(target(), "utf8")).toBe(definition);
		expect(getAgentConfig("generated")?.description).toBe("Generated audit");
		expect(notify).toHaveBeenLastCalledWith(`Created ${target()}`, "info");
	});
	it("reports a completed child that did not write its requested file", async () => {
		provider.setResponses([answer("No file written.")]);
		await command();
		expect(existsSync(target())).toBe(false);
		expect(getAgentConfig("generated")).toBeUndefined();
		expect(notify).toHaveBeenLastCalledWith(
			"Agent generation completed but file was not created. Check the agent output.",
			"warning",
		);
	});
	it("reports the child provider failure without claiming creation", async () => {
		provider.setResponses([answer([], { stopReason: "error", errorMessage: "fixture generation denied" })]);
		await command();
		expect(existsSync(target())).toBe(false);
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Generation failed:"), "warning");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("fixture generation denied"), "warning");
	});
	it.each(["description", "name"])("cancels at %s before provider work", async (stage) => {
		inputs = stage === "description" ? [undefined] : ["Audit private configuration", undefined];
		await command();
		expect(existsSync(target())).toBe(false);
		expect(notify).not.toHaveBeenCalled();
		expect(boot.pi.events.emit).not.toHaveBeenCalledWith("subagents:created", expect.anything());
	});
	it.each([false, true])("honors overwrite confirmation %s", async (overwrite) => {
		mkdirSync(join(target(), ".."), { recursive: true });
		const old = definition.replace("Generated audit", "Original audit");
		writeFileSync(target(), old);
		confirm.mockResolvedValue(overwrite);
		provider.setResponses([
			toolCalls({ name: "write", args: { path: target(), content: definition } }),
			answer("Written."),
		]);
		await command();
		expect(confirm).toHaveBeenCalledWith("Overwrite", `${target()} already exists. Overwrite?`);
		expect(readFileSync(target(), "utf8")).toBe(overwrite ? definition : old);
		if (!overwrite) expect(notify).not.toHaveBeenCalled();
	});
});
