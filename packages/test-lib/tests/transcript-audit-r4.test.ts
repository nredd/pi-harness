import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { type AgentSessionRuntime, runPrintMode, runRpcMode, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { registerCollector } from "../../subscription-router/src/collectors.ts";
import type { ConfigResult, Profile } from "../../subscription-router/src/config.ts";
import { ProviderDenialLatch } from "../../subscription-router/src/exhaustion.ts";
import { createSubscriptionRouter } from "../../subscription-router/src/index.ts";
import { type UsageGetOptions, UsageService, type UsageSnapshot } from "../../subscription-router/src/usage.ts";
import { FakeClock } from "../src/clock.ts";
import { createHarness, fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "../src/harness.ts";
import { createInteractiveHarness } from "../src/interactive.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";
import { runStockRpc } from "./stock-rpc-support.ts";

class Clock extends FakeClock {
	constructor() {
		super(Date.parse("2030-01-01T00:00:00Z"));
	}
}

/** Cached snapshots through production formatting; never fetches or reads credentials. */
class CachedUsage extends UsageService {
	readonly snapshots = new Map<string, UsageSnapshot>();
	constructor(readonly clock: Clock) {
		super({
			now: clock.now,
			fetch: async () => {
				throw new Error("r4 audit must not fetch usage");
			},
			getAccessToken: async () => {
				throw new Error("r4 audit must not read credentials");
			},
		});
	}
	set(provider: string, usedPercent: number, status: UsageSnapshot["status"] = "available"): void {
		this.snapshots.set(provider, {
			provider,
			status,
			windows: [
				{
					name: "weekly",
					usedPercent,
					scope: "provider",
					resetAt: this.clock.now() + 3_600_000,
					durationMs: 3_600_000,
				},
			],
			retrievedAt: this.clock.now(),
			expiresAt: this.clock.now() + 60_000,
		});
	}
	override peek(provider: string): UsageSnapshot | undefined {
		return this.snapshots.get(provider);
	}
	override async get(_ctx: unknown, provider: string, _options: UsageGetOptions = {}): Promise<UsageSnapshot> {
		return (
			this.peek(provider) ?? {
				provider,
				status: "unavailable",
				windows: [],
				retrievedAt: this.clock.now(),
				expiresAt: this.clock.now(),
			}
		);
	}
}

/** Synthetic chain on a synthetic faux provider; `CachedUsage` never fetches or reads credentials. */
const PROFILE: Profile = { id: "spike", name: "Spike", chain: [{ provider: "spike-a", id: "sonnet-a" }] };

function setup(
	config?: ConfigResult,
	extra: Partial<NonNullable<Parameters<typeof createSubscriptionRouter>[0]>> = {},
) {
	const clock = new Clock();
	const usage = new CachedUsage(clock);
	usage.set("spike-a", 30);
	const faux = registerFauxProvider({ provider: "spike-a", models: [{ id: "sonnet-a" }] });
	const factory = createSubscriptionRouter({
		config: config ?? { ok: true, profiles: [PROFILE] },
		usage,
		now: clock.now,
		...extra,
	});
	return { usage, faux, factory };
}

async function interactive(
	onTestFinished: (fn: () => void) => void,
	config?: ConfigResult,
	extra: Partial<NonNullable<Parameters<typeof createSubscriptionRouter>[0]>> = {},
	collect = true,
) {
	const root = makeTestTempDir("transcript-r4-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	if (collect)
		onTestFinished(registerCollector({ provider: "spike-a", kind: "custom", read: async () => ({ windows: [] }) }));
	const { usage, faux, factory } = setup(config, extra);
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		fauxProvider: faux,
		allowedToolNames: ["subscription_usage"],
		extensionFactories: [factory],
	});
	// A tall terminal so whole notify rows stay inside the viewport.
	host.resize(120, 400);
	await host.settle();
	const requests: { prompt: string; all: string }[] = [];
	const answer = (text: string) => (context: unknown) => {
		requests.push({ prompt: host.harness.session.agent.state.systemPrompt, all: JSON.stringify(context) });
		return fauxAssistantMessage(text);
	};
	const file = () => {
		const path = manager.getSessionFile();
		// Stock writes the file only once an assistant message exists.
		return path && existsSync(path) ? readFileSync(path, "utf8") : "";
	};
	return { host, manager, usage, faux, requests, answer, file, screen: () => host.viewport().join("\n") };
}

afterEach(() => {
	vi.restoreAllMocks();
});

test("buffered denial-store diagnostics use stock TUI notifications, not session or prompt", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-r4-denial-", onTestFinished);
	const tracker = new ProviderDenialLatch(join(root, "x".repeat(1024)));
	const store = "subscription-router: denial store unavailable; routing blocked.";
	const marker = "subscription-router: denial marker could not be saved; other processes may not be blocked.";
	expect(tracker.isDenied("before-start")).toBe(true);
	expect(tracker.deny("before-start")).toBe(true);
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	const t = await interactive(onTestFinished, undefined, { tracker });
	try {
		expect(t.screen()).toContain(store);
		expect(t.screen()).toContain(marker);
		t.host.harness.setResponses([t.answer("synthetic-r4-answer")]);
		await t.host.submit("synthetic-r4-question");
		expect(t.file()).not.toContain(store);
		expect(t.file()).not.toContain(marker);
		expect(t.requests[0]?.all).not.toContain(store);
		expect(t.requests[0]?.all).not.toContain(marker);
		expect(stderr.mock.calls.map((call) => String(call[0])).join("")).not.toContain("subscription-router:");
	} finally {
		await t.host.dispose();
		stderr.mockRestore();
	}
});

