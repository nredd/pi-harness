// Stock-only measurement fixture for the subscription router redesign (#1720). It imports Pi's own
// modules, which resolve only inside the upstream runtime, so no plain-Node test imports this file.
// It registers `/router-probe`, which drives real stock `AgentSession`s through a synthetic
// provider (no network, no credentials) and writes the raw observations to `router-probe.json` in
// the cwd. `../probes/stock-router-report.mjs` turns them into verdicts. Everything here MEASURES; nothing asserts.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	VERSION,
} from "@earendil-works/pi-coding-agent";
import {
	attempt,
	bounded,
	countOf,
	deferred,
	runScenarios,
	stateEntries,
	summarizeBranch,
	textOf,
} from "../probes/stock-router-support.mjs";

const ROUTER = { provider: "router", id: "auto" };
const RETRY = { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } };
const NO_RETRY = { retry: { enabled: false } };
/** Time for a late write to land after the settle handler returns on a torn-down session. */
const LATE_SETTLE_MS = 300;
const DENIED = /denied|forbidden|403/i;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One scripted provider response that records what the provider was sent, and for which model. */
function step(calls, label, message) {
	return (context, _options, _state, model) => {
		calls.push({
			label,
			model: model.id,
			transcript: context.messages
				.filter((entry) => entry.role !== "system")
				.map((entry) => `${entry.role}:${textOf(entry.content).slice(0, 40)}`),
		});
		return message;
	};
}

const ok = (text) => fauxAssistantMessage(text);
const failure = (errorMessage) => fauxAssistantMessage("", { stopReason: "error", errorMessage });

/**
 * A scratch world: one shared `ModelRuntime`, one synthetic provider, one call log. Every session
 * of a scenario shares the runtime, as child sessions do under a real parent.
 */
async function createWorld(root, name, responses) {
	const dir = join(root, name);
	await mkdir(join(dir, "agent"), { recursive: true });
	const faux = fauxProvider({
		provider: "faux",
		models: [
			{ id: "a", name: "A" },
			{ id: "b", name: "B" },
		],
	});
	const calls = [];
	faux.setResponses(responses.map(([label, message]) => step(calls, label, message)));
	// A synthetic key for the synthetic provider: routing refuses a target without configured auth.
	const authPath = join(dir, "agent", "auth.json");
	await writeFile(authPath, JSON.stringify({ faux: { type: "api_key", key: "synthetic-not-a-credential" } }), {
		mode: 0o600,
	});
	const runtime = await ModelRuntime.create({ authPath, modelsPath: null });
	return { dir, agentDir: join(dir, "agent"), faux, calls, runtime, routes: [], sessions: [] };
}

/**
 * Router policies. `failover` moves to model `b` once `a` failed, `sticky` never does, and
 * `throwOnDenied` fails routing when the failed response looks like a provider denial.
 */
function routeFor(world, tag, policy) {
	return (request, ctx) => {
		const session = attempt(() => ctx.sessionManager.getSessionId());
		const lastUser = [...request.messages].reverse().find((message) => message.role === "user");
		world.routes.push({
			registrant: tag,
			reason: request.reason,
			requestKeys: Object.keys(request).sort(),
			ctxSessionId: session.value,
			ctxThrew: session.threw,
			ctxKeys: Object.keys(ctx).sort(),
			failedError: request.failed?.message.errorMessage,
			failedModel: request.failed?.model.id,
			previousModel: request.previous?.model.id,
			stateIn: request.state,
			signalAborted: request.signal?.aborted,
			lastUser: textOf(lastUser?.content).slice(0, 40),
		});
		if (policy === "throwOnDenied" && DENIED.test(request.failed?.message.errorMessage ?? "")) {
			throw new Error("route refused: provider denial, no fallback");
		}
		const failedOnA = request.failed?.model.id === "a";
		const id = policy === "failover" && failedOnA ? "b" : "a";
		const model = ctx.modelRegistry.find("faux", id);
		return { model, thinkingLevel: "off", state: { by: tag, seen: (request.state?.seen ?? 0) + 1 } };
	};
}

