import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { defaultConfig } from "../../../src/config.ts";
import { emitRouterOutcome, queryRouterAdmit } from "../../../src/router-admit.ts";
import { register as registerTitles } from "../../../src/titles/index.ts";
import { readSession, runHeadless, spyStreams } from "./transcript-audit-support.ts";

const DEFAULT_CONFIG = defaultConfig();

test("titles skips print, JSON, and RPC modes without calling nested model or writing session name", async ({
	onTestFinished,
}) => {
	for (const mode of ["text", "json"] as const) {
		const root = makeTestTempDir(`transcript-k2-titles-${mode}-`, onTestFinished);
		let nestedCalls = 0;
		const obsResult = await runHeadless(mode, {
			root,
			models: [{ id: "faux-1" }, { id: "title-model" }],
			factories: [(pi) => registerTitles(pi, { ...DEFAULT_CONFIG, titleModel: "faux/title-model" })],
			commands: ["synthetic-question"],
			setup: (h) => {
				h.setResponses([
					(context) => {
						if (String((context as { systemPrompt?: unknown }).systemPrompt ?? "").includes("title")) nestedCalls++;
						return fauxAssistantMessage("synthetic-answer");
					},
				]);
			},
		});
		expect(obsResult.code).toBe(0);
		const obs = { ...obsResult, outgoing: obsResult.requests };
		expect(nestedCalls).toBe(0);
		expect(obs.sessionName).toBeUndefined();
		expect(obs.stderr).toBe("");
		expect(obs.persisted).not.toContain('"type":"session_info"');
	}

	const rpcRoot = makeTestTempDir("transcript-k2-titles-rpc-", onTestFinished);
	const rpcManager = SessionManager.create(rpcRoot, join(rpcRoot, "sessions"));
	let rpcNested = 0;
	const rpcHarness = await createHarness({
		cwd: rpcRoot,
		sessionManager: rpcManager,
		models: [{ id: "faux-1" }, { id: "title-model" }],
		extensionFactories: [(pi) => registerTitles(pi, { ...DEFAULT_CONFIG, titleModel: "faux/title-model" })],
	});
	rpcHarness.setResponses([
		(context) => {
			if (String((context as { systemPrompt?: unknown }).systemPrompt ?? "").includes("title")) rpcNested++;
			return fauxAssistantMessage("synthetic-rpc-answer");
		},
	]);
	try {
		const out = await runStockRpc(rpcHarness, [
			{
				message: "synthetic-question",
				settled: (o) => o.lines.some((line) => line.type === "agent_end"),
			},
		]);
		expect(rpcNested).toBe(0);
		expect(rpcHarness.session.sessionName).toBeUndefined();
		expect(out.stderr).toBe("");
		expect(readSession(rpcManager)).not.toContain('"type":"session_info"');
	} finally {
		rpcHarness.cleanup();
	}
});

