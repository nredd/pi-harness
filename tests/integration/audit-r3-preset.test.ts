import { spawn } from "node:child_process";
import { readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import {
	type AgentSessionRuntime,
	type ExtensionFactory,
	runPrintMode,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { createHarness, fauxAssistantMessage, registerFauxProvider } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { STATUS } from "@nredd/pi-test-lib/terminal";
import { build } from "esbuild";
import { expect, test, vi } from "vitest";
import { USAGE_CHANNEL } from "../../packages/preset/src/footer-quota.ts";
import { createExpandedFooter } from "../../packages/preset/src/index.ts";
import { createSubscriptionRouter } from "../../packages/subscription-router/src/index.ts";
import {
	type UsageGetOptions,
	UsageService,
	type UsageSnapshot,
} from "../../packages/subscription-router/src/usage.ts";

function usageSnapshot(provider: "anthropic" | "openai-codex", used: readonly [number, number], now: number) {
	const names = provider === "anthropic" ? ["five_hour", "seven_day"] : ["5h", "7d"];
	return {
		provider,
		status: "available",
		expiresAt: now + 3_600_000,
		windows: names.map((name, i) => ({ name, scope: "provider", usedPercent: used[i] })),
	};
}

class UsageBus {
	anthropic: readonly [number, number] | undefined = [20, 40];
	codex: readonly [number, number] | undefined = [30, 50];
	mode: "ok" | "hang" | "error" = "ok";
	ready = false;
	requests: { at: number; ready: boolean; refresh: unknown; reply: (body?: unknown) => void }[] = [];
	private readonly firstRequest = deferred<void>();
	readonly clock: FakeClock;

	constructor(clock: FakeClock) {
		this.clock = clock;
	}

	private envelope(): unknown {
		return {
			success: true,
			data: {
				snapshots: [
					...(this.anthropic ? [usageSnapshot("anthropic", this.anthropic, this.clock.now())] : []),
					...(this.codex ? [usageSnapshot("openai-codex", this.codex, this.clock.now())] : []),
				],
				blocks: [],
			},
		};
	}

	private emit: ((channel: string, body: unknown) => void) | undefined;
	readonly extension: ExtensionFactory = (pi) => {
		this.emit = (channel, body) => pi.events.emit(channel, body);
		const off = pi.events.on(USAGE_CHANNEL, (raw: unknown) => {
			const request = raw as { requestId: string; refresh?: unknown };
			const reply = (body: unknown = this.envelope()) =>
				this.emit?.(`${USAGE_CHANNEL}:reply:${request.requestId}`, body);
			this.requests.push({ at: this.clock.now(), ready: this.ready, refresh: request.refresh, reply });
			this.firstRequest.resolve();
			if (this.mode === "ok") reply();
			else if (this.mode === "error") reply({ success: false, error: "fixture failure" });
		});
		pi.on("session_start", (_event, ctx) => {
			this.ready = true;
			ctx.ui.setStatus("fixture", STATUS);
		});
		pi.on("session_shutdown", () => {
			this.ready = false;
			off();
		});
	};

	waitForFirstRequest(): Promise<void> {
		return this.firstRequest.promise;
	}
}

const marker = "preset:footer-request";

test("preset repeated TUI turns persist markers without presenting or sending them", async ({ onTestFinished }) => {
	const root = makeTestTempDir("audit-r3-preset-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createExpandedFooter()],
	});
	const outgoing: string[] = [];
	host.harness.setResponses(
		["one", "two"].map((word) => (context) => {
			outgoing.push(JSON.stringify(context));
			return fauxAssistantMessage(`synthetic-answer-${word}`);
		}),
	);
	try {
		await host.submit("synthetic-question-one");
		await host.submit("synthetic-question-two");
		const rows = host.viewport().join("\n");
		expect(rows).toContain("synthetic-answer-two");
		expect(rows).not.toContain(marker);
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		const entries = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(entries.filter((entry) => entry.type === "custom" && entry.customType === marker)).toHaveLength(2);
		expect(outgoing).toHaveLength(2);
		for (const request of outgoing) expect(request).not.toContain(marker);
		host.resize(50, 30);
		await host.settle();
		expect(host.viewport().join("\n")).not.toContain(marker);
		await host.harness.session.reload();
		expect(JSON.stringify(manager.getBranch())).toContain(marker);
		host.harness.setResponses([
			(context) => {
				outgoing.push(JSON.stringify(context));
				return fauxAssistantMessage("synthetic-after-reload");
			},
		]);
		await host.submit("synthetic-question-after-reload");
		expect(host.viewport().join("\n")).toContain("synthetic-after-reload");
		expect(outgoing).toHaveLength(3);
		expect(outgoing[2]).not.toContain(marker);
	} finally {
		await host.dispose();
	}
}, 20_000);

test("preset handles empty and error turns without leaking its marker", async ({ onTestFinished }) => {
	const root = makeTestTempDir("audit-r3-error-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createExpandedFooter()],
	});
	const outgoing: string[] = [];
	host.harness.setResponses([
		(context) => {
			outgoing.push(JSON.stringify(context));
			return fauxAssistantMessage([]);
		},
		(context) => {
			outgoing.push(JSON.stringify(context));
			return fauxAssistantMessage([], { stopReason: "error", errorMessage: "synthetic-provider-error" });
		},
		(context) => {
			outgoing.push(JSON.stringify(context));
			return fauxAssistantMessage("synthetic-recovery");
		},
	]);
	try {
		await host.submit("synthetic-empty-question");
		await host.submit("synthetic-error-question");
		expect(host.viewport().join("\n")).toContain("synthetic-provider-error");
		expect(host.viewport().join("\n")).not.toContain(marker);
		await host.submit("synthetic-recovery-question");
		expect(host.viewport().join("\n")).toContain("synthetic-recovery");
		for (const request of outgoing) expect(request).not.toContain(marker);
		expect(outgoing).toHaveLength(3);
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		const entries = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(entries.filter((entry) => entry.type === "custom" && entry.customType === marker)).toHaveLength(3);
	} finally {
		await host.dispose();
	}
}, 20_000);