/** Open a session whose extension registers the router (re-registering into the shared runtime). */
async function openSession(world, { tag, policy = "failover", settings = NO_RETRY, handlers }) {
	const settingsManager = SettingsManager.inMemory(settings);
	const extension = (pi) => {
		pi.registerProvider(world.faux.provider);
		pi.registerVirtualModel({
			...ROUTER,
			name: `Router ${tag}`,
			thinkingLevels: ["off"],
			route: routeFor(world, tag, policy),
		});
		handlers?.(pi);
	};
	const loader = new DefaultResourceLoader({
		cwd: world.dir,
		agentDir: world.agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [extension],
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd: world.dir,
		agentDir: world.agentDir,
		modelRuntime: world.runtime,
		sessionManager: SessionManager.inMemory(world.dir),
		settingsManager,
		resourceLoader: loader,
		noTools: "all",
	});
	await session.bindExtensions({ mode: "print" });
	for (let attempts = 0; attempts < 40 && !world.runtime.getModel(ROUTER.provider, ROUTER.id); attempts++)
		await sleep(50);
	await session.setModel(world.runtime.getModel(ROUTER.provider, ROUTER.id));
	world.sessions.push(session);
	return session;
}

/** Prompt and keep the outcome: a rejection is data, not a crash. */
async function prompt(session, text) {
	try {
		await bounded(session.prompt(text), `prompt ${text}`);
		return { rejected: undefined };
	} catch (error) {
		return { rejected: String(error?.message ?? error).slice(0, 200) };
	}
}

const finish = (world, session, extra = {}) => ({
	providerCalls: world.calls,
	dispatchCount: world.faux.state.callCount,
	routes: world.routes,
	branch: summarizeBranch(session),
	...extra,
});

/** Requester ownership: which context routes see, and where core writes router state. */
async function ownership(root) {
	const world = await createWorld(root, "ownership", [
		["a0", ok("r0")],
		["a1", ok("r1")],
		["b1", ok("r2")],
		["a2", ok("r3")],
	]);
	const open = {};
	const ids = {};
	const steps = [];
	const mark = (name, requester, outcome) => {
		const states = Object.entries(open).map(([label, session]) => {
			const read = attempt(() => stateEntries(summarizeBranch(session)).map((row) => row.data));
			return { label, id: ids[label], states: read.value, threw: read.threw };
		});
		steps.push({
			name,
			requester,
			outcome,
			routes: world.routes.length,
			dispatchCount: world.faux.state.callCount,
			sessions: states,
		});
	};
	const add = async (label) => {
		open[label] = await openSession(world, { tag: label });
		ids[label] = open[label].sessionManager.getSessionId();
	};
	await add("A");
	mark("A-alone", "A", await prompt(open.A, "from-A-0"));
	await add("B");
	mark("A-requests-after-B-registered", "A", await prompt(open.A, "from-A-1"));
	mark("B-requests", "B", await prompt(open.B, "from-B-1"));
	const disposed = attempt(() => open.B.dispose());
	mark("A-requests-after-registrant-disposed", "A", {
		...(await prompt(open.A, "from-A-2")),
		disposeThrew: disposed.threw,
	});
	return { ids, steps, routes: world.routes, providerCalls: world.calls, branchA: summarizeBranch(open.A) };
}

/** Settle handler: waits for `gate`, then (optionally ignoring cancellation) writes recovery drafts. */
function settleHandlers({ gate, entered, honorSignal, observe, onAbortCall }) {
	return (pi) => {
		pi.on("agent_before_settle", async (event, ctx) => {
			observe.settleCalls++;
			if (observe.settleCalls > 1) return undefined;
			entered?.resolve();
			await gate?.promise;
			onAbortCall?.();
			// A context from a torn-down session throws on read; that is data, not a crash.
			const signal = attempt(() => ctx.signal?.aborted);
			observe.settleSignalAborted = signal.value;
			observe.settleCtxThrew = signal.threw;
			if (honorSignal && signal.value) return undefined;
			const failed = event.context.contextEntries.at(-1);
			return {
				entries: [
					...event.entries,
					{ type: "custom", customType: "probe.settle-write", data: { attempt: 1 } },
					{ type: "context_edit", targetId: failed.sourceEntry.id, replacement: null },
				],
				continue: true,
			};
		});
	};
}