test.each(["text", "json"] as const)("buffered denial diagnostics use stderr in stock print %s", async (mode) => {
	const root = makeTestTempDir("transcript-r4-print-denial-", onTestFinished);
	const tracker = new ProviderDenialLatch(join(root, "x".repeat(1024)));
	const store = "subscription-router: denial store unavailable; routing blocked.";
	const marker = "subscription-router: denial marker could not be saved; other processes may not be blocked.";
	expect(tracker.isDenied("before-start")).toBe(true);
	expect(tracker.deny("before-start")).toBe(true);
	const faux = registerFauxProvider([{ name: `audit-r4-denial-${mode}` }]);
	const harness = await createHarness({
		model: faux.models[0],
		faux,
		extensionFactories: [setup(undefined, { tracker }).factory],
	});
	harness.setResponses([fauxAssistantMessage("synthetic-denial-answer")]);
	let stdout = "";
	const out = vi.spyOn(process.stdout, "write").mockImplementation(((
		chunk: string | Uint8Array,
		...rest: unknown[]
	) => {
		stdout += String(chunk);
		for (const arg of rest) if (typeof arg === "function") (arg as () => void)();
		return true;
	}) as typeof process.stdout.write);
	const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	const runtime = {
		session: harness.session,
		setRebindSession() {},
		takeUnreportedDiagnostics: () => [],
		dispose: async () => {},
	} as unknown as AgentSessionRuntime;
	try {
		expect(await runPrintMode(runtime, { mode, initialMessage: "hello" })).toBe(0);
		expect(stdout).toContain("synthetic-denial-answer");
		expect(err.mock.calls.map((call) => String(call[0]))).toEqual([`${store}\n`, `${marker}\n`]);
		expect(stdout).not.toContain(store);
		expect(stdout).not.toContain(marker);
		expect(JSON.stringify(harness.sessionManager.getEntries())).not.toContain(store);
	} finally {
		out.mockRestore();
		err.mockRestore();
		harness.cleanup();
		faux.unregister();
	}
});

test("/router status: notify row is transient, survives resize, never persisted, never requested", async ({
	onTestFinished,
}) => {
	const t = await interactive(onTestFinished);
	try {
		await t.host.submit("/router status");
		expect(t.screen()).toContain("spike-a");
		expect(t.screen()).toContain("router/spike");
		t.host.resize(90, 30);
		await t.host.settle();
		expect(t.screen()).toContain("spike-a");
		await t.host.submit("/router status");
		t.host.harness.setResponses([t.answer("synthetic-r4-answer")]);
		await t.host.submit("synthetic-r4-question");
		expect(t.screen()).toContain("synthetic-r4-answer");
		const persisted = t.file();
		expect(persisted).not.toContain("router/spike");
		expect(persisted).not.toContain("Cached fresh-dispatch");
		const request = t.requests[0];
		expect(request?.all).not.toContain("router/spike");
		await t.host.harness.session.reload();
		await t.host.settle();
		expect(t.screen()).toContain("synthetic-r4-answer");
		// Observed: stock reload keeps live notification rows (they are not session-derived).
		expect(t.screen()).toContain("router/spike");
	} finally {
		await t.host.dispose();
	}
});