test("titles guards existing name, child session, missing model, error stopReason, and stale generation", async ({
	onTestFinished,
}) => {
	// 1. Existing name + child session + missing model
	for (const scenario of ["named", "child", "missing-model"] as const) {
		const root = makeTestTempDir(`transcript-k2-titles-${scenario}-`, onTestFinished);
		const manager = SessionManager.create(root, join(root, "sessions"));
		if (scenario === "named") manager.appendSessionInfo("Existing Synthetic Title");
		if (scenario === "child") manager.appendSessionInfo("worker#12345678");
		let calls = 0;
		const streams = spyStreams();
		const host = await createInteractiveHarness({
			cwd: root,
			sessionManager: manager,
			models: [{ id: "faux-1" }, { id: "title-model" }],
			extensionFactories: [
				(pi) =>
					registerTitles(pi, {
						...DEFAULT_CONFIG,
						titleModel: scenario === "missing-model" ? "faux/no-such-model" : "faux/title-model",
					}),
			],
		});
		host.harness.setResponses([
			() => {
				calls++;
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
		try {
			await host.submit("synthetic-question");
			await host.settle();
			expect(calls).toBe(1);
			if (scenario === "named") expect(host.harness.session.sessionName).toBe("Existing Synthetic Title");
			if (scenario === "child") expect(host.harness.session.sessionName).toBe("worker#12345678");
			if (scenario === "missing-model") expect(host.harness.session.sessionName).toBeUndefined();
			expect(streams.stderr).toBe("");
		} finally {
			streams.restore();
			await host.dispose();
		}
	}

	// 2. Nested model returns error stopReason -> silent, no name set, router:outcome emitted, usage appended
	const errRoot = makeTestTempDir("transcript-k2-titles-err-", onTestFinished);
	const errManager = SessionManager.create(errRoot, join(errRoot, "sessions"));
	const outcomes: unknown[] = [];
	const streams = spyStreams();
	const errHost = await createInteractiveHarness({
		cwd: errRoot,
		sessionManager: errManager,
		models: [{ id: "faux-1" }, { id: "title-model" }],
		extensionFactories: [
			(pi) => {
				pi.events.on("router:outcome", (payload) => outcomes.push(payload));
				registerTitles(pi, { ...DEFAULT_CONFIG, titleModel: "faux/title-model" });
			},
		],
	});
	errHost.harness.setResponses([
		fauxAssistantMessage("synthetic-answer"),
		() => {
			const msg = fauxAssistantMessage("synthetic-error-text");
			return { ...msg, stopReason: "error" as const, errorMessage: "synthetic-upstream-fail" };
		},
	]);
	try {
		await errHost.submit("synthetic-question");
		await errHost.settle();
		expect(errHost.harness.session.sessionName).toBeUndefined();
		expect(outcomes.length).toBeGreaterThanOrEqual(1);
		expect(JSON.stringify(outcomes)).toContain("synthetic-upstream-fail");
		expect(streams.stderr).toBe("");
		expect(readSession(errManager)).not.toContain("synthetic-error-text");
	} finally {
		streams.restore();
		await errHost.dispose();
	}

	// 3. In-flight race: session named manually while title generation is in flight discards the generated title
	const raceRoot = makeTestTempDir("transcript-k2-titles-race-", onTestFinished);
	const raceManager = SessionManager.create(raceRoot, join(raceRoot, "sessions"));
	const titleStarted = deferred();
	const releaseTitle = deferred();
	let setManualName!: () => void;
	const raceHost = await createInteractiveHarness({
		cwd: raceRoot,
		sessionManager: raceManager,
		models: [{ id: "faux-1" }, { id: "title-model" }],
		extensionFactories: [
			(pi) => {
				setManualName = () => pi.setSessionName("Manual Synthetic Title");
				registerTitles(pi, { ...DEFAULT_CONFIG, titleModel: "faux/title-model" });
			},
		],
	});
	raceHost.harness.setResponses([
		fauxAssistantMessage("synthetic-answer"),
		async () => {
			titleStarted.resolve();
			await releaseTitle.promise;
			return fauxAssistantMessage("Late Generated Title");
		},
	]);
	try {
		const turn = raceHost.submit("synthetic-question");
		await titleStarted.promise;
		setManualName();
		releaseTitle.resolve();
		await turn;
		await raceHost.settle();
		expect(raceHost.harness.session.sessionName).toBe("Manual Synthetic Title");
		expect(readSession(raceManager)).not.toContain("Late Generated Title");
	} finally {
		releaseTitle.resolve();
		await raceHost.dispose();
	}
});

test("router-admit fails open on absent/malformed reply, emits router:outcome, skips router provider, and records title usage", async ({
	onTestFinished,
}) => {
	// 1. Malformed admission reply fails open -> title still succeeds, emits router:outcome, appends usage entry
	const root = makeTestTempDir("transcript-k2-admit-malformed-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const outcomes: unknown[] = [];
	let secondRequest = "";
	const streams = spyStreams();
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		models: [{ id: "faux-1" }, { id: "title-model" }],
		extensionFactories: [
			(pi) => {
				pi.events.on("router:rpc:admit", (raw) => {
					const req = raw as { requestId: string };
					pi.events.emit(`router:rpc:admit:reply:${req.requestId}`, {
						success: true,
						data: { ok: "not-a-boolean" },
					});
				});
				pi.events.on("router:outcome", (payload) => outcomes.push(payload));
				registerTitles(pi, { ...DEFAULT_CONFIG, titleModel: "faux/title-model" });
			},
		],
	});
	host.harness.setResponses([
		fauxAssistantMessage("synthetic-answer-1"),
		fauxAssistantMessage("Admitted Synthetic Title"),
		(context) => {
			secondRequest = JSON.stringify(context);
			return fauxAssistantMessage("synthetic-answer-2");
		},
	]);
	try {
		await host.submit("synthetic-q1");
		await host.settle();
		expect(host.harness.session.sessionName).toBe("Admitted Synthetic Title");
		expect(outcomes.length).toBe(1);
		expect(JSON.stringify(outcomes[0])).toContain('"provider":"faux"');
		expect(JSON.stringify(outcomes[0])).toContain('"stopReason":"stop"');

		await host.submit("synthetic-q2");
		expect(secondRequest).not.toContain("Admitted Synthetic Title");
		const jsonl = readSession(manager);
		expect(jsonl).toContain("Admitted Synthetic Title");
		expect(jsonl).toContain('"kind":"title"');
		expect(streams.stderr).toBe("");
	} finally {
		streams.restore();
		await host.dispose();
	}

	// 2. Direct fail-open on absent bus/listener + emitRouterOutcome no-op on provider:"router" / missing fields
	const noBus = await queryRouterAdmit(undefined, "faux/title-model", 10);
	expect(noBus).toEqual({ ok: true });

	const emitted: unknown[] = [];
	const bus = {
		emit: (ch: string, data: unknown) => {
			if (ch === "router:outcome") emitted.push(data);
		},
		on: () => () => {},
	};
	const timedOut = await queryRouterAdmit(bus, "faux/title-model", 10);
	expect(timedOut).toEqual({ ok: true });
	emitRouterOutcome(bus, { provider: "router", model: "auto", stopReason: "stop" });
	emitRouterOutcome(bus, { provider: "faux", model: undefined, stopReason: "stop" });
	expect(emitted).toEqual([]);
	emitRouterOutcome(bus, { provider: "faux", model: "faux-1", stopReason: "stop", usage: { input: 10, output: 5 } });
	expect(emitted).toHaveLength(1);
});

test("router-admit event bus calls emit no stdout, stderr, JSONL, or model-request output in print, JSON, and RPC", async ({
	onTestFinished,
}) => {
	for (const mode of ["text", "json"] as const) {
		const root = makeTestTempDir(`transcript-k2-admit-${mode}-`, onTestFinished);
		const obsResult = await runHeadless(mode, {
			root,
			factories: [
				(pi) =>
					pi.registerCommand("probe-admit", {
						description: "fixture",
						handler: async () => {
							await queryRouterAdmit(pi.events, "faux/faux-1", 10);
							emitRouterOutcome(pi.events, { provider: "faux", model: "faux-1", stopReason: "stop" });
						},
					}),
			],
			commands: ["/probe-admit", "synthetic-question"],
		});
		expect(obsResult.code).toBe(0);
		const obs = { ...obsResult, outgoing: obsResult.requests };
		expect(obs.stdout).not.toContain("router:rpc:admit");
		expect(obs.stdout).not.toContain("router:outcome");
		expect(obs.stderr).toBe("");
		expect(obs.persisted).not.toContain("router:outcome");
		expect(obs.outgoing.join("\n")).not.toContain("router:outcome");
	}

	const rpcRoot = makeTestTempDir("transcript-k2-admit-rpc-", onTestFinished);
	const rpcManager = SessionManager.create(rpcRoot, join(rpcRoot, "sessions"));
	let rpcOutgoing = "";
	const rpcHarness = await createHarness({
		cwd: rpcRoot,
		sessionManager: rpcManager,
		extensionFactories: [
			(pi) =>
				pi.registerCommand("probe-admit", {
					description: "fixture",
					handler: async () => {
						await queryRouterAdmit(pi.events, "faux/faux-1", 10);
						emitRouterOutcome(pi.events, { provider: "faux", model: "faux-1", stopReason: "stop" });
					},
				}),
		],
	});
	rpcHarness.setResponses([
		(context) => {
			rpcOutgoing = JSON.stringify(context);
			return fauxAssistantMessage("synthetic-rpc-ok");
		},
	]);
	try {
		const out = await runStockRpc(rpcHarness, [
			{
				message: "/probe-admit",
				settled: (o) => o.lines.some((line) => line.type === "response" && line.command === "prompt"),
			},
			{
				message: "synthetic-question",
				settled: (o) => o.lines.some((line) => line.type === "agent_end"),
			},
		]);
		expect(out.stdout).not.toContain("router:outcome");
		expect(out.stderr).toBe("");
		expect(readSession(rpcManager)).not.toContain("router:outcome");
		expect(rpcOutgoing).not.toContain("router:outcome");
	} finally {
		rpcHarness.cleanup();
	}
});
