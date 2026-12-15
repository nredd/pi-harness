/** Physical request metadata reaches the real replacement footer without changing selection. */
import {
	createAgentSession,
	type ExtensionContext,
	type ExtensionFactory,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { WIDTHS } from "@nredd/pi-test-lib/terminal";
import { Type } from "typebox";
import { afterEach, expect, it } from "vitest";
import { FooterFixture, type InteractiveHarness } from "../fixtures/footer.ts";

let fixture: FooterFixture;
afterEach(async () => fixture?.dispose());

/** The stats row, not a transcript match, proves the installed replacement is rendering identity. */
function stats(host: InteractiveHarness): string {
	const rows = host.viewport().filter((row) => row.includes("(auto)"));
	expect(rows).toHaveLength(1);
	return rows[0] ?? "";
}

/** Require fixture registry entries without manufacturing a physical model when resolution fails. */
function model(ctx: Pick<ExtensionContext, "modelRegistry">, provider: string, id: string) {
	const found = ctx.modelRegistry.find(provider, id);
	if (!found) throw new Error(`Missing fixture model ${provider}/${id}`);
	return found;
}

/**
 * Rehydrate only what the owned harness omits, without recording a new model_change.
 *
 * The interactive test harness constructs `AgentSession` directly and skips `createAgentSession`'s
 * branch selection restoration. Recover the persisted virtual selection for footer-only scenarios.
 */
function restoreProfile(host: InteractiveHarness, id: string) {
	const { session, sessionManager } = host.harness;
	const saved = sessionManager.buildSessionContext();
	const change = sessionManager
		.getEntries()
		.reverse()
		.find((entry) => entry.type === "model_change");
	if (change?.provider !== "router" || change.modelId !== id || saved.thinkingLevel !== "medium") {
		throw new Error(`Invalid saved selection ${change?.provider}/${change?.modelId}, thinking ${saved.thinkingLevel}`);
	}
	const selected = session.modelRuntime.getModel(change.provider, change.modelId);
	if (!selected) {
		throw new Error(`Missing restored profile ${change.provider}/${change.modelId}, thinking ${saved.thinkingLevel}`);
	}
	session.state.model = selected;
	session.state.thinkingLevel = saved.thinkingLevel;
	session.state.messages = saved.messages;
}

/** Select only on a fresh session: reload/resume must restore the branch, not append a model change. */
function selectProfile(id: string): ExtensionFactory {
	return (pi) => {
		pi.on("session_start", async (_event, ctx) => {
			if (ctx.model?.api !== "pi-virtual") {
				if (!(await pi.setModel(model(ctx, "router", id)))) throw new Error(`Failed to select router/${id}`);
				pi.setThinkingLevel("medium");
			}
		});
	};
}

it("uses the physical route for model-scoped quota cells, then follows a new direct selection", async () => {
	fixture = new FooterFixture();
	const host = await fixture.start({
		absent: true,
		columns: 160,
		models: [{ id: "alpha" }, { id: "beta" }],
		useModelRuntimeStream: true,
		settings: { defaultProvider: "router", defaultModel: "deep" },
		extensionFactories: [
			(pi) => {
				pi.registerVirtualModel({
					provider: "router",
					id: "deep",
					name: "Fixture profile",
					route: (_request, ctx) => ({ model: model(ctx, "faux", "alpha"), thinkingLevel: "off" }),
				});
				pi.events.on("router:rpc:usage", (request) => {
					const { requestId } = request as { requestId: string };
					const meters = ["alpha", "beta"].map((family, i) => ({
						name: family,
						scope: "model",
						families: [family],
						basis: "observed",
						quantity: { unit: "requests", used: i + 1 },
					}));
					pi.events.emit(`router:rpc:usage:reply:${requestId}`, {
						success: true,
						data: {
							version: 2,
							snapshots: [],
							blocks: [],
							// The router copies meters from a snapshot that vouches for them until it expires.
							views: [
								{
									provider: "faux",
									snapshot: { provider: "faux", status: "available", windows: [], expiresAt: 8.64e15 },
									meters,
									pools: [],
									marks: [],
								},
							],
						},
					});
				});
			},
			selectProfile("deep"),
		],
	});
	await fixture.advance(0);
	const rows = () => host.viewport().filter((row) => row.startsWith("Quota left:"));
	expect(rows()).toEqual([]);
	host.harness.setResponses([fauxAssistantMessage("fixture answer")]);
	await host.harness.session.prompt("offline fixture");
	await host.settle();
	expect(rows()).toEqual(["Quota left: faux alpha 1 requests observed"]);
	const beta = host.harness.session.modelRuntime.getModel("faux", "beta");
	if (!beta) throw new Error("Missing fixture model beta");
	await host.harness.session.setModel(beta);
	await host.settle();
	expect(rows()).toEqual(["Quota left: faux beta 2 requests observed"]);
});

it.each(["default", "deep"])("shows the actual model and thinking without replacing router/%s", async (id) => {
	const route: ExtensionFactory = (pi) => {
		pi.registerVirtualModel({
			provider: "router",
			id,
			name: "Fixture profile",
			thinkingLevels: ["medium"],
			route: (_request, ctx) => ({ model: model(ctx, "faux", "alpha"), thinkingLevel: "low" }),
		});
	};
	fixture = new FooterFixture();
	const host = await fixture.start({
		columns: 240,
		models: [{ id: "alpha", reasoning: true }],
		useModelRuntimeStream: true,
		settings: { defaultProvider: "router", defaultModel: id },
		extensionFactories: [route, selectProfile(id)],
	});
	expect(stats(host)).toContain(`${id} • medium (unresolved)`);
	host.harness.setResponses([fauxAssistantMessage("fixture answer")]);
	await host.harness.session.prompt("offline fixture");
	await host.settle();
	expect(stats(host)).toContain(`${id} • medium -> (faux) alpha • low`);
	expect(host.harness.session.model?.id).toBe(id);
	expect(host.harness.session.model?.provider).toBe("router");
	expect(host.harness.session.thinkingLevel).toBe("medium");
	expect(host.harness.settingsManager.getDefaultModel()).toBe(id);
	const response = host.harness.session.state.messages.find((message) => message.role === "assistant");
	expect(response).toMatchObject({ provider: "faux", model: "alpha", thinkingLevel: "low" });

	for (const width of WIDTHS) {
		host.resize(width, 40);
		await host.settle();
		for (const row of host.viewport()) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
	}
	host.resize(240, 40);
	host.input("/reload");
	host.input("\r");
	await host.settle();
	expect(stats(host)).toContain(`${id} • medium -> (faux) alpha • low`);
	const previousSession = host.harness.session;
	host.input("/new");
	host.input("\r");
	await host.settle();
	expect(host.harness.session).not.toBe(previousSession);
	expect(stats(host)).toContain(`${id} • medium (unresolved)`);
	expect(stats(host)).not.toContain("alpha");
});

it("never guesses while routing, clears prior dispatch, and renders live physical metadata", async () => {
	const entered = deferred<void>();
	const release = deferred<void>();
	const streamed = deferred<void>();
	const finishStream = deferred<void>();
	let pauseRoute = false;
	let pauseStream = false;
	const route: ExtensionFactory = (pi) => {
		pi.registerVirtualModel({
			provider: "router",
			id: "deep",
			name: "Fixture",
			thinkingLevels: ["medium"],
			async route(_request, ctx) {
				if (pauseRoute) {
					entered.resolve();
					await release.promise;
				}
				return { model: model(ctx, "faux", "alpha"), thinkingLevel: "low" };
			},
		});
		pi.on("message_update", async () => {
			if (pauseStream) {
				streamed.resolve();
				await finishStream.promise;
			}
		});
	};
	fixture = new FooterFixture();
	const host = await fixture.start({
		columns: 240,
		models: [{ id: "alpha", reasoning: true }],
		useModelRuntimeStream: true,
		extensionFactories: [route, selectProfile("deep")],
	});
	host.harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
	await host.harness.session.prompt("first request");
	pauseRoute = true;
	pauseStream = true;
	const turn = host.harness.session.prompt("second request");
	try {
		await entered.promise;
		await host.settle();
		expect(stats(host)).toContain("deep • medium (routing)");
		expect(stats(host)).not.toContain("alpha");
		release.resolve();
		await streamed.promise;
		await host.settle();
		expect(stats(host)).toContain("deep • medium -> (faux) alpha");
		// Core records dispatched thinking on the final message, not provider partials. Do not invent it.
		expect(stats(host)).not.toContain("alpha • medium");
		finishStream.resolve();
		await turn;
		await host.settle();
		expect(stats(host)).toContain("alpha • low");
	} finally {
		release.resolve();
		finishStream.resolve();
		await turn;
	}
});

it("clears the previous physical label while a tool continuation routes to another model", async () => {
	const entered = deferred<void>();
	const release = deferred<void>();
	let requests = 0;
	const route: ExtensionFactory = (pi) => {
		pi.registerVirtualModel({
			provider: "router",
			id: "deep",
			name: "Fixture",
			thinkingLevels: ["medium"],
			async route(_request, ctx) {
				if (++requests === 2) {
					entered.resolve();
					await release.promise;
				}
				return {
					model: model(ctx, "faux", requests === 1 ? "alpha" : "beta"),
					thinkingLevel: requests === 1 ? "low" : "high",
				};
			},
		});
		pi.registerTool({
			name: "fixture_tool",
			label: "Fixture tool",
			description: "Complete one offline tool call",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "fixture result" }], details: undefined }),
		});
	};
	fixture = new FooterFixture();
	const host = await fixture.start({
		columns: 240,
		models: [
			{ id: "alpha", reasoning: true },
			{ id: "beta", reasoning: true },
		],
		useModelRuntimeStream: true,
		extensionFactories: [route, selectProfile("deep")],
	});
	host.harness.setResponses([
		fauxAssistantMessage(fauxToolCall("fixture_tool", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage("continued answer"),
	]);
	const turn = host.harness.session.prompt("one tool then continue");
	try {
		await entered.promise;
		await host.settle();
		expect(host.harness.eventsOfType("tool_execution_end")).toHaveLength(1);
		expect(stats(host)).toContain("deep • medium (routing)");
		expect(stats(host)).not.toContain("alpha");
		expect(stats(host)).not.toContain("beta");
		release.resolve();
		await turn;
		await host.settle();
		expect(stats(host)).toContain("-> (faux) beta • high");
	} finally {
		release.resolve();
		await turn;
	}
});