const systemEntries = (raw: string) =>
	raw
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line))
		.filter((entry) => entry.message?.role === "system");

test("before_agent_start usage section: request + stock system-message session entry, never a transcript row", async ({
	onTestFinished,
}) => {
	const t = await interactive(onTestFinished);
	try {
		t.host.harness.setResponses([t.answer("synthetic-r4-answer"), t.answer("synthetic-r4-answer-2")]);
		await t.host.submit("synthetic-r4-question");
		expect(t.requests[0]?.prompt).toContain("Treat usage as decision support");
		expect(t.requests[0]?.prompt).toContain("spike-a");
		expect(t.screen()).not.toContain("Treat usage as decision support");
		// Stock 1.10 persists the whole sectioned system prompt, including `subscription_usage`, as a session entry.
		const first = systemEntries(t.file());
		expect(first.length).toBe(1);
		expect(Object.keys(first[0].message.sections)).toContain("subscription_usage");
		expect(JSON.stringify(first[0].message.sections.subscription_usage)).toContain("Treat usage as decision support");
		// Repeat: rebuilt per turn, never accumulated inside one request.
		await t.host.submit("synthetic-r4-question-2");
		expect(t.requests[1]?.prompt.split("Treat usage as decision support").length).toBe(2);
		expect(t.screen()).not.toContain("Treat usage as decision support");
		// One system message per request: earlier persisted system entries are not replayed.
		expect(t.requests[1]?.all.split('"role":"system"').length).toBe(2);
		expect(t.requests[1]?.all.split("Treat usage as decision support").length).toBe(2);
	} finally {
		await t.host.dispose();
	}
});

const OLD = "synthetic-r4-";

test("/router subcommands: every notify is a transient row, nothing persisted or requested", async ({
	onTestFinished,
}) => {
	const t = await interactive(onTestFinished);
	try {
		const cases: [string, string][] = [
			["/router explain", "expected explain <profile>"],
			["/router explain nope", "unknown profile 'nope'"],
			["/router explain spike", "Cached fresh-dispatch forecast router/spike"],
			["/router explain spike --json", '"chosen"'],
			["/router reset", "cleared LOCAL provider denials"],
			["/router bogus", 'unknown action "bogus"'],
			["/router refresh", "spike-a: weekly"],
		];
		for (const [command, expected] of cases) {
			await t.host.submit(command);
			expect(t.screen(), command).toContain(expected);
		}
		t.host.resize(60, 24);
		await t.host.settle();
		t.host.harness.setResponses([t.answer(`${OLD}answer`)]);
		await t.host.submit(`${OLD}question`);
		const persisted = t.file();
		for (const marker of ["unknown action", "cleared LOCAL", "Cached fresh-dispatch", "unknown profile"]) {
			expect(persisted).not.toContain(marker);
			expect(t.requests[0]?.all).not.toContain(marker);
		}
	} finally {
		await t.host.dispose();
	}
});

test("session_start notifies: config rejection and empty automatic tiers are transient rows", async ({
	onTestFinished,
}) => {
	const bad = await interactive(onTestFinished, { ok: false, error: "synthetic-bad-config" });
	try {
		expect(bad.screen()).toContain("subscription-router: ignoring config. synthetic-bad-config");
		bad.host.harness.setResponses([bad.answer(`${OLD}answer`)]);
		await bad.host.submit(`${OLD}question`);
		expect(bad.file()).not.toContain("synthetic-bad-config");
		expect(bad.requests[0]?.all).not.toContain("synthetic-bad-config");
	} finally {
		await bad.host.dispose();
	}
	const empty = await interactive(onTestFinished, { ok: true, profiles: [], auto: true });
	try {
		expect(empty.screen()).toContain("No available models match the router tiers.");
		expect(empty.file()).not.toContain("No available models");
	} finally {
		await empty.host.dispose();
	}
});