const settleResponses = () => [
	["failed", failure("insufficient_quota: quota exhausted")],
	["recovered", ok("recovered")],
	["next", ok("next")],
];

/** Run one settle variant; `abortMode` decides when `session.abort()` fires. */
async function settleVariant(root, name, { abortMode, honorSignal }) {
	const world = await createWorld(root, name, settleResponses());
	const observe = { settleCalls: 0 };
	const entered = deferred();
	const gate = abortMode === "while-awaiting" ? deferred() : undefined;
	let session;
	let cancellation;
	const abortNow = () => {
		cancellation = session.abort();
	};
	session = await openSession(world, {
		tag: name,
		handlers: settleHandlers({
			gate,
			entered,
			honorSignal,
			observe,
			onAbortCall: abortMode === "sync-in-handler" ? abortNow : undefined,
		}),
	});
	if (abortMode === "on-context-edit-appended") {
		session.subscribe((event) => {
			if (event.type === "entry_appended" && event.entry.type === "context_edit") abortNow();
		});
	}
	const run = prompt(session, "one prompt");
	if (gate) {
		await bounded(entered.promise, "settle entered");
		abortNow();
		gate.resolve();
	}
	const outcome = await run;
	if (cancellation) await bounded(cancellation, "abort settled");
	const afterRun = { dispatchCount: world.faux.state.callCount, branch: summarizeBranch(session) };
	const followUp = await prompt(session, "after");
	return finish(world, session, {
		abortMode,
		honorSignal,
		abortFired: cancellation !== undefined,
		outcome,
		observe: {
			settleCalls: observe.settleCalls,
			settleSignalAborted: observe.settleSignalAborted,
		},
		afterRun,
		followUp,
		settleWrites: countOf(
			summarizeBranch(session),
			(row) => row.type === "custom" && row.customType === "probe.settle-write",
		),
		contextEdits: countOf(summarizeBranch(session), (row) => row.type === "context_edit"),
	});
}

const settleVariants = {
	"settle-control": { abortMode: "none", honorSignal: false },
	"settle-abort-ignoring-signal": { abortMode: "while-awaiting", honorSignal: false },
	"settle-abort-honoring-signal": { abortMode: "while-awaiting", honorSignal: true },
	"settle-abort-sync-in-handler": { abortMode: "sync-in-handler", honorSignal: false },
	"settle-abort-on-context-edit": { abortMode: "on-context-edit-appended", honorSignal: false },
};
/**
 * Session switch with a late confirmation: the requester is torn down and replaced by a sibling that
 * registers on the shared runtime while its settle handler is still pending; the handler then
 * returns its drafts. Disposal plus a fresh registration stands in for `AgentSessionRuntime` session
 * replacement, which this fixture does not exercise.
 */
async function sessionSwitchLateConfirmation(root) {
	const world = await createWorld(root, "session-switch-late-confirmation", settleResponses());
	const observe = { settleCalls: 0 };
	const entered = deferred();
	const gate = deferred();
	const requester = await openSession(world, {
		tag: "requester",
		handlers: settleHandlers({ gate, entered, honorSignal: false, observe }),
	});
	const run = prompt(requester, "one prompt");
	await bounded(entered.promise, "settle entered");
	const disposed = attempt(() => requester.dispose());
	const sibling = await openSession(world, { tag: "sibling" });
	gate.resolve();
	const outcome = await run;
	await sleep(LATE_SETTLE_MS);
	const writesOf = (session) => {
		const read = attempt(() => summarizeBranch(session));
		return {
			branch: read.value,
			threw: read.threw,
			settleWrites: read.value && countOf(read.value, (row) => row.customType === "probe.settle-write"),
		};
	};
	return {
		outcome,
		disposeThrew: disposed.threw,
		observe,
		requester: writesOf(requester),
		sibling: writesOf(sibling),
		providerCalls: world.calls,
		dispatchCount: world.faux.state.callCount,
		routes: world.routes,
	};
}