test("preset marker stays hidden while a real TUI turn is in flight", async ({ onTestFinished }) => {
	const root = makeTestTempDir("audit-r3-stream-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createExpandedFooter()],
	});
	const started = deferred();
	const release = deferred();
	let outgoing = "";
	host.harness.setResponses([
		async (context) => {
			outgoing = JSON.stringify(context);
			started.resolve();
			await release.promise;
			return fauxAssistantMessage("synthetic-stream-answer");
		},
	]);
	try {
		const turn = host.submit("synthetic-stream-question");
		await started.promise;
		await host.settle();
		expect(host.viewport().join("\n")).not.toContain(marker);
		expect(outgoing).not.toContain(marker);
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		expect(readFileSync(file, "utf8")).toContain(marker);
		release.resolve();
		await turn;
		expect(host.viewport().join("\n")).toContain("synthetic-stream-answer");
	} finally {
		release.resolve();
		await host.dispose();
	}
}, 20_000);

test("preset usage events stay outside transcript, session and requests", async ({ onTestFinished }) => {
	const root = makeTestTempDir("audit-r3-usage-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const clock = new FakeClock();
	const bus = new UsageBus(clock);
	bus.anthropic = [42, 42];
	const settings: NonNullable<Parameters<typeof createInteractiveHarness>[0]["settings"]> & {
		piHarness: { footer: string };
	} = { piHarness: { footer: "full" } };
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		columns: 120,
		settings,
		extensionFactories: [createExpandedFooter({ clock }), bus.extension],
	});
	let outgoing = "";
	host.harness.setResponses([
		(context) => {
			outgoing = JSON.stringify(context);
			return fauxAssistantMessage("synthetic-usage-answer");
		},
	]);
	try {
		await host.settle();
		clock.advance(0);
		await bus.waitForFirstRequest();
		await host.settle();
		expect(bus.requests).toHaveLength(1);
		expect(host.viewport().join("\n")).toContain("58%");
		await host.submit("synthetic-usage-question");
		const rows = host.viewport().join("\n");
		expect(rows).toContain("synthetic-usage-answer");
		bus.anthropic = undefined;
		bus.codex = undefined;
		clock.advance(60_000);
		await host.settle();
		expect(bus.requests).toHaveLength(2);
		bus.mode = "error";
		clock.advance(60_000);
		await host.settle();
		expect(bus.requests).toHaveLength(3);
		bus.mode = "hang";
		clock.advance(60_000);
		clock.advance(12_000);
		await host.settle();
		expect(bus.requests).toHaveLength(4);
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-after-timeout");
			},
		]);
		await host.submit("synthetic-after-timeout-question");
		expect(host.viewport().join("\n")).not.toContain("router:rpc:usage");
		expect(outgoing).not.toContain("router:rpc:usage");
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		expect(readFileSync(file, "utf8")).not.toContain("router:rpc:usage");
	} finally {
		await host.dispose();
	}
}, 20_000);