test("subscription_usage tool: default tool row, persisted tool result, replayed into the next request", async ({
	onTestFinished,
}) => {
	const t = await interactive(onTestFinished);
	try {
		t.host.harness.setResponses([
			fauxAssistantMessage([fauxToolCall("subscription_usage", { provider: "spike-a" })], { stopReason: "toolUse" }),
			t.answer(`${OLD}answer`),
		]);
		await t.host.submit(`${OLD}question`);
		expect(t.screen()).toContain("spike-a: weekly 30% used");
		expect(t.screen()).toContain("subscription_usage");
		expect(t.file()).toContain('"toolName":"subscription_usage"');
		expect(t.file()).toContain("spike-a: weekly 30% used");
		expect(t.requests[0]?.all).toContain("spike-a: weekly 30% used");
	} finally {
		await t.host.dispose();
	}
});

test("empty usage: no collected providers emits no prompt section and the tool reports none", async ({
	onTestFinished,
}) => {
	const t = await interactive(onTestFinished, { ok: true, profiles: [] }, {}, false);
	try {
		t.host.harness.setResponses([
			fauxAssistantMessage([fauxToolCall("subscription_usage", {})], { stopReason: "toolUse" }),
			t.answer(`${OLD}answer`),
		]);
		await t.host.submit(`${OLD}question`);
		expect(t.screen()).toContain("No subscription providers in use.");
		expect(t.requests[0]?.prompt).not.toContain("Treat usage as decision support");
		expect(systemEntries(t.file())[0]?.message.sections.subscription_usage).toBeUndefined();
	} finally {
		await t.host.dispose();
	}
});

test("denial store failure: notifications are transient and routing stays fail-closed", async ({ onTestFinished }) => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const root = makeTestTempDir("transcript-r4-store-", onTestFinished);
	mkdirSync(join(root, "blocker"), { mode: 0o000 });
	onTestFinished(() => chmodSync(join(root, "blocker"), 0o700));
	const tracker = new ProviderDenialLatch(join(root, "blocker", "denials"));
	const t = await interactive(onTestFinished, undefined, { tracker });
	try {
		expect(tracker.isDenied("spike-a")).toBe(true);
		expect(tracker.isDenied("spike-a")).toBe(true);
		expect(warn).not.toHaveBeenCalled();
		expect(t.screen()).toContain("subscription-router: denial store unavailable; routing blocked.");
		await t.host.submit("/router status");
		expect(t.screen()).toContain("denied providers: spike-a");
		expect(t.file()).not.toContain("denial store");
		expect(tracker.deny("never-seen")).toBe(true);
		await t.host.settle();
		expect(t.screen()).toContain("subscription-router: denial marker could not be saved");
		expect(warn).not.toHaveBeenCalled();
	} finally {
		await t.host.dispose();
	}
});

async function routed(t: Awaited<ReturnType<typeof interactive>>) {
	const { session } = t.host.harness;
	const model = t.faux.getModel();
	session.modelRuntime.registerProvider(model.provider, {
		baseUrl: model.baseUrl,
		api: t.faux.api,
		models: t.faux.models,
		apiKey: "faux",
	});
	const router = session.modelRuntime.getModel("router", "spike");
	if (!router) throw new Error("router/spike not registered");
	await session.setModel(router);
}

const decisionEntries = (raw: string) =>
	raw
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line))
		.filter((entry) => entry.type === "custom" && entry.customType === "router:decision");

test("router:decision appendEntry: session-only custom entry, no row, no request, deduped on repeat", async ({
	onTestFinished,
}) => {
	const t = await interactive(onTestFinished);
	try {
		await routed(t);
		t.host.harness.setResponses([t.answer(`${OLD}answer`), t.answer(`${OLD}answer-2`)]);
		await t.host.submit(`${OLD}question`);
		await t.host.submit(`${OLD}question-2`);
		expect(t.screen()).toContain(`${OLD}answer-2`);
		for (const marker of ["router:decision", "candidates", "ordered"]) expect(t.screen()).not.toContain(marker);
		const entries = decisionEntries(t.file());
		expect(entries).toHaveLength(1);
		expect(entries[0].data.chosen).toBe("spike-a/sonnet-a");
		for (const request of t.requests) {
			expect(request.all).not.toContain("router:decision");
			expect(request.all).not.toContain('"candidates"');
		}
		t.host.resize(80, 20);
		await t.host.settle();
		await t.host.harness.session.reload();
		await t.host.settle();
		expect(t.screen()).not.toContain("router:decision");
		await t.host.submit("/router status");
		expect(t.screen()).toContain("spike-a/sonnet-a");
	} finally {
		await t.host.dispose();
	}
});