it.each([
	["virtual to virtual", false, false, "stop", false],
	["direct to virtual", true, false, "stop", false],
	["virtual away and back", false, true, "stop", false],
	["virtual through direct and back", false, true, "stop", true],
	["cancelled old response", false, false, "aborted", false],
	["tool continuation under new selection", false, false, "toolUse", false],
] as const)(
	"does not attribute a previous selection's late response: %s",
	async (name, direct, bounce, stopReason, viaDirect) => {
		const entered = deferred<void>();
		const release = deferred<void>();
		const ended = deferred<void>();
		const finish = deferred<void>();
		let held = false;
		let heldEnd = false;
		const routes: ExtensionFactory = (pi) => {
			for (const [id, physical] of [
				["deep", "alpha"],
				["fast", "beta"],
			]) {
				if (!id || !physical) throw new Error("Invalid fixture pair");
				pi.registerVirtualModel({
					provider: "router",
					id,
					name: id,
					thinkingLevels: ["medium"],
					route: (_request, ctx) => ({ model: model(ctx, "faux", physical), thinkingLevel: "low" }),
				});
			}
			pi.registerTool({
				name: "old_request_tool",
				label: "Old request tool",
				description: "Complete an offline tool call",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "done" }], details: undefined }),
			});
			pi.on("message_update", async () => {
				if (!held) {
					held = true;
					entered.resolve();
					await release.promise;
				}
			});
			pi.on("message_end", async (event) => {
				if (event.message.role === "assistant" && !heldEnd) {
					heldEnd = true;
					ended.resolve();
					await finish.promise;
				}
			});
		};
		fixture = new FooterFixture();
		const options = {
			columns: 240,
			models: [
				{ id: "alpha", reasoning: true },
				{ id: "beta", reasoning: true },
			],
			useModelRuntimeStream: true,
			extensionFactories: [routes, ...(direct ? [] : [selectProfile("deep")])],
		};
		let host = await fixture.start(options);
		host.harness.setResponses([
			fauxAssistantMessage(stopReason === "toolUse" ? fauxToolCall("old_request_tool", {}) : "old selection response", {
				stopReason,
				errorMessage: stopReason === "aborted" ? "fixture cancellation" : undefined,
			}),
			fauxAssistantMessage("continued under new selection"),
		]);
		const turn = host.harness.session.prompt("old request");
		try {
			await entered.promise;
			const fast = host.harness.session.modelRuntime.getModel("router", "fast");
			const deep = host.harness.session.modelRuntime.getModel("router", "deep");
			if (!fast || !deep) throw new Error("Missing fixture profile");
			await host.harness.session.setModel(viaDirect ? host.harness.getModel() : fast);
			if (bounce) await host.harness.session.setModel(deep);
			await host.settle();
			expect(stats(host)).not.toContain("->");
			release.resolve();
			await ended.promise;
			await host.settle();
			// The old final event has reached the footer, but has not yet been persisted.
			expect(stats(host)).toContain("(unresolved)");
			expect(stats(host)).not.toContain("->");
			finish.resolve();
			await turn;
			await host.settle();
			const expected = stopReason === "toolUse" ? "-> (faux) beta • low" : "(unresolved)";
			expect(stats(host)).toContain(expected);
			if (stopReason !== "toolUse") expect(stats(host)).not.toContain("->");
			// Rebuild from persisted history, not an in-memory rejection of the old stream.
			host.input("/reload");
			host.input("\r");
			await host.settle();
			expect(stats(host)).toContain(expected);
			if (stopReason !== "toolUse") expect(stats(host)).not.toContain("->");
			if (name === "virtual to virtual") {
				const file = host.harness.sessionManager.getSessionFile();
				if (!file) throw new Error("Missing persisted race fixture");
				await host.dispose();
				const manager = SessionManager.open(file);
				host = await fixture.start({
					...options,
					extensionFactories: [routes],
					sessionManager: manager,
					sessionStartEvent: { type: "session_start", reason: "resume" },
				});
				restoreProfile(host, "fast");
				host.resize(241, 40);
				await host.settle();
				expect(stats(host)).toContain("(unresolved)");
				expect(stats(host)).not.toContain("->");
			}
			host.harness.setResponses([fauxAssistantMessage("new selection response")]);
			await host.harness.session.prompt("new request");
			await host.settle();
			expect(stats(host)).toContain(`-> (faux) ${bounce ? "alpha" : "beta"} • low`);
		} finally {
			release.resolve();
			finish.resolve();
			await turn;
		}
	},
);