test("stock RPC mode does not mount the preset footer or persist its marker", async ({ onTestFinished }) => {
	const root = makeTestTempDir("audit-r3-rpc-", onTestFinished);
	const repo = join(import.meta.dirname, "../..");
	const probe = join(root, "rpc-probe.mjs");
	symlinkSync(join(repo, "node_modules"), join(root, "node_modules"), "dir");
	const requestFile = join(root, "request.json");
	const sessionPathFile = join(root, "session-path");
	const code = `
		import { writeFileSync } from "node:fs";
		import { join } from "node:path";
		import { SessionManager, runRpcMode } from "@earendil-works/pi-coding-agent";
		import { createHarness, fauxAssistantMessage } from ${JSON.stringify(join(repo, "packages/test-lib/src/harness.ts"))};
		import { createExpandedFooter } from ${JSON.stringify(join(repo, "packages/preset/src/index.ts"))};
		const root = ${JSON.stringify(root)};
		const manager = SessionManager.create(root, join(root, "sessions"));
		const harness = await createHarness({ cwd: root, sessionManager: manager, extensionFactories: [createExpandedFooter()] });
		harness.setResponses([(context) => { writeFileSync(${JSON.stringify(requestFile)}, JSON.stringify(context)); return fauxAssistantMessage("synthetic-rpc-answer"); }]);
		writeFileSync(${JSON.stringify(sessionPathFile)}, manager.getSessionFile());
		await runRpcMode({ session: harness.session, setRebindSession() {}, takeUnreportedDiagnostics: () => [], dispose: async () => harness.cleanup() });
	`;
	await build({
		stdin: { contents: code, resolveDir: repo, loader: "ts" },
		outfile: probe,
		bundle: true,
		platform: "node",
		format: "esm",
		packages: "external",
		logLevel: "silent",
	});
	const child = spawn(process.execPath, [probe], {
		cwd: repo,
		stdio: ["pipe", "pipe", "pipe"],
	});
	onTestFinished(() => {
		if (child.exitCode === null && child.signalCode === null) child.kill();
	});
	let stdout = "";
	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		stderr += chunk;
	});
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		stdout += chunk;
		if (stdout.includes('"type":"agent_end"')) child.stdin.end();
	});
	child.stdin.write(`${JSON.stringify({ id: "audit", type: "prompt", message: "synthetic-rpc-question" })}\n`);
	const status = await new Promise<number | null>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", resolve);
	});
	expect(stderr).toBe("");
	expect(status).toBe(0);
	expect(
		stdout
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line)),
	).toEqual(expect.arrayContaining([expect.objectContaining({ type: "response", id: "audit", success: true })]));
	expect(stdout).toContain("synthetic-rpc-answer");
	expect(stdout).not.toContain(marker);
	expect(readFileSync(requestFile, "utf8")).not.toContain(marker);
	const sessionFile = readFileSync(sessionPathFile, "utf8");
	expect(readFileSync(sessionFile, "utf8")).not.toContain(marker);
}, 20_000);

for (const mode of ["text", "json"] as const) {
	test(`preset does not mount footer or persist markers in stock ${mode} mode`, async ({ onTestFinished }) => {
		const root = makeTestTempDir("audit-r3-headless-", onTestFinished);
		const manager = SessionManager.create(root, join(root, "sessions"));
		const harness = await createHarness({
			cwd: root,
			sessionManager: manager,
			extensionFactories: [createExpandedFooter()],
		});
		let outgoing = "";
		harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-headless-answer");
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
		let stderr = "";
		const stderrWriter = ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
			stderr += String(chunk);
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			if (typeof done === "function") done();
			return true;
		}) as typeof process.stderr.write;
		const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(stderrWriter);
		const runtime = {
			session: harness.session,
			setRebindSession() {},
			takeUnreportedDiagnostics: () => [],
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;
		try {
			expect(await runPrintMode(runtime, { mode, initialMessage: "synthetic-headless-question" })).toBe(0);
			expect(stdout).toContain("synthetic-headless-answer");
			expect(stdout).not.toContain(marker);
			expect(stderr).not.toContain(marker);
			expect(outgoing).not.toContain(marker);
			const file = manager.getSessionFile();
			if (!file) throw new Error("Missing session file");
			expect(readFileSync(file, "utf8")).not.toContain(marker);
		} finally {
			spy.mockRestore();
			stderrSpy.mockRestore();
			harness.cleanup();
		}
	}, 20_000);
}