test("all providers denied: refusal is a stock assistant error row and entry, not a router row", async ({
	onTestFinished,
}) => {
	const tracker = new ProviderDenialLatch(join(makeTestTempDir("transcript-r4-deny-", onTestFinished), "d"));
	tracker.deny("spike-a");
	const t = await interactive(onTestFinished, undefined, { tracker });
	try {
		await routed(t);
		t.host.harness.setResponses([t.answer(`${OLD}never`)]);
		await t.host.submit(`${OLD}question`);
		expect(t.requests).toHaveLength(0);
		const screen = t.screen();
		expect(screen).toMatch(/Error|error|denied|No available/);
		const assistant = t
			.file()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line))
			.filter((e) => e.message?.role === "assistant");
		expect(assistant).toHaveLength(1);
		expect(assistant[0].message.stopReason).toBe("error");
		expect(assistant[0].message.errorMessage).toContain("every model is unavailable");
		expect(screen).toContain("every model is unavailable");
		// Next request: the stock context still carries the errored turn (wire conversion, not this extension, drops it)
		// and a second system message holding the refreshed usage section.
		await t.host.submit("/router reset");
		t.host.harness.setResponses([t.answer(`${OLD}after`)]);
		await t.host.submit(`${OLD}retry`);
		expect(t.requests).toHaveLength(1);
		expect(t.requests[0]?.all).toContain("every model is unavailable");
		expect(t.requests[0]?.all.split("Treat usage as decision support").length).toBe(3);
	} finally {
		await t.host.dispose();
	}
});

for (const mode of ["text", "json"] as const) {
	test(`stock ${mode} mode: router notifies emit nothing; usage section only in JSON system event`, async ({
		onTestFinished,
	}) => {
		const root = makeTestTempDir("transcript-r4-print-", onTestFinished);
		const manager = SessionManager.create(root, join(root, "sessions"));
		onTestFinished(registerCollector({ provider: "spike-a", kind: "custom", read: async () => ({ windows: [] }) }));
		const { faux, factory } = setup({ ok: false, error: "synthetic-bad-config" });
		const harness = await createHarness({
			cwd: root,
			sessionManager: manager,
			fauxProvider: faux,
			extensionFactories: [factory],
		});
		let outgoing = "";
		harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
		let stdout = "";
		const writer = ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
			stdout += String(chunk);
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			if (typeof done === "function") done();
			return true;
		}) as typeof process.stdout.write;
		const spy = vi.spyOn(process.stdout, "write").mockImplementation(writer);
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const runtime = {
			session: harness.session,
			setRebindSession() {},
			takeUnreportedDiagnostics: () => [],
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;
		try {
			// `/router status` is a command: its notify is a no-op in print and JSON mode.
			expect(await runPrintMode(runtime, { mode, initialMessage: "/router status" })).toBe(0);
			expect(stdout).not.toContain("router/spike");
			expect(stdout).not.toContain("synthetic-bad-config");
			stdout = "";
			expect(await runPrintMode(runtime, { mode, initialMessage: "synthetic-question" })).toBe(0);
			expect(stdout).toContain("synthetic-answer");
			expect(stdout).not.toContain("synthetic-bad-config");
			// JSON mode streams stock's system message event, which carries the `subscription_usage` section.
			expect(stdout.includes("Treat usage as decision support")).toBe(mode === "json");
			expect(stdout).not.toContain("router:decision");
			expect(outgoing).toContain("Treat usage as decision support");
			expect(outgoing).not.toContain("synthetic-bad-config");
			expect(stderr.mock.calls.map((call) => String(call[0])).join("")).not.toContain("subscription-router");
			const file = manager.getSessionFile();
			if (!file) throw new Error("session file missing");
			const persisted = readFileSync(file, "utf8");
			expect(persisted).not.toContain("synthetic-bad-config");
			expect(persisted).not.toContain("router/spike");
		} finally {
			stderr.mockRestore();
			spy.mockRestore();
			harness.cleanup();
		}
	});
}

