/** Tier requests traverse the real Pi registry, router extension, child sessions and schedule store. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type ExtensionAPI,
	type ExtensionFactory,
	ModelRegistry,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { toolCalls } from "@nredd/pi-test-lib/faux";
import { createTestUiContext, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GoalStack, outcomes, tool } from "../../../session-kit/tests/host/goal-support.ts";
import type { ChainEntry } from "../../../subscription-router/src/config.ts";
import { automaticProfiles } from "../../../subscription-router/src/families.ts";
import { createSubscriptionRouter, type SubscriptionRouterOptions } from "../../../subscription-router/src/index.ts";
import { Router } from "../../../subscription-router/src/router.ts";
import { CONSUMER_COLLECTORS, optedIn } from "../../../subscription-router/tests/fixtures/consumer-collectors.ts";
import { measure } from "../../../subscription-router/tests/fixtures/measured.ts";
import { realClock } from "../../src/clock.ts";
import { DEFAULT_AGENTS } from "../../src/default-agents.ts";
import { explainModel } from "../../src/model-explanation.ts";
import { setAgentModels } from "../../src/model-resolver.ts";
import { admitModelSelection, selectModel } from "../../src/model-selection.ts";
import { setModelTiers, type TierDisclosure, tierThinking } from "../../src/model-tiers.ts";
import { hasFallback } from "../../src/ui/fallback-flag.ts";

const CHAIN: [ChainEntry, ChainEntry] = [
	{ provider: "tier-haiku", id: "haiku" },
	{ provider: "tier-luna", id: "luna", thinking: "high" },
];
const ref = (index: 0 | 1) => `${CHAIN[index]?.provider}/${CHAIN[index]?.id}`;

describe("model-tier/router stack", { timeout: 20_000 }, () => {
	let stack: GoalStack;
	afterEach(async () => {
		vi.restoreAllMocks();
		await stack?.cleanup();
		delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-harness:tier-router")];
	});

	function configure(members = ["router/cheap"], overrides: Record<string, unknown> = {}): void {
		const dir = join(stack.home.root, "agent");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "settings.json"),
			JSON.stringify({
				extensions: [
					fileURLToPath(new URL("../../../subscription-router/tests/host/fixtures/tier-router.ts", import.meta.url)),
				],
			}),
		);
		writeFileSync(
			join(dir, "subagents.json"),
			JSON.stringify({
				fleetView: false,
				rememberAgents: true,
				modelTiers: { cheap: members },
				modelResolution: { onUnmapped: "error", onUnavailable: "error" },
				agentModels: { "*": "@cheap" },
				...overrides,
			}),
		);
	}

	/** Exercise the real tier policy with the two local fixture providers. */
	function router(
		policy: "wait" | "fail" = "wait",
		id: "cheap" | "frontier" | "constructor" = "cheap",
	): ExtensionFactory {
		const profile = automaticProfiles([]).find((entry) => entry.id === (id === "constructor" ? "cheap" : id));
		if (!profile) throw new Error(`Missing automatic ${id} profile`);
		const options: SubscriptionRouterOptions = {
			config: {
				ok: true,
				profiles: [
					{
						...profile,
						id,
						chain: CHAIN,
						exhaustion: { policy },
					},
					{ id: "default", name: "Default must never run", strategy: "ordered", chain: [CHAIN[0]] },
					{ id: "deep", name: "Deep must never run", strategy: "ordered", chain: [CHAIN[1]] },
				],
			},
			usage: stack.usage,
			tracker: stack.tracker,
			now: () => stack.clock.now(),
		};
		(globalThis as Record<symbol, unknown>)[Symbol.for("pi-harness:tier-router")] = options;
		return createSubscriptionRouter(options);
	}

	/** The public manager registry, not a replacement manager or admission mock. */
	function manager() {
		const entry = (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:manager")];
		if (!entry) throw new Error("Missing real subagent manager");
		return entry as {
			waitForAll(): Promise<void>;
			getRecord(id: string):
				| {
						id: string;
						modelTier?: TierDisclosure;
						previousModelTier?: TierDisclosure;
						outputFile?: string;
						sessionFile?: string;
				  }
				| undefined;
		};
	}

	it.each(["automatic", "explicit"])(
		"admits a restricted child against current quota after a cold %s preview",
		async (kind) => {
			stack = await GoalStack.create();
			configure([], {
				modelTiers: {},
				modelResolution: { routerTiers: true, onUnmapped: "error", onUnavailable: "error" },
			});
			const chain: ChainEntry[] = [
				{ provider: "anthropic", id: "claude-haiku-99" },
				{ provider: "openai-codex", id: "gpt-99-luna", thinking: "high" },
			];
			stack.registerPhysical(chain);
			const extension = createSubscriptionRouter({
				config:
					kind === "automatic"
						? { ok: true, profiles: [], auto: true, tierCollectors: { cheap: CONSUMER_COLLECTORS } }
						: { ok: true, profiles: [optedIn({ id: "cheap", name: "Custom", strategy: "balanced", chain })] },
				usage: stack.usage,
				tracker: stack.tracker,
				now: () => stack.clock.now(),
			});
			let events!: ExtensionAPI["events"];
			const h = await stack.start([
				extension,
				await stack.subagents(),
				(pi) => {
					events = pi.events;
				},
			]);
			const registry = new ModelRegistry(h.session.modelRuntime);
			const selection = selectModel({
				agentType: "Explore",
				paramModel: "@cheap",
				parentModel: undefined,
				registry,
				cwd: stack.home.root,
			});
			if (typeof selection === "string") throw Error(selection);
			expect(selection.model?.provider).toBe("anthropic");
			stack.usage.set("anthropic", 30);
			stack.usage.set("openai-codex", 90);
			const closing = stack.usage.snapshots.get("openai-codex")!.windows[0]!;
			closing.durationMs = 7 * 24 * 60 * 60 * 1000;
			expect(await admitModelSelection(selection, registry, events)).toBeUndefined();
			expect(selection.tier).toMatchObject({ kind: "static", member: "openai-codex/gpt-99-luna" });
			expect(selection.model?.provider).toBe("openai-codex");
			expect(tierThinking(selection.tierBinding, selection.model!)).toBe(kind === "explicit" ? "high" : undefined);
		},
	);

	it.each(["routed", "static"] as const)(
		"built-in Explore resolves @cheap visibly under explicit error policies: %s",
		async (kind) => {
			stack = await GoalStack.create();
			expect(DEFAULT_AGENTS.get("Explore")?.model).toBe("@cheap");
			configure(kind === "static" ? [ref(0)] : undefined, { agentModels: {} });
			const physical = stack.registerPhysical(CHAIN);
			const h = await stack.start([await stack.subagents(), router()], { useModelRuntimeStream: true });
			const explanation = explainModel({
				agentType: "Explore",
				definitionModel: DEFAULT_AGENTS.get("Explore")?.model,
				parentModel: h.session.model,
				registry: new ModelRegistry(h.session.modelRuntime),
				cwd: stack.home.root,
			});
			expect(explanation.source).toBe("definition");
			expect(explanation.outcome).toBe("resolved");
			if (explanation.outcome === "resolved")
				expect(explanation.selected).toBe(kind === "routed" ? "router/cheap" : ref(0));
			expect(explanation.text).toContain("Answering model: unknown");
			expect(physical.map((p) => p.state.callCount)).toEqual([0, 0]);
			physical[0]?.setResponses([fauxAssistantMessage("EXPLORE CHEAP ANSWER")]);
			h.setResponses([
				tool("Agent", {
					subagent_type: "Explore",
					description: "built-in cheap",
					prompt: "answer",
					run_in_background: false,
				}),
				fauxAssistantMessage("DRIVER DONE"),
			]);
			await h.session.prompt("explore");
			const result = outcomes(h, "Agent")[0];
			expect(result?.isError).toBe(false);
			expect(result?.text).toContain(`Model: @cheap -> ${ref(0)}`);
			if (kind === "routed") {
				// Explore deliberately disables extensions, so its child cannot register this virtual route.
				expect(result?.text).toContain("child does not inherit parent routes");
				expect(physical.map((p) => p.state.callCount)).toEqual([0, 0]);
			} else {
				expect(result?.text).toContain("(static");
				expect(result?.text).toContain("EXPLORE CHEAP ANSWER");
				expect(physical.map((p) => p.state.callCount)).toEqual([1, 0]);
			}
		},
	);

	it.each(["bound", "portable", "literal"] as const)(
		"pins parallel children in the owning stock Pi session (%s)",
		async (kind) => {
			stack = await GoalStack.create();
			const commits = vi.spyOn(Router.prototype, "commit");
			configure(undefined, {
				modelTiers: kind === "bound" ? { cheap: ["router/cheap"] } : {},
				modelResolution: { routerTiers: true, onUnmapped: "error", onUnavailable: "error" },
			});
			const physical = stack.registerPhysical(CHAIN, 0, true);
			const start = async (sessionManager?: SessionManager) =>
				stack.start([await stack.subagents(), router()], { sessionManager, useModelRuntimeStream: true });
			const owned = await start(SessionManager.create(stack.home.root, stack.home.root));
			const child = {
				name: "Agent",
				args: {
					subagent_type: "general-purpose",
					description: "pin proof",
					prompt: "answer",
					...(kind === "literal" ? { model: "router/cheap" } : {}),
					run_in_background: false,
				},
			};
			await owned.session.prompt(`/router pin cheap ${ref(1)}`);
			await owned.session.prompt("/router status");
			expect(stack.notifications.some((notice) => notice.includes(`Pinned tier @cheap -> ${ref(1)}: eligible`))).toBe(
				true,
			);
			await owned.session.prompt("/router explain cheap --json");
			expect(stack.notifications.some((notice) => notice.includes("subagentPin") && notice.includes(ref(1)))).toBe(
				true,
			);
			expect(commits).not.toHaveBeenCalled();
			physical[1]?.setResponses(
				["PINNED ONE", "PINNED TWO"].map((text) => (_context, options) => {
					expect(options?.reasoning).toBe("high");
					return fauxAssistantMessage(text);
				}),
			);
			owned.setResponses([toolCalls(child, child), fauxAssistantMessage("DONE")]);
			await owned.session.prompt("launch two children");
			const replies = outcomes(owned, "Agent").map(({ text }) => text);
			expect(replies).toHaveLength(2);
			expect(replies).toEqual(
				expect.arrayContaining([expect.stringContaining("PINNED ONE"), expect.stringContaining("PINNED TWO")]),
			);
			expect(physical.map((provider) => provider.state.callCount)).toEqual([0, 2]);
			expect(commits).toHaveBeenCalledTimes(2);
			commits.mockRestore();

			const file = owned.session.sessionManager.getSessionFile();
			if (!file) throw new Error("Pin proof session did not persist");
			const resumed = await start(SessionManager.open(file));
			const independent = await start();
			const fork = await start(SessionManager.forkFrom(file, stack.home.root, stack.home.root));
			for (const unpinned of [independent, fork]) {
				physical[0]?.setResponses([fauxAssistantMessage("UNPINNED")]);
				unpinned.setResponses([toolCalls(child), fauxAssistantMessage("DONE")]);
				await unpinned.session.prompt("launch without a pin");
				expect(outcomes(unpinned, "Agent").at(-1)?.text).toContain("UNPINNED");
			}
			stack.usage.set(CHAIN[1].provider, 100);
			resumed.setResponses([toolCalls(child), fauxAssistantMessage("DONE")]);
			await resumed.session.prompt("try the blocked pin");
			const refused = outcomes(resumed, "Agent").at(-1)?.text;
			expect(refused).toContain(`Pinned tier @cheap -> ${ref(1)}`);
			expect(refused).toContain("exhausted");
			expect(physical.map((provider) => provider.state.callCount)).toEqual([2, 2]);
			await resumed.session.prompt("/router unpin cheap");
			physical[0]?.setResponses([fauxAssistantMessage("UNPINNED AGAIN")]);
			resumed.setResponses([toolCalls(child), fauxAssistantMessage("DONE")]);
			await resumed.session.prompt("try after removing the pin");
			expect(outcomes(resumed, "Agent").at(-1)?.text).toContain("UNPINNED AGAIN");
		},
	);

	it("names a provider refusal without substituting and leaves direct router turns unpinned", async () => {
		stack = await GoalStack.create();
		configure();
		const physical = stack.registerPhysical(CHAIN);
		const h = await stack.start([await stack.subagents(), router()], { useModelRuntimeStream: true });
		await h.session.prompt(`/router pin cheap ${ref(1)}`);
		physical[0]?.setResponses([fauxAssistantMessage("DIRECT")]);
		const virtual = h.session.modelRuntime.getModel("router", "cheap");
		if (!virtual || !h.session.model) throw new Error("Expected both parent models");
		const parent = h.session.model;
		await h.session.setModel(virtual);
		await h.session.prompt("call the router directly");
		expect(physical.map((provider) => provider.state.callCount)).toEqual([1, 0]);
		await h.session.setModel(parent);
		physical[1]?.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "Model access denied" })]);
		h.setResponses([
			tool("Agent", {
				subagent_type: "general-purpose",
				description: "refusal",
				prompt: "answer",
				run_in_background: false,
			}),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("dispatch the pin");
		expect(outcomes(h, "Agent").at(-1)?.text).toContain(`Pinned tier @cheap -> ${ref(1)}: Model access denied`);
		expect(physical.map((provider) => provider.state.callCount)).toEqual([1, 1]);
	});

	it.each(["cheap", "constructor"] as const)("refuses a resumed pin for the removed profile %s", async (tier) => {
		stack = await GoalStack.create();
		configure([], {
			modelTiers: {},
			modelResolution: { routerTiers: true, onUnavailable: "inherit", onUnmapped: "inherit" },
		});
		const physical = stack.registerPhysical(CHAIN);
		const sessionManager = SessionManager.create(stack.home.root, stack.home.root);
		const owned = await stack.start([await stack.subagents(), router("wait", tier)], { sessionManager });
		await owned.session.prompt(`/router pin ${tier} ${ref(1)}`);
		owned.setResponses([fauxAssistantMessage("saved")]);
		await owned.session.prompt("persist the pin");
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		const resumed = await stack.start([await stack.subagents(), router("wait", "frontier")], {
			sessionManager: SessionManager.open(file),
			useModelRuntimeStream: true,
		});
		const refusal = `Pinned tier @${tier} -> ${ref(1)}: not in the available chain.`;
		for (const command of ["/router status", `/router explain ${tier} --json`]) {
			stack.notifications.length = 0;
			await resumed.session.prompt(command);
			expect(stack.notifications.join("\n")).toContain(refusal);
		}
		for (const model of [`@${tier}`, `router/${tier}`]) {
			resumed.setResponses([
				tool("Agent", { subagent_type: "general-purpose", description: "stale pin", prompt: "answer", model }),
				fauxAssistantMessage("done"),
			]);
			await resumed.session.prompt(`dispatch ${model}`);
			expect(outcomes(resumed, "Agent").at(-1)?.text).toContain(refusal);
		}
		expect(physical.map((provider) => provider.state.callCount)).toEqual([0, 0]);
	});

	it("keeps an unpinned literal RPC dispatch out of preflight admission", async () => {
		stack = await GoalStack.create();
		configure();
		const physical = stack.registerPhysical(CHAIN);
		let events!: ExtensionAPI["events"];
		const admit = vi.fn((raw: unknown) => {
			const { requestId } = raw as { requestId: string };
			events.emit(`router:rpc:admit:reply:${requestId}`, { success: true, data: { ok: false, wait: false } });
		});
		await stack.start(
			[
				await stack.subagents(),
				(pi) => {
					events = pi.events;
					events.on("router:rpc:admit", admit);
				},
				router(),
			],
			{ useModelRuntimeStream: true },
		);
		physical[0]?.setResponses([fauxAssistantMessage("UNPINNED ANSWER")]);
		const requestId = "unpinned-literal";
		const reply = new Promise<unknown>((resolve) => events.on(`subagents:rpc:spawn:reply:${requestId}`, resolve));
		events.emit("subagents:rpc:spawn", {
			requestId,
			type: "general-purpose",
			prompt: "answer",
			options: { model: "router/cheap" },
		});
		expect(await reply).toMatchObject({ success: true });
		await manager().waitForAll();
		expect(admit).not.toHaveBeenCalled();
		expect(physical.map((provider) => provider.state.callCount)).toEqual([1, 0]);
	});

	it("refuses an acknowledged pin if its quota refresh outlasts admission", async () => {
		stack = await GoalStack.create();
		configure();
		const physical = stack.registerPhysical(CHAIN);
		measure(CHAIN[1].provider);
		const h = await stack.start(
			[
				await stack.subagents(),
				(pi) => {
					// Stall the real router refresh while using the fresh dispatch's short deadline.
					pi.events.on("router:rpc:admit", (raw) => {
						(raw as { refresh?: boolean }).refresh = true;
					});
				},
				router(),
			],
			{ useModelRuntimeStream: true },
		);
		await h.session.prompt(`/router pin cheap ${ref(1)}`);
		const originalGet = stack.usage.get.bind(stack.usage);
		const gate = deferred();
		const entered = deferred();
		const refresh = vi.spyOn(stack.usage, "get").mockImplementation(async (ctx, provider, options) => {
			if (provider === CHAIN[1].provider) {
				entered.resolve();
				await gate.promise;
			}
			return originalGet(ctx, provider, options);
		});
		vi.spyOn(realClock, "setTimeout").mockImplementation(stack.clock.setTimeout.bind(stack.clock));
		h.setResponses([
			tool("Agent", {
				subagent_type: "general-purpose",
				description: "timeout",
				prompt: "answer",
				model: "router/cheap",
				run_in_background: false,
			}),
			fauxAssistantMessage("done"),
		]);
		try {
			const pending = h.session.prompt("dispatch the pinned tier");
			await Promise.race([entered.promise, pending]);
			stack.clock.advance(100);
			await pending;
		} finally {
			gate.resolve();
		}
		expect(refresh.mock.calls.map(([, provider]) => provider)).toContain(CHAIN[1].provider);
		expect(outcomes(h, "Agent").at(-1)?.text).toContain(`Pinned tier @cheap -> ${ref(1)}: admission timed out.`);
		expect(physical.map((provider) => provider.state.callCount)).toEqual([0, 0]);
	});

	it("inherits an unmapped built-in Explore tier visibly on a fresh install", async () => {
		stack = await GoalStack.create();
		const completed: { id: string }[] = [];
		const h = await stack.start(
			[
				await stack.subagents(),
				router(),
				(api) => {
					api.events.on("subagents:completed", (event) => completed.push(event as { id: string }));
				},
			],
			{ useModelRuntimeStream: true },
		);
		h.setResponses([
			tool("Agent", {
				subagent_type: "Explore",
				description: "fresh-install Explore",
				prompt: "answer",
				run_in_background: false,
			}),
			fauxAssistantMessage("PARENT INHERITED"),
			fauxAssistantMessage("DRIVER DONE"),
		]);
		await h.session.prompt("explore");
		const result = outcomes(h, "Agent")[0];
		expect(result?.isError).toBe(false);
		expect(result?.text).toContain("Note: model tier @cheap is unmapped; inheriting the parent model.");
		expect(result?.text).toContain("PARENT INHERITED");
		const completedId = completed[0]?.id;
		if (!completedId) throw new Error("Fresh-install Explore did not complete");
		const record = manager().getRecord(completedId);
		if (!record) throw new Error("Fresh-install Explore record missing");
		expect(record.modelTier).toEqual({ kind: "unmapped", tier: "cheap" });
		expect(hasFallback(record)).toBe(true);
	});

	it("inherits a static cheap tier with no credentials", async () => {
		stack = await GoalStack.create();
		configure(["no-tier-credentials/a", "no-tier-credentials/b"], {
			agentModels: {},
			modelResolution: { onUnavailable: "inherit", onUnmapped: "error" },
		});
		const completed: { id: string }[] = [];
		const h = await stack.start(
			[
				await stack.subagents(),
				router(),
				(api) => {
					api.events.on("subagents:completed", (event) => completed.push(event as { id: string }));
				},
			],
			{ useModelRuntimeStream: true },
		);
		h.setResponses([
			tool("Agent", {
				subagent_type: "Explore",
				description: "credentialless static cheap",
				prompt: "answer",
				run_in_background: false,
			}),
			fauxAssistantMessage("PARENT INHERITED"),
			fauxAssistantMessage("DRIVER DONE"),
		]);
		await h.session.prompt("explore");
		const result = outcomes(h, "Agent")[0];
		expect(result?.isError).toBe(false);
		expect(result?.text).toContain("Note: model tier @cheap is unavailable; inheriting the parent model.");
		expect(result?.text).toContain("PARENT INHERITED");
		const completedId = completed[0]?.id;
		if (!completedId) throw new Error("Credentialless Explore did not complete");
		const record = manager().getRecord(completedId);
		if (!record) throw new Error("Credentialless Explore record missing");
		expect(record.modelTier).toEqual({
			kind: "unavailable",
			tier: "cheap",
			tried: ["no-tier-credentials/a", "no-tier-credentials/b"],
		});
		expect(hasFallback(record)).toBe(true);
	});

	it.each(["Agent", "nested", "RPC", "mention"] as const)(
		"real-router %s honors wildcard and definition tiers",
		async (path) => {
			stack = await GoalStack.create();
			configure(undefined, {
				modelTiers: { cheap: ["router/cheap"], defined: ["router/cheap"] },
				agentModels: { "*": "@cheap", delegator: ref(0) },
				agentMentions: "direct",
			});
			const agents = join(stack.home.root, "agent/agents");
			mkdirSync(agents, { recursive: true });
			writeFileSync(
				join(agents, "scout.md"),
				"---\ndescription: Tier scout\nmodel: '@defined'\ntools: read\n---\nAnswer.",
			);
			for (const source of ["wildcard", "definition"])
				writeFileSync(
					join(agents, `scout-${source}.md`),
					"---\ndescription: Tier scout\nmodel: '@defined'\ntools: read\n---\nAnswer.",
				);
			writeFileSync(
				join(agents, "delegator.md"),
				"---\ndescription: Delegator\nallowed_subagents: scout\ntools: read\n---\nDelegate.",
			);
			const physical = stack.registerPhysical(CHAIN);
			stack.usage.set(CHAIN[0]?.provider, 100);
			let pi!: ExtensionAPI;
			const admissions: string[] = [];
			const usages: unknown[] = [];
			const h = await stack.start(
				[
					await stack.subagents(),
					router(),
					(api) => {
						pi = api;
						api.events.on("router:rpc:admit", (raw) => admissions.push((raw as { model: string }).model));
						api.events.on("subagents:usage", (raw) => usages.push(raw));
					},
				],
				{ useModelRuntimeStream: true },
			);
			h.session.extensionRunner.setUIContext(
				createTestUiContext({ notify: (text) => stack.notifications.push(text) }),
				"tui",
			);
			for (const source of ["wildcard", "definition"] as const) {
				setAgentModels(source === "wildcard" ? { "*": "@cheap", delegator: ref(1) } : { delegator: ref(1) });
				physical[1]?.setResponses(
					path === "nested"
						? [
								tool("Agent", { subagent_type: "scout", description: "nested tier", prompt: "answer" }),
								fauxAssistantMessage("NESTED TIER ANSWER"),
								fauxAssistantMessage("DELEGATOR DONE"),
							]
						: [fauxAssistantMessage("TIER ANSWER")],
				);
				const before = usages.length;
				if (path === "RPC") {
					const requestId = `tier-${source}`;
					const reply = new Promise<unknown>((resolve) =>
						pi.events.on(`subagents:rpc:spawn:reply:${requestId}`, resolve),
					);
					pi.events.emit("subagents:rpc:spawn", { requestId, type: "scout", prompt: "answer" });
					expect(await reply).toMatchObject({ success: true });
					await manager().waitForAll();
				} else if (path === "mention") {
					// Fresh handle per iteration: the second dispatch must select the definition, not resume the first.
					const name = `scout-${source}`;
					expect(await h.session.extensionRunner.emitInput(`@${name} answer`, undefined, "interactive")).toMatchObject({
						action: "handled",
					});
					await manager().waitForAll();
				} else {
					h.setResponses([
						tool("Agent", {
							subagent_type: path === "nested" ? "delegator" : "scout",
							description: "parity tier",
							prompt: "answer",
							run_in_background: false,
						}),
						fauxAssistantMessage("DRIVER DONE"),
					]);
					await h.session.prompt("dispatch");
				}
				expect(usages.slice(before)).toContainEqual(
					expect.objectContaining({
						model: ref(1),
						modelTier: expect.objectContaining({
							kind: "routed",
							tier: source === "wildcard" ? "cheap" : "defined",
							profile: "router/cheap",
							admitted: ref(1),
							answered: ref(1),
						}),
					}),
				);
			}
			expect(admissions.filter((model) => model.startsWith("router/"))).toEqual(["router/cheap", "router/cheap"]);
			expect(physical[0]?.state.callCount).toBe(0);
			expect(physical[1]?.state.callCount).toBe(path === "nested" ? 6 : 2);
		},
	);

	it("runs the original admitted selection even if bindings change before runner construction", async () => {
		stack = await GoalStack.create();
		configure([ref(0), ref(1)]);
		const physical = stack.registerPhysical(CHAIN);
		stack.usage.set(CHAIN[0]?.provider, 100);
		const admissions: string[] = [];
		const h = await stack.start(
			[
				await stack.subagents(),
				router(),
				(pi) => {
					pi.events.on("router:rpc:admit", (raw) => admissions.push((raw as { model: string }).model));
					pi.events.on("subagents:started", () => {
						setModelTiers({ cheap: [ref(0)] }, {});
						setAgentModels({ "*": ref(0) });
					});
				},
			],
			{ useModelRuntimeStream: true },
		);
		physical[1]?.setResponses([fauxAssistantMessage("ADMITTED MEMBER ANSWER")]);
		h.setResponses([
			tool("Agent", {
				subagent_type: "general-purpose",
				description: "one admission",
				prompt: "answer",
				run_in_background: false,
			}),
			fauxAssistantMessage("DRIVER DONE"),
		]);
		await h.session.prompt("dispatch");
		expect(admissions).toEqual([ref(0), ref(1)]);
		expect(physical.map((p) => p.state.callCount)).toEqual([0, 1]);
		expect(outcomes(h, "Agent")[0]?.text).toContain(`Model: @cheap -> ${ref(1)} (static)`);
		expect(outcomes(h, "Agent")[0]?.text).toContain("ADMITTED MEMBER ANSWER");
	});

	it.each(["changed", "live"] as const)("real-router continuation discloses its actual outcome: %s", async (change) => {
		stack = await GoalStack.create();
		configure(undefined, { agentMentions: "direct" });
		const physical = stack.registerPhysical(CHAIN);
		const started: unknown[] = [];
		const completed: { id: string; modelTier?: unknown; modelNote?: string }[] = [];
		const admissions: string[] = [];
		const h = await stack.start(
			[
				await stack.subagents(),
				router(),
				(api) => {
					api.events.on("subagents:started", (raw) => started.push(raw));
					api.events.on("subagents:completed", (raw) => completed.push(raw as (typeof completed)[number]));
					api.events.on("router:rpc:admit", (raw) => admissions.push((raw as { model: string }).model));
				},
			],
			{ useModelRuntimeStream: true },
		);
		physical[0]?.setResponses([fauxAssistantMessage("ORIGINAL")]);
		h.setResponses([
			tool("Agent", {
				subagent_type: "general-purpose",
				description: "continuation",
				prompt: "answer",
				run_in_background: false,
			}),
			fauxAssistantMessage("DRIVER DONE"),
		]);
		await h.session.prompt("dispatch");
		const first = completed[0];
		if (!first) throw new Error("Original tier did not complete");
		const original = manager().getRecord(first.id);
		if (!original) throw new Error("Original tier record missing");
		const previous = original.modelTier;
		expect(previous).toMatchObject({ kind: "routed", profile: "router/cheap", admitted: ref(0) });
		if (change !== "live") {
			stack.clock.advance(11 * 60_000);
			expect(manager().getRecord(original.id)).toBeUndefined();
		}
		setModelTiers({ cheap: [ref(1)] }, { onUnavailable: "inherit", onUnmapped: "inherit" });
		h.session.extensionRunner.setUIContext(
			createTestUiContext({ notify: (text) => stack.notifications.push(text) }),
			"tui",
		);
		physical[1]?.setResponses([fauxAssistantMessage("CONTINUED")]);
		physical[0]?.setResponses([fauxAssistantMessage("LIVE CONTINUED")]);
		h.setResponses([fauxAssistantMessage("PARENT INHERITED")]);
		await h.session.extensionRunner.emitInput("@general-purpose continue", undefined, "interactive");
		await manager().waitForAll();
		const latest = completed.at(-1);
		if (!latest) throw new Error("Continuation did not complete");
		const record = manager().getRecord(latest.id);
		if (!record) throw new Error("Continuation record missing");
		if (change === "live") {
			expect(record.id).toBe(original.id);
			expect(record.modelTier).toMatchObject({ kind: "routed", admitted: ref(0) });
			expect(admissions).toEqual(["router/cheap"]);
		} else {
			expect(record.previousModelTier).toEqual(previous);
			expect(record.modelTier).toMatchObject({ kind: "static", tier: "cheap" });
			expect(latest.modelTier).toEqual(record.modelTier);
			expect(started.at(-1)).toMatchObject({ modelTier: expect.objectContaining({ kind: "static" }) });
			expect(latest.modelNote).toContain(`Model: @cheap -> ${ref(1)} (static)`);
			expect(admissions).toEqual(["router/cheap", ref(1)]);
		}
		// Result, durable history and transcript must agree with the actual continuation.
		h.setResponses([tool("get_subagent_result", { agent_id: latest.id }), fauxAssistantMessage("DRIVER DONE")]);
		await h.session.prompt("read the actual result");
		expect(outcomes(h, "get_subagent_result").at(-1)?.text).toContain(latest.modelNote);
		if (record.outputFile) expect(readFileSync(record.outputFile, "utf8")).toContain(JSON.stringify(record.modelTier));
		else {
			if (!record.sessionFile) throw new Error("Continuation session was not persisted");
			expect(readFileSync(record.sessionFile, "utf8")).toContain(change === "live" ? "LIVE CONTINUED" : "CONTINUED");
		}
		const history = h.session.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "subagents:record");
		expect(JSON.stringify(history.at(-1))).toContain(JSON.stringify(record.modelTier));
	});

	it.each([false, true])(
		"labels the admitted model before the first answer, blocked first member=%s",
		async (blocked) => {
			stack = await GoalStack.create();
			configure();
			const physical = stack.registerPhysical(CHAIN);
			if (blocked) stack.usage.set(CHAIN[0]?.provider, 100);
			const started: unknown[] = [];
			const completed: unknown[] = [];
			const h = await stack.start(
				[
					await stack.subagents(),
					router(),
					(pi) => {
						pi.events.on("subagents:started", (event) => started.push(event));
						pi.events.on("subagents:completed", (event) => completed.push(event));
					},
				],
				{ useModelRuntimeStream: true },
			);
			for (const provider of physical) provider.setResponses([fauxAssistantMessage("TIER ANSWER")]);
			h.setResponses([
				tool("Agent", {
					subagent_type: "general-purpose",
					description: "tier label",
					prompt: "answer",
					model: "@cheap",
					run_in_background: false,
				}),
				fauxAssistantMessage("DRIVER DONE"),
			]);
			await h.session.prompt("run the tier");
			const chosen = ref(blocked ? 1 : 0);
			const note = `Model: @cheap -> ${chosen} via router/cheap`;
			expect(started).toMatchObject([
				{
					modelTier: {
						kind: "routed",
						tier: "cheap",
						profile: "router/cheap",
						admitted: chosen,
						model: { provider: "router", id: "cheap", api: "pi-virtual" },
					},
					modelNote: note,
				},
			]);
			expect(completed).toMatchObject([{ modelNote: note, modelTier: { tier: "cheap", profile: "router/cheap" } }]);
			expect(outcomes(h, "Agent")[0]?.text).toContain(note);
			expect(physical.map((provider) => provider.state.callCount)).toEqual(blocked ? [0, 1] : [1, 0]);
		},
	);

	it("admits each exact static member through the real router and discloses a quota skip", async () => {
		stack = await GoalStack.create();
		configure([ref(0), ref(1)]);
		const physical = stack.registerPhysical(CHAIN);
		stack.usage.set(CHAIN[0]?.provider, 100);
		const h = await stack.start([await stack.subagents(), router()], { useModelRuntimeStream: true });
		physical[1]?.setResponses([fauxAssistantMessage("STATIC TIER ANSWER")]);
		h.setResponses([
			tool("Agent", {
				subagent_type: "general-purpose",
				description: "static tier",
				prompt: "answer",
				model: "@cheap",
				run_in_background: false,
			}),
			fauxAssistantMessage("DRIVER DONE"),
		]);
		await h.session.prompt("run the tier");
		expect(outcomes(h, "Agent")[0]?.text).toContain(`Model: @cheap -> ${ref(1)} (static); skipped ${ref(0)}: quota`);
		expect(physical.map((provider) => provider.state.callCount)).toEqual([0, 1]);
	});

	it("discloses the retained tier member after a retry", async () => {
		stack = await GoalStack.create();
		configure();
		// A retryable error remains on its failed member (cuts R2-R6, #1715).
		// The child reads its retry settings from the agent directory; a zero delay keeps native timers out of the run.
		writeFileSync(
			join(stack.home.root, "agent", "settings.json"),
			JSON.stringify({
				extensions: [
					fileURLToPath(new URL("../../../subscription-router/tests/host/fixtures/tier-router.ts", import.meta.url)),
				],
				retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 },
			}),
		);
		const physical = stack.registerPhysical(CHAIN);
		const h = await stack.start([await stack.subagents(), router()], { useModelRuntimeStream: true });
		physical[0]?.setResponses([
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "429 Too Many Requests: rate_limit_error",
				timestamp: stack.clock.now(),
			}),
			fauxAssistantMessage("RECOVERED INSIDE TIER"),
		]);
		physical[1]?.setResponses([fauxAssistantMessage("UNEXPECTED SWITCH")]);
		h.setResponses([
			tool("Agent", {
				subagent_type: "general-purpose",
				description: "tier switch",
				prompt: "answer",
				model: "@cheap",
				run_in_background: false,
			}),
			fauxAssistantMessage("DRIVER DONE"),
		]);
		await h.session.prompt("run the tier");
		const result = outcomes(h, "Agent")[0];
		expect(result?.text).toContain(`Model: @cheap -> ${ref(0)} via router/cheap`);
		expect(result?.text).toContain("RECOVERED INSIDE TIER");
		expect(physical.map((provider) => provider.state.callCount)).toEqual([2, 0]);
	});

	it("never borrows router/default when exhausted", async () => {
		stack = await GoalStack.create();
		configure();
		const physical = stack.registerPhysical(CHAIN, 100);
		const jobs: { type: string; job?: { model?: string; quotaParked?: boolean } }[] = [];
		const admissions: string[] = [];
		let complete!: () => void;
		const finished = new Promise<void>((resolve) => {
			complete = resolve;
		});
		const h = await stack.start(
			[
				await stack.subagents(),
				router("wait"),
				(pi) => {
					pi.events.on("subagents:scheduled", (event) => {
						jobs.push(event as (typeof jobs)[number]);
						if ((event as { type: string }).type === "error") complete();
					});
					pi.events.on("subagents:completed", () => complete());
					pi.events.on("router:rpc:admit", (raw) => admissions.push((raw as { model: string }).model));
				},
			],
			{ useModelRuntimeStream: true },
		);
		physical[1]?.setResponses([fauxAssistantMessage("ANSWER AFTER RESET")]);
		h.setResponses([
			tool("Agent", {
				subagent_type: "general-purpose",
				description: "park tier",
				prompt: "answer",
				model: "@cheap",
				run_in_background: true,
			}),
			fauxAssistantMessage("DRIVER DONE"),
		]);
		await h.session.prompt("run the tier");
		const result = outcomes(h, "Agent")[0];
		expect(result?.isError).toBe(false);
		expect(result?.text).toContain("router/cheap is exhausted");
		expect(result?.text).not.toContain("router/default");
		expect(admissions).toEqual(["router/cheap"]);
		expect(physical.map((provider) => provider.state.callCount)).toEqual([0, 0]);
		expect(jobs).toMatchObject([{ type: "added", job: { model: "@cheap", quotaParked: true } }]);
		// A fresh resolve at fire time sees changed quota, instead of replaying the admitted model.
		stack.clock.advance(3_659_000);
		stack.usage.set(CHAIN[0]?.provider, 100);
		stack.usage.set(CHAIN[1]?.provider, 0);
		h.setResponses([fauxAssistantMessage("NOTICED COMPLETION")]);
		stack.clock.advance(1000);
		await finished;
		expect(admissions).toEqual(["router/cheap", "router/cheap"]);
		expect(physical.map((provider) => provider.state.callCount)).toEqual([0, 1]);
		await h.session.waitForIdle();
	});

	it("routes @frontier to its unblocked member", async () => {
		stack = await GoalStack.create();
		configure(undefined, { modelTiers: { frontier: ["router/frontier"] }, agentModels: {} });
		const physical = stack.registerPhysical(CHAIN);
		stack.usage.set(CHAIN[0]?.provider, 100);
		const admissions: string[] = [];
		const h = await stack.start(
			[
				await stack.subagents(),
				router("wait", "frontier"),
				(pi) => {
					pi.events.on("router:rpc:admit", (raw) => admissions.push((raw as { model: string }).model));
				},
			],
			{ useModelRuntimeStream: true },
		);
		physical[1]?.setResponses([fauxAssistantMessage("FRONTIER ANSWER")]);
		h.setResponses([
			tool("Agent", {
				subagent_type: "general-purpose",
				description: "frontier tier",
				prompt: "answer",
				model: "@frontier",
				run_in_background: false,
			}),
			fauxAssistantMessage("DRIVER DONE"),
		]);
		await h.session.prompt("run the tier");
		const result = outcomes(h, "Agent")[0];
		expect(result?.isError).toBe(false);
		expect(result?.text).toContain(`Model: @frontier -> ${ref(1)} via router/frontier`);
		expect(result?.text).toContain("FRONTIER ANSWER");
		expect(admissions).toEqual(["router/frontier"]);
		expect(physical.map((provider) => provider.state.callCount)).toEqual([0, 1]);
	});

	it("parks and re-admits @frontier without borrowing another tier", async () => {
		stack = await GoalStack.create();
		configure(undefined, { modelTiers: { frontier: ["router/frontier"] }, agentModels: {} });
		const physical = stack.registerPhysical(CHAIN, 100);
		const jobs: { type: string; job?: { model?: string; quotaParked?: boolean } }[] = [];
		const admissions: string[] = [];
		let complete!: () => void;
		const finished = new Promise<void>((resolve) => {
			complete = resolve;
		});
		const h = await stack.start(
			[
				await stack.subagents(),
				router("wait", "frontier"),
				(pi) => {
					pi.events.on("subagents:completed", () => complete());
					pi.events.on("subagents:scheduled", (event) => jobs.push(event as (typeof jobs)[number]));
					pi.events.on("router:rpc:admit", (raw) => admissions.push((raw as { model: string }).model));
				},
			],
			{ useModelRuntimeStream: true },
		);
		h.setResponses([
			tool("Agent", {
				subagent_type: "general-purpose",
				description: "park frontier",
				prompt: "answer",
				model: "@frontier",
				run_in_background: true,
			}),
			fauxAssistantMessage("DRIVER DONE"),
		]);
		await h.session.prompt("run the tier");
		const result = outcomes(h, "Agent")[0];
		expect(result?.isError).toBe(false);
		expect(result?.text).toContain("router/frontier is exhausted");
		expect(result?.text).not.toMatch(/router\/(deep|default)/);
		expect(admissions).toEqual(["router/frontier"]);
		expect(jobs).toMatchObject([{ type: "added", job: { model: "@frontier", quotaParked: true } }]);
		expect(physical.map((provider) => provider.state.callCount)).toEqual([0, 0]);
		physical[1]?.setResponses([fauxAssistantMessage("FRONTIER AFTER RESET")]);
		stack.clock.advance(3_659_000);
		stack.usage.set(CHAIN[0]?.provider, 100);
		stack.usage.set(CHAIN[1]?.provider, 0);
		h.setResponses([fauxAssistantMessage("NOTICED COMPLETION")]);
		stack.clock.advance(1000);
		await finished;
		expect(admissions).toEqual(["router/frontier", "router/frontier"]);
		expect(physical.map((provider) => provider.state.callCount)).toEqual([0, 1]);
		await h.session.waitForIdle();
	});

	it("an unbound @frontier inherits under onUnmapped=inherit", async () => {
		stack = await GoalStack.create();
		configure(undefined, { agentModels: {}, modelResolution: { onUnmapped: "inherit", onUnavailable: "error" } });
		const physical = stack.registerPhysical(CHAIN);
		const h = await stack.start([await stack.subagents(), router("wait", "frontier")], {
			useModelRuntimeStream: true,
		});
		h.setResponses([
			tool("Agent", {
				subagent_type: "general-purpose",
				description: "unbound frontier",
				prompt: "answer",
				model: "@frontier",
				run_in_background: false,
			}),
			fauxAssistantMessage("PARENT INHERITED"),
			fauxAssistantMessage("DRIVER DONE"),
		]);
		await h.session.prompt("run the tier");
		const result = outcomes(h, "Agent")[0];
		expect(physical.map((provider) => provider.state.callCount)).toEqual([0, 0]);
		expect(result?.isError).toBe(false);
		expect(result?.text).toContain("Note: model tier @frontier is unmapped; inheriting the parent model.");
		expect(result?.text).toContain("PARENT INHERITED");
	});

	it("fails over after a restricted child allowance 429", async () => {
		stack = await GoalStack.create();
		configure([], {
			modelTiers: {},
			modelResolution: { routerTiers: true, onUnmapped: "error", onUnavailable: "error" },
			agentModels: {},
		});
		const physical = stack.registerPhysical([
			{ provider: "google-ai-ultra", id: "gemini-4-hydrogen" },
			{ provider: "anthropic", id: "claude-haiku-99" },
		]);
		stack.usage.unmeasure("google-ai-ultra");
		stack.usage.set("anthropic", 10);
		const admissions: string[] = [];
		const h = await stack.start(
			[
				await stack.subagents(),
				createSubscriptionRouter({
					config: {
						ok: true,
						profiles: [],
						auto: true,
						// Declared windows give the collectorless subscription a reading, so it is admitted first.
						providers: {
							"google-ai-ultra": {
								windows: [
									{
										name: "5h",
										kind: "rolling",
										durationMinutes: 300,
										unit: "requests",
										scope: "provider",
										limits: 100,
									},
								],
							},
						},
					},
					usage: stack.usage,
					tracker: stack.tracker,
					now: () => stack.clock.now(),
				}),
				(api) => {
					api.events.on("router:rpc:admit", (raw) => admissions.push((raw as { model: string }).model));
				},
			],
			{ useModelRuntimeStream: true },
		);
		vi.spyOn(h.session.modelRuntime, "isUsingOAuth").mockImplementation(
			(providerId) => providerId === "google-ai-ultra" || providerId === "anthropic",
		);
		vi.spyOn(h.session.modelRuntime, "getProvider").mockImplementation((id) =>
			id === "google-ai-ultra" || id === "anthropic"
				? ({ auth: { oauth: { isSubscription: true } } } as never)
				: undefined,
		);
		vi.spyOn(h.session.modelRuntime, "getRegisteredProviderConfig").mockReturnValue(undefined);
		vi.spyOn(h.session.modelRuntime, "getRegisteredNativeProvider").mockReturnValue(undefined);

		physical[0]?.setResponses([
			fauxAssistantMessage([], {
				stopReason: "error",
				errorMessage:
					"429 You've reached your monthly Google AI Ultra allowance in third-party apps. Resets in 12d 4h. Learn more: https://ai.dev/connect",
			}),
		]);
		physical[1]?.setResponses([fauxAssistantMessage("ANTHROPIC FAILOVER ANSWER")]);
		h.setResponses([
			tool("Agent", {
				subagent_type: "Explore",
				description: "first ultra attempt",
				prompt: "answer",
				run_in_background: false,
			}),
			tool("Agent", {
				subagent_type: "Explore",
				description: "second failover attempt",
				prompt: "answer",
				run_in_background: false,
			}),
			fauxAssistantMessage("DRIVER DONE"),
		]);

		await h.session.prompt("dispatch twice");
		const results = outcomes(h, "Agent");
		expect(results).toHaveLength(2);
		expect(results[0]?.isError).toBe(false);
		expect(results[0]?.text).toContain("Model: @cheap -> google-ai-ultra/gemini-4-hydrogen");
		expect(results[0]?.text).toContain("Agent failed:");
		expect(results[0]?.text).toContain("monthly Google AI Ultra allowance");
		expect(results[1]?.isError).toBe(false);
		expect(results[1]?.text).toContain("Model: @cheap -> anthropic/claude-haiku-99");
		expect(results[1]?.text).toContain("ANTHROPIC FAILOVER ANSWER");
		expect(admissions).toEqual(["router/cheap", "router/cheap"]);
		expect(physical.map((provider) => provider.state.callCount)).toEqual([1, 1]);
	});
});