const settleScenarios = Object.fromEntries(
	Object.entries(settleVariants).map(([name, variant]) => [name, (root) => settleVariant(root, name, variant)]),
);

async function failed429(root, name, { settings, responses }) {
	const world = await createWorld(root, name, responses);
	const session = await openSession(world, { tag: name, policy: "failover", settings });
	const outcome = await prompt(session, "please answer");
	return finish(world, session, { outcome });
}

/** A failed response that already streamed part of an answer. */
const partial = (errorMessage) => fauxAssistantMessage("half an answer", { stopReason: "error", errorMessage });

const throttled = "429 Too Many Requests: rate limit exceeded, retry later";
const denied = "403 Forbidden: access denied for this provider, service overloaded";

/** Denial handler mirroring the router: replace the response text before core classifies it. */
function denialReplacement(pi) {
	pi.on("message_end", (event) => {
		const { message } = event;
		if (message.role !== "assistant" || message.stopReason !== "error") return undefined;
		if (!DENIED.test(message.errorMessage ?? "")) return undefined;
		return { message: { ...message, errorMessage: "Provider request stopped." } };
	});
}

async function denial(root, name, { policy, handlers }) {
	const world = await createWorld(root, name, [
		["denied", failure(denied)],
		["must-not-run", ok("must not run")],
	]);
	const session = await openSession(world, { tag: name, policy, settings: RETRY, handlers });
	const outcome = await prompt(session, "please answer");
	return finish(world, session, { outcome });
}

// The settle cancellation cases run first, then ownership, then the failure paths.
const scenarios = {
	...settleScenarios,
	"session-switch-late-confirmation": sessionSwitchLateConfirmation,
	ownership,
	"failed-429-retry": (root) =>
		failed429(root, "failed-429-retry", {
			settings: RETRY,
			responses: [
				["throttled", failure(throttled)],
				["served", ok("served")],
			],
		}),
	"partial-output-429-retry": (root) =>
		failed429(root, "partial-output-429-retry", {
			settings: RETRY,
			responses: [
				["partial-throttled", partial(throttled)],
				["served", ok("served")],
			],
		}),
	"failed-429-no-retry": (root) =>
		failed429(root, "failed-429-no-retry", {
			settings: NO_RETRY,
			responses: [
				["throttled", failure(throttled)],
				["unreached", ok("unreached")],
			],
		}),
	"denial-replaced-before-retry": (root) =>
		denial(root, "denial-replaced-before-retry", { policy: "failover", handlers: denialReplacement }),
	"denial-raw-text-retries": (root) =>
		denial(root, "denial-raw-text-retries", { policy: "failover", handlers: undefined }),
	"denial-route-throws": (root) =>
		denial(root, "denial-route-throws", { policy: "throwOnDenied", handlers: undefined }),
};

/** Extension entry point: register `/router-probe`, which writes `router-probe.json` in the cwd. */
export default function (pi) {
	pi.registerCommand("router-probe", {
		description: "Measure stock virtual-model routing, settle and failure behavior with synthetic responses",
		handler: async () => {
			// Worlds live under the cwd, which `run.mjs` creates in its owned scratch and removes afterwards.
			const root = join(process.cwd(), "worlds");
			await mkdir(root);
			// Rewritten after every scenario so a supervisor kill still leaves a partial record.
			const save = (results) =>
				writeFile(
					join(process.cwd(), "router-probe.json"),
					JSON.stringify({ stockVersion: VERSION, scenarios: results }, null, 1),
				);
			await runScenarios(scenarios, root, save);
		},
	});
}