test("router status: shared stock RPC reports a transient notice only", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-r4-rpc-shared-", onTestFinished);
	onTestFinished(registerCollector({ provider: "spike-a", kind: "custom", read: async () => ({ windows: [] }) }));
	const { faux, factory } = setup();
	const manager = SessionManager.create(root, join(root, "sessions"));
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		fauxProvider: faux,
		extensionFactories: [factory],
	});
	let request = "";
	harness.setResponses([
		(context) => {
			request = JSON.stringify(context);
			return fauxAssistantMessage("after-router");
		},
	]);
	try {
		const output = await runStockRpc(harness, [
			{
				message: "/router status",
				settled: (o) =>
					o.lines.some((line) => line.method === "notify" && String(line.message).includes("router/spike")),
			},
			{ message: "next", settled: (o) => o.lines.some((line) => line.type === "agent_end") },
		]);
		expect(output.lines.some((line) => line.method === "notify" && String(line.message).includes("router/spike"))).toBe(
			true,
		);
		expect(readFileSync(manager.getSessionFile() as string, "utf8")).not.toContain("router/spike");
		expect(request).not.toContain("router/spike");
	} finally {
		harness.cleanup();
	}
});

test("stock RPC mode: router notify is an extension_ui_request notify frame, never a message or session entry", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-r4-rpc-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	onTestFinished(registerCollector({ provider: "spike-a", kind: "custom", read: async () => ({ windows: [] }) }));
	const tracker = new ProviderDenialLatch(join(root, "x".repeat(1024)));
	const store = "subscription-router: denial store unavailable; routing blocked.";
	const marker = "subscription-router: denial marker could not be saved; other processes may not be blocked.";
	expect(tracker.isDenied("before-start")).toBe(true);
	expect(tracker.deny("before-start")).toBe(true);
	const { faux, factory } = setup({ ok: false, error: "synthetic-bad-config" }, { tracker });
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		fauxProvider: faux,
		extensionFactories: [factory],
	});
	let outgoing = "";
	harness.setResponses([
		(context) => {
			outgoing = JSON.stringify(context);
			return fauxAssistantMessage("synthetic-answer");
		},
	]);
	const frames: string[] = [];
	const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((
		chunk: string | Uint8Array,
		cb?: unknown,
	) => {
		frames.push(String(chunk));
		if (typeof cb === "function") cb();
		return true;
	}) as typeof process.stdout.write);
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
	const stdin = new PassThrough();
	const original = Object.getOwnPropertyDescriptor(process, "stdin");
	Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
	const runtime = {
		session: harness.session,
		setRebindSession() {},
		takeUnreportedDiagnostics: () => [],
		dispose: async () => {},
	} as unknown as AgentSessionRuntime;
	try {
		void runRpcMode(runtime);
		await new Promise((resolve) => setTimeout(resolve, 100));
		stdin.write(`${JSON.stringify({ id: "1", type: "prompt", message: "/router status" })}\n`);
		stdin.write(`${JSON.stringify({ id: "2", type: "prompt", message: "synthetic-question" })}\n`);
		await vi.waitFor(() => expect(frames.join("")).toContain('"agent_settled"'), { timeout: 5000 });
		const all = frames.join("");
		const parsed = all
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
		const ui = parsed.filter((frame) => frame.type === "extension_ui_request");
		expect(ui.map((frame) => [frame.method, frame.notifyType])).toContainEqual(["notify", "error"]);
		expect(JSON.stringify(ui)).toContain("synthetic-bad-config");
		for (const message of [store, marker]) expect(ui.filter((frame) => frame.message === message)).toHaveLength(1);
		expect(JSON.stringify(ui)).toContain("denied providers: spike-a");
		expect(JSON.stringify(parsed.filter((frame) => frame.type !== "extension_ui_request"))).not.toContain(
			"synthetic-bad-config",
		);
		expect(outgoing).not.toContain("synthetic-bad-config");
		expect(outgoing).not.toContain(store);
		expect(outgoing).not.toContain(marker);
		expect(outgoing).not.toContain("weekly 30% used");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		expect(readFileSync(file, "utf8")).not.toContain("synthetic-bad-config");
	} finally {
		stdin.end();
		await vi.waitFor(() => expect(exit).toHaveBeenCalled(), { timeout: 2000 });
		exit.mockRestore();
		if (original) Object.defineProperty(process, "stdin", original);
		stdoutSpy.mockRestore();
		harness.cleanup();
	}
});