it("restores virtual selection through stock createAgentSession", async () => {
	const route: ExtensionFactory = (pi) =>
		pi.registerVirtualModel({
			provider: "router",
			id: "deep",
			name: "Fixture",
			thinkingLevels: ["medium"],
			route: (_request, ctx) => ({ model: model(ctx, "faux", "alpha"), thinkingLevel: "low" }),
		});
	fixture = new FooterFixture();
	const host = await fixture.start({
		models: [{ id: "alpha", reasoning: true }],
		useModelRuntimeStream: true,
		extensionFactories: [route, selectProfile("deep")],
	});
	host.harness.setResponses([fauxAssistantMessage("persisted answer")]);
	await host.harness.session.prompt("persist this response");
	const file = host.harness.sessionManager.getSessionFile();
	if (!file) throw new Error("Expected persisted fixture session");
	const branch = SessionManager.open(file).getBranch();
	const selection = branch.findIndex(
		(entry) => entry.type === "model_change" && entry.provider === "router" && entry.modelId === "deep",
	);
	const answer = branch.findIndex(
		(entry) =>
			entry.type === "message" &&
			entry.message.role === "assistant" &&
			entry.message.provider === "faux" &&
			entry.message.model === "alpha" &&
			entry.message.stopReason === "stop",
	);
	expect(selection).toBeGreaterThanOrEqual(0);
	expect(answer).toBeGreaterThan(selection);
	expect(branch[answer]).toMatchObject({ message: { content: [{ type: "text", text: "persisted answer" }] } });
	const { session, modelFallbackMessage } = await createAgentSession({
		cwd: host.harness.cwd,
		agentDir: host.harness.tempDir,
		modelRuntime: host.harness.session.modelRuntime,
		resourceLoader: host.harness.session.resourceLoader,
		settingsManager: host.harness.settingsManager,
		sessionManager: SessionManager.open(file),
	});
	try {
		expect(modelFallbackMessage).toBeUndefined();
		expect([session.model?.provider, session.model?.id, session.thinkingLevel]).toEqual(["router", "deep", "medium"]);
		expect(session.state.messages).toEqual(SessionManager.open(file).buildSessionContext().messages);
	} finally {
		session.dispose();
	}
});