test("preset handles token-by-token streaming updates, model_select, and session_shutdown without leaking", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-r3-tokens-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const faux = registerFauxProvider({
		models: [{ id: "synthetic-a" }, { id: "synthetic-b" }],
		tokensPerSecond: 1000,
		tokenSize: { min: 4, max: 6 },
	});
	onTestFinished(() => faux.unregister());
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		fauxProvider: faux,
		extensionFactories: [createExpandedFooter()],
	});
	const stderr: string[] = [];
	const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((
		chunk: string | Uint8Array,
		encodingOrCallback?: unknown,
		callback?: unknown,
	) => {
		stderr.push(String(chunk));
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		if (typeof done === "function") done();
		return true;
	}) as typeof process.stderr.write);
	const outgoing: string[] = [];
	const messageUpdates: number[] = [];
	host.harness.session.subscribe((event) => {
		if (event.type === "message_update") messageUpdates.push(1);
	});
	faux.setResponses([
		(context) => {
			outgoing.push(JSON.stringify(context));
			return fauxAssistantMessage("synthetic-token-by-token-streamed-response-one");
		},
		(context) => {
			outgoing.push(JSON.stringify(context));
			return fauxAssistantMessage("synthetic-after-model-switch-two");
		},
	]);
	try {
		await host.submit("synthetic-token-question");
		expect(messageUpdates.length).toBeGreaterThan(2);
		expect(host.viewport().join("\n")).toContain("synthetic-token-by-token-streamed-response-one");
		expect(host.viewport().join("\n")).not.toContain(marker);
		const modelB = faux.getModel("synthetic-b");
		if (!modelB) throw new Error("Missing second faux model");
		await host.harness.session.setModel(modelB);
		await host.settle();
		await host.submit("synthetic-after-switch-question");
		expect(host.viewport().join("\n")).toContain("synthetic-after-model-switch-two");
		expect(host.viewport().join("\n")).not.toContain(marker);
		for (const req of outgoing) expect(req).not.toContain(marker);
		expect(stderr.join("")).toBe("");
	} finally {
		stderrSpy.mockRestore();
		await host.dispose();
	}
}, 20_000);

test("real subscription-router answers preset footer router:rpc:usage without transcript or request leak", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-r3-real-router-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const clock = new FakeClock(Date.parse("2030-01-01T00:00:00Z"));
	class CachedUsage extends UsageService {
		readonly snapshots = new Map<string, UsageSnapshot>();
		constructor() {
			super({
				now: clock.now,
				fetch: async () => {
					throw new Error("audit must not fetch usage");
				},
				getAccessToken: async () => {
					throw new Error("audit must not read credentials");
				},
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
					retrievedAt: clock.now(),
					expiresAt: clock.now(),
				}
			);
		}
	}
	const usage = new CachedUsage();
	usage.snapshots.set("synthetic-quota", {
		provider: "synthetic-quota",
		status: "available",
		windows: [
			{
				name: "weekly",
				usedPercent: 42,
				scope: "provider",
				resetAt: clock.now() + 3_600_000,
				durationMs: 3_600_000,
			},
		],
		retrievedAt: clock.now(),
		expiresAt: clock.now() + 60_000,
	});
	const faux = registerFauxProvider({ provider: "synthetic-quota", models: [{ id: "synth-1" }] });
	onTestFinished(() => faux.unregister());
	const router = createSubscriptionRouter({
		now: clock.now,
		usage,
		config: {
			ok: true,
			profiles: [{ id: "default", name: "Default", chain: [{ provider: "synthetic-quota", id: "synth-1" }] }],
			providers: {
				"synthetic-quota": {
					label: { full: "SynthQuota", compact: "SQ" },
				},
			},
			auto: true,
		},
	});
	const settings: NonNullable<Parameters<typeof createInteractiveHarness>[0]["settings"]> & {
		piHarness: { footer: string };
	} = { piHarness: { footer: "full" } };
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		fauxProvider: faux,
		columns: 120,
		settings,
		extensionFactories: [createExpandedFooter({ clock }), router],
	});
	let outgoing = "";
	faux.setResponses([
		(context) => {
			outgoing = JSON.stringify(context);
			return fauxAssistantMessage("synthetic-router-footer-answer");
		},
	]);
	try {
		await host.settle();
		clock.advance(0);
		await host.settle();
		await vi.waitFor(
			async () => {
				await host.settle();
				expect(host.viewport().join("\n")).toContain("58%");
			},
			{ timeout: 5_000, interval: 20 },
		);
		await host.submit("synthetic-router-footer-question");
		expect(host.viewport().join("\n")).toContain("synthetic-router-footer-answer");
		expect(host.viewport().join("\n")).not.toContain("router:rpc:usage");
		expect(outgoing).not.toContain("router:rpc:usage");
		expect(outgoing).not.toContain(marker);
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		const persisted = readFileSync(file, "utf8");
		expect(persisted).not.toContain("router:rpc:usage");
		await host.harness.session.reload();
		clock.advance(0);
		await host.settle();
		expect(host.viewport().join("\n")).toContain("58%");
	} finally {
		await host.dispose();
	}
}, 20_000);
