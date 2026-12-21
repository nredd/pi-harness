/** Additional real-host probes for r4 source-only rows: R4-02 (PRT/JSN/RPC), R4-10 (other subcommands), R4-11, R4-14, R4-22, R4-23, R4-24, R4-25, R4-26. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { type AgentSessionRuntime, runPrintMode, runRpcMode, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import { registerCollector } from "../../subscription-router/src/collectors.ts";
import type { ConfigResult, Profile } from "../../subscription-router/src/config.ts";
import { createSubscriptionRouter } from "../../subscription-router/src/index.ts";
import { type UsageGetOptions, UsageService, type UsageSnapshot } from "../../subscription-router/src/usage.ts";
import { bindViewStore } from "../../subscription-router/src/view-store.ts";
import { FakeClock } from "../src/clock.ts";
import { createHarness, fauxAssistantMessage, registerFauxProvider } from "../src/harness.ts";
import { createInteractiveHarness } from "../src/interactive.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";
import { runStockRpc } from "./stock-rpc-support.ts";

class Clock extends FakeClock {
	constructor() {
		super(Date.parse("2030-01-01T00:00:00Z"));
	}
}

class CachedUsage extends UsageService {
	readonly snapshots = new Map<string, UsageSnapshot>();
	constructor(readonly clock: Clock) {
		super({
			now: clock.now,
			fetch: async () => {
				throw new Error("r4 more audit must not fetch usage");
			},
			getAccessToken: async () => {
				throw new Error("r4 more audit must not read credentials");
			},
		});
	}
	set(provider: string, usedPercent: number): void {
		this.snapshots.set(provider, {
			provider,
			status: "available",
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
	override cachedSnapshots(): UsageSnapshot[] {
		return [...this.snapshots.values()];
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

const PROFILE: Profile = { id: "spike", name: "Spike", chain: [{ provider: "spike-a", id: "sonnet-a" }] };

function setup(
	onTestFinished: (fn: () => void) => void,
	config?: ConfigResult,
	extra: Partial<NonNullable<Parameters<typeof createSubscriptionRouter>[0]>> = {},
) {
	const clock = new Clock();
	const usage = new CachedUsage(clock);
	usage.set("spike-a", 30);
	const faux = registerFauxProvider({ provider: "spike-a", models: [{ id: "sonnet-a" }] });
	onTestFinished(() => faux.unregister());
	const factory = createSubscriptionRouter({
		config: config ?? { ok: true, profiles: [PROFILE] },
		usage,
		now: clock.now,
		...extra,
	});
	return { usage, faux, factory };
}

function captureWrite(append: (text: string) => void) {
	return ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
		append(String(chunk));
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		if (typeof done === "function") done();
		return true;
	}) as typeof process.stdout.write;
}

afterEach(() => {
	vi.unstubAllEnvs();
});

test("r4 R4-02: auto config with zero matching models across PRT, JSN, and RPC", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-r4-02-", onTestFinished);
	const autoEmpty: ConfigResult = { ok: true, profiles: [], auto: true };
	const needle = "No available models match the router tiers";

	// Print text & JSON: stock no-op notify, stdout/stderr/session/request clean.
	for (const mode of ["text", "json"] as const) {
		const { factory } = setup(onTestFinished, autoEmpty);
		const manager = SessionManager.create(root, join(root, `sessions-${mode}`));
		const harness = await createHarness({
			cwd: root,
			sessionManager: manager,
			extensionFactories: [factory],
		});
		let outgoing = "";
		harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage(`r4-02-${mode}`);
			},
		]);
		let stdout = "";
		let stderr = "";
		const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(
			captureWrite((t) => {
				stdout += t;
			}),
		);
		const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(
			captureWrite((t) => {
				stderr += t;
			}),
		);
		const runtime = {
			session: harness.session,
			setRebindSession() {},
			takeUnreportedDiagnostics: () => [],
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;
		try {
			expect(await runPrintMode(runtime, { mode, initialMessage: "hello" })).toBe(0);
			expect(stdout).not.toContain(needle);
			expect(stderr).toBe("");
			const file = manager.getSessionFile();
			expect(file && existsSync(file) ? readFileSync(file, "utf8") : "").not.toContain(needle);
			expect(outgoing).not.toContain(needle);
		} finally {
			outSpy.mockRestore();
			errSpy.mockRestore();
			harness.cleanup();
		}
	}

	// RPC: extension_ui_request notify frame on stdout, stderr/session/request clean.
	const { factory } = setup(onTestFinished, autoEmpty);
	const rpcManager = SessionManager.create(root, join(root, "sessions-rpc"));
	const rpcHarness = await createHarness({
		cwd: root,
		sessionManager: rpcManager,
		extensionFactories: [factory],
	});
	let rpcOutgoing = "";
	rpcHarness.setResponses([
		(context) => {
			rpcOutgoing = JSON.stringify(context);
			return fauxAssistantMessage("r4-02-rpc");
		},
	]);
	try {
		const rpc = await runStockRpc(rpcHarness, [
			{ message: "hello rpc", settled: (o) => o.lines.some((l) => l.type === "agent_end") },
		]);
		const notifies = rpc.lines.filter((l) => l.type === "extension_ui_request" && l.method === "notify");
		expect(notifies.some((n) => n.notifyType === "info" && String(n.message).includes(needle))).toBe(true);
		expect(rpc.stderr).toBe("");
		const file = rpcManager.getSessionFile();
		expect(file && existsSync(file) ? readFileSync(file, "utf8") : "").not.toContain(needle);
		expect(rpcOutgoing).not.toContain(needle);
	} finally {
		rpcHarness.cleanup();
	}
});

test("r4 R4-10: /router refresh, explain, reset, and unknown subcommands in PRT, JSN, and RPC", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-r4-10-", onTestFinished);
	onTestFinished(registerCollector({ provider: "spike-a", kind: "custom", read: async () => ({ windows: [] }) }));
	const cmds = ["/router refresh", "/router explain spike", "/router reset", "/router bogus-action"];

	// Print text & JSON: silent no-op notify, no router command text in stdout/stderr/session/request.
	for (const mode of ["text", "json"] as const) {
		const { factory } = setup(onTestFinished);
		const manager = SessionManager.create(root, join(root, `sessions-${mode}`));
		const harness = await createHarness({ cwd: root, sessionManager: manager, extensionFactories: [factory] });
		let outgoing = "";
		harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage(`r4-10-${mode}`);
			},
		]);
		let stdout = "";
		let stderr = "";
		const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(
			captureWrite((t) => {
				stdout += t;
			}),
		);
		const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(
			captureWrite((t) => {
				stderr += t;
			}),
		);
		const runtime = {
			session: harness.session,
			setRebindSession() {},
			takeUnreportedDiagnostics: () => [],
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;
		try {
			expect(await runPrintMode(runtime, { mode, initialMessage: cmds[0], messages: [...cmds.slice(1), "hi"] })).toBe(
				0,
			);
			expect(stdout).not.toContain("bogus-action");
			expect(stdout).not.toContain("router/spike");
			expect(stderr).toBe("");
			const file = manager.getSessionFile();
			const persisted = file && existsSync(file) ? readFileSync(file, "utf8") : "";
			expect(persisted).not.toContain("bogus-action");
			expect(outgoing).not.toContain("bogus-action");
		} finally {
			outSpy.mockRestore();
			errSpy.mockRestore();
			harness.cleanup();
		}
	}

	// RPC: each subcommand emits an extension_ui_request notify frame, absent from session and next request.
	const { factory } = setup(onTestFinished);
	const rpcManager = SessionManager.create(root, join(root, "sessions-rpc"));
	const rpcHarness = await createHarness({ cwd: root, sessionManager: rpcManager, extensionFactories: [factory] });
	let rpcOutgoing = "";
	rpcHarness.setResponses([
		(context) => {
			rpcOutgoing = JSON.stringify(context);
			return fauxAssistantMessage("r4-10-rpc");
		},
	]);
	try {
		const rpc = await runStockRpc(rpcHarness, [
			{
				message: "/router refresh",
				settled: (o) => o.lines.filter((l) => l.type === "extension_ui_request" && l.method === "notify").length >= 1,
			},
			{
				message: "/router explain spike",
				settled: (o) => o.lines.filter((l) => l.type === "extension_ui_request" && l.method === "notify").length >= 2,
			},
			{
				message: "/router reset",
				settled: (o) => o.lines.filter((l) => l.type === "extension_ui_request" && l.method === "notify").length >= 3,
			},
			{
				message: "/router bogus-action",
				settled: (o) => o.lines.filter((l) => l.type === "extension_ui_request" && l.method === "notify").length >= 4,
			},
			{ message: "hi rpc", settled: (o) => o.lines.some((l) => l.type === "agent_end") },
		]);
		const notifies = rpc.lines.filter((l) => l.type === "extension_ui_request" && l.method === "notify");
		expect(notifies.length).toBeGreaterThanOrEqual(4);
		expect(notifies.some((n) => n.notifyType === "error")).toBe(true);
		expect(rpc.stderr).toBe("");
		const file = rpcManager.getSessionFile();
		expect(file && existsSync(file) ? readFileSync(file, "utf8") : "").not.toContain("bogus-action");
		expect(rpcOutgoing).not.toContain("bogus-action");
	} finally {
		rpcHarness.cleanup();
	}
});

test("r4 R4-11, R4-14, R4-22, R4-23, R4-24: completions, router:tiers, message_end, event bus, and compaction/tree reset", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-r4-events-", onTestFinished);
	onTestFinished(registerCollector({ provider: "spike-a", kind: "custom", read: async () => ({ windows: [] }) }));
	const { factory } = setup(onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));

	const tiersSeen: unknown[] = [];
	let admitReply: unknown;
	let triggerEvents!: () => void;

	let stderr = "";
	const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(
		captureWrite((t) => {
			stderr += t;
		}),
	);

	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			factory,
			(pi) => {
				pi.events.on("router:tiers", (payload) => {
					tiersSeen.push(payload);
				});
				pi.events.on("router:rpc:admit:reply:req-r4-23", (reply) => {
					admitReply = reply;
				});
				triggerEvents = () => {
					pi.events.emit("subagents:ready", {});
					pi.events.emit("router:outcome", { provider: "spike-a", model: "sonnet-a", ok: true });
					pi.events.emit("router:rpc:admit", { requestId: "req-r4-23", model: "spike-a/sonnet-a" });
				};
			},
		],
	});
	try {
		await host.settle();

		// R4-11: getArgumentCompletions via registered command + TUI typing "/router ".
		const routerCmd = host.harness.session.extensionRunner.getRegisteredCommands().find((c) => c.name === "router");
		expect(routerCmd).toBeDefined();
		const completions = (await routerCmd?.getArgumentCompletions?.("")) ?? [];
		expect(completions.map((c) => c.value)).toEqual(expect.arrayContaining(["status", "refresh", "explain", "reset"]));
		host.input("/router ");
		await host.settle();
		// Close autocomplete popup and clear editor line.
		host.input("\x1b");
		host.input("\x15");
		await host.settle();

		// R4-14 & R4-22: prompt triggers before_agent_start (router:tiers) and message_end (observeOutcome).
		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("turn-1-ok");
			},
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("turn-2-ok");
			},
		]);
		await host.submit("first prompt");
		expect(tiersSeen.length).toBeGreaterThanOrEqual(1);

		// R4-23: event bus handlers (subagents:ready, router:outcome, router:rpc:admit).
		const tiersBefore = tiersSeen.length;
		triggerEvents();
		await vi.waitFor(() => {
			expect(tiersSeen.length).toBeGreaterThan(tiersBefore);
			expect(admitReply).toBeDefined();
		});
		expect((admitReply as { success?: boolean }).success).toBe(true);

		// R4-24: session_compact and session_tree reset handlers run silently.
		await host.harness.session.extensionRunner.emit({
			type: "session_compact",
			compactionEntry: {
				id: "c1",
				parentId: null,
				type: "compaction",
				timestamp: "",
				summary: "",
				firstKeptEntryId: "",
				tokensBefore: 0,
			},
			fromExtension: false,
		} as never);
		await host.harness.session.extensionRunner.emit({
			type: "session_tree",
			newLeafId: null,
			oldLeafId: null,
			fromExtension: false,
		} as never);
		await host.settle();
		await host.submit("after reset");

		const screen = host.viewport().join("\n");
		expect(screen).not.toContain("req-r4-23");
		expect(screen).not.toContain("router:tiers");
		expect(stderr).toBe("");
		const file = manager.getSessionFile();
		const persisted = file && existsSync(file) ? readFileSync(file, "utf8") : "";
		expect(persisted).not.toContain("req-r4-23");
		expect(persisted).not.toContain("router:tiers");
		expect(outgoing).not.toContain("req-r4-23");
	} finally {
		errSpy.mockRestore();
		await host.dispose();
	}
});

test("r4 R4-25: view-store atomic write on schedule/flush stays off stdout/stderr/session/request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-r4-25-", onTestFinished);
	const clock = new Clock();
	const usage = new CachedUsage(clock);
	usage.set("spike-a", 30);
	const view = bindViewStore(root, usage);

	let stdout = "";
	let stderr = "";
	const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(
		captureWrite((t) => {
			stdout += t;
		}),
	);
	const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(
		captureWrite((t) => {
			stderr += t;
		}),
	);
	try {
		await view.schedule();
		await view.flush();
		const viewFile = join(root, "router-state", "v1", "view.json");
		expect(existsSync(viewFile)).toBe(true);
		const parsed = JSON.parse(readFileSync(viewFile, "utf8")) as Array<{ provider: string }>;
		expect(parsed.some((row) => row.provider === "spike-a")).toBe(true);
		expect(stdout).toBe("");
		expect(stderr).toBe("");
	} finally {
		outSpy.mockRestore();
		errSpy.mockRestore();
	}
});

test("r4 R4-26: registerCommand('router') description returned by RPC get_commands without transcript/stderr bleed", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-r4-26-", onTestFinished);
	const { factory } = setup(onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const harness = await createHarness({ cwd: root, sessionManager: manager, extensionFactories: [factory] });

	const stdin = new PassThrough();
	const originalStdin = process.stdin;
	let stdout = "";
	let stderr = "";
	const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(
		captureWrite((t) => {
			stdout += t;
		}),
	);
	const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(
		captureWrite((t) => {
			stderr += t;
		}),
	);
	const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
	Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
	const runtime = {
		session: harness.session,
		setRebindSession() {},
		takeUnreportedDiagnostics: () => [],
		dispose: async () => {},
	} as unknown as AgentSessionRuntime;
	void runRpcMode(runtime);
	try {
		await new Promise((resolve) => setTimeout(resolve, 25));
		stdin.write(`${JSON.stringify({ id: "cmd1", type: "get_commands" })}\n`);
		await vi.waitFor(() => {
			expect(stdout).toContain('"id":"cmd1"');
		});
		const lines = stdout
			.split("\n")
			.filter((l) => l.trim().startsWith("{"))
			.map(
				(l) =>
					JSON.parse(l) as {
						id?: string;
						type?: string;
						data?: { commands?: Array<{ name: string; description?: string }> };
					},
			);
		const resp = lines.find((l) => l.id === "cmd1" && l.type === "response");
		const routerCmd = resp?.data?.commands?.find((c) => c.name === "router");
		expect(routerCmd).toBeDefined();
		expect(routerCmd?.description?.toLowerCase()).toContain("router");
		expect(stderr).toBe("");
		const file = manager.getSessionFile();
		expect(file && existsSync(file) ? readFileSync(file, "utf8") : "").not.toContain("get_commands");
	} finally {
		stdin.end();
		await new Promise((resolve) => setTimeout(resolve, 10));
		Object.defineProperty(process, "stdin", { value: originalStdin, configurable: true });
		exitSpy.mockRestore();
		outSpy.mockRestore();
		errSpy.mockRestore();
		harness.cleanup();
	}
});