it("restores only the resumed branch's physical response and clears a cancelled route", async () => {
	const entered = deferred<void>();
	const release = deferred<void>();
	let pauseRoute = false;
	const route: ExtensionFactory = (pi) =>
		pi.registerVirtualModel({
			provider: "router",
			id: "deep",
			name: "Fixture",
			thinkingLevels: ["medium"],
			async route(request, ctx) {
				if (pauseRoute) {
					entered.resolve();
					await release.promise;
				}
				if (request.signal?.aborted) throw new Error("Fixture route cancelled before selection");
				return { model: model(ctx, "faux", "alpha"), thinkingLevel: "low" };
			},
		});
	fixture = new FooterFixture();
	const options = {
		columns: 240,
		models: [{ id: "alpha", reasoning: true }],
		useModelRuntimeStream: true,
		extensionFactories: [route, selectProfile("deep")],
	};
	const first = await fixture.start(options);
	first.harness.setResponses([fauxAssistantMessage("persisted answer")]);
	await first.harness.session.prompt("persist this response");
	const file = first.harness.sessionManager.getSessionFile();
	if (!file) throw new Error("Expected persisted fixture session");
	await first.dispose();
	const manager = SessionManager.open(file);
	const host = await fixture.start({
		...options,
		extensionFactories: [route],
		sessionManager: manager,
		sessionStartEvent: { type: "session_start", reason: "resume" },
	});
	restoreProfile(host, "deep");
	host.resize(241, 40);
	await host.settle();
	expect(stats(host)).toContain("deep • medium -> (faux) alpha • low");
	pauseRoute = true;
	const turn = host.harness.session.prompt("cancel before dispatch");
	try {
		await entered.promise;
		await host.settle();
		expect(stats(host)).toContain("(routing)");
		const abort = host.harness.session.abort();
		release.resolve();
		await abort;
		await turn;
		await host.settle();
		expect(host.harness.faux.state.callCount).toBe(0);
		expect(stats(host)).toContain("(unresolved)");
		expect(stats(host)).not.toContain("alpha");
	} finally {
		release.resolve();
		await turn;
	}
});

it.each(["error", "aborted"] as const)(
	"labels physical %s without carrying identity across a model switch",
	async (stopReason) => {
		fixture = new FooterFixture();
		const host = await fixture.start({
			columns: 240,
			models: [{ id: "alpha", reasoning: true }],
			useModelRuntimeStream: true,
			settings: { retry: { enabled: false } },
			extensionFactories: [
				(pi) =>
					pi.registerVirtualModel({
						provider: "router",
						id: "deep",
						name: "Fixture",
						thinkingLevels: ["medium"],
						route: (_request, ctx) => ({ model: model(ctx, "faux", "alpha"), thinkingLevel: "off" }),
					}),
				selectProfile("deep"),
			],
		});
		host.harness.setResponses([fauxAssistantMessage("", { stopReason, errorMessage: "fixture failure" })]);
		await host.harness.session.prompt("failure fixture");
		await host.settle();
		expect(stats(host)).toContain(`-> (faux) alpha • off (${stopReason})`);
		await host.harness.session.setModel(host.harness.getModel());
		await host.settle();
		expect(stats(host)).not.toContain("->");
		expect(stats(host)).not.toContain(`(${stopReason})`);
		const virtual = host.harness.session.modelRuntime.getModel("router", "deep");
		if (!virtual) throw new Error("Missing virtual fixture");
		await host.harness.session.setModel(virtual);
		await host.settle();
		expect(stats(host)).toContain("deep");
		expect(stats(host)).toContain("(unresolved)");
		expect(stats(host)).not.toContain("alpha");
	},
);
