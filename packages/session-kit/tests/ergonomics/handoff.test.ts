import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type ExtensionCommandContext,
	type SessionEntry,
	SessionManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, expect, it, vi } from "vitest";
import { STEPS_QUERY_EVENT } from "../../src/contracts.ts";
import { draftHandoffBrief, ensureProvenance, HANDOFF_MESSAGE_TYPE } from "../../src/ergonomics/handoff.ts";
import { register as registerErgonomics } from "../../src/ergonomics/index.ts";
import { coordination } from "../../src/shared.ts";

function makeHandoffHost(
	options: {
		hasUI?: boolean;
		hasModel?: boolean;
		modelApi?: string;
		hasAuth?: boolean;
		streamError?: boolean;
		streamResponse?: {
			provider?: string;
			model?: string;
			stopReason: string;
			content: { type: string; text: string }[];
			usage?: {
				input: number;
				output: number;
				cacheRead: number;
				cacheWrite: number;
				totalTokens: number;
				cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
			};
		};
		overlayKeys?: string[];
		editedText?: string;
		newSessionCancelled?: boolean;
		sessionName?: string;
		sessionFile?: string | undefined;
		emptyBranch?: boolean;
		sessionManager?: SessionManager;
	} = {},
) {
	const rec = createRecordingPi({
		overrides: {
			appendEntry: vi.fn(),
			getSessionName: () => ("sessionName" in options ? options.sessionName : "Work Session"),
		},
	});
	const pi = rec.pi;

	const keys = [...(options.overlayKeys ?? ["\r"])];
	const notify = vi.fn();
	const seededMessages: unknown[] = [];
	const customEntries: Array<{ customType: string; data: unknown }> = [];
	const newSession = vi.fn(
		async (opts?: {
			parentSession?: string;
			setup?: (sessionManager: object) => Promise<void>;
			withSession?: (nextCtx: { sendMessage: (m: unknown, o: unknown) => Promise<void> }) => Promise<void>;
		}) => {
			if (options.newSessionCancelled) return { cancelled: true };
			if (opts?.setup) {
				await opts.setup(
					options.sessionManager ?? {
						appendCustomEntry: (customType: string, data?: unknown) => {
							customEntries.push({ customType, data });
						},
						getSessionFile: () => undefined,
					},
				);
			}
			if (opts?.withSession) {
				await opts.withSession({
					sendMessage: async (msg, sendOpts) => {
						seededMessages.push({ msg, sendOpts });
					},
				});
			}
			return { cancelled: false };
		},
	);

	const custom = vi.fn(
		async (
			factory: (tui: unknown, theme: Theme, kb: unknown, done: (v: unknown) => void) => unknown,
			_opts?: Record<string, unknown>,
		) => {
			let resolved: unknown;
			const comp = factory(
				{ requestRender: vi.fn() },
				{ fg: (_c: string, t: string) => t } as unknown as Theme,
				{},
				(v) => {
					resolved = v;
				},
			) as { render: (w: number) => string[]; handleInput: (d: string) => void };
			comp.render(80);
			comp.handleInput("\x1b[5~"); // triggers requestRender
			comp.handleInput(keys.shift() ?? "\x1b");
			return resolved;
		},
	);

	const editor = vi.fn(async () => options.editedText);
	const streamSimple = vi.fn(() => ({
		result: async () => {
			if (options.streamError) throw new Error("offline");
			return (
				options.streamResponse ?? {
					stopReason: "stop",
					content: [{ type: "text", text: "# Synthesized Handoff\nContinue with tests." }],
				}
			);
		},
	}));

	const entries: SessionEntry[] = options.emptyBranch
		? []
		: [
				{
					type: "message",
					id: "u1",
					parentId: null,
					timestamp: "2026-01-01T00:00:00.000Z",
					message: { role: "user", content: "Fix the bug", timestamp: 1 },
				} as unknown as SessionEntry,
				{
					type: "message",
					id: "u2",
					parentId: "u1",
					timestamp: "2026-01-01T00:00:00.500Z",
					message: { role: "user", content: "   ", timestamp: 1.5 },
				} as unknown as SessionEntry,
				{
					type: "message",
					id: "a1",
					parentId: "u2",
					timestamp: "2026-01-01T00:00:01.000Z",
					message: {
						role: "assistant",
						content: [
							{ type: "text", text: "Investigated root cause." },
							{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "src/app.ts" } },
							{ type: "toolCall", id: "tc2", name: "edit", arguments: { path: "src/fix.ts" } },
						],
						timestamp: 2,
					},
				} as unknown as SessionEntry,
				{
					type: "message",
					id: "t1",
					parentId: "a1",
					timestamp: "2026-01-01T00:00:02.000Z",
					message: {
						role: "toolResult",
						toolCallId: "tc1",
						toolName: "read",
						content: [{ type: "text", text: "file" }],
						isError: false,
						timestamp: 3,
					},
				} as unknown as SessionEntry,
			];

	const ctx = {
		hasUI: options.hasUI ?? true,
		mode: options.hasUI === false ? "print" : "tui",
		model:
			options.hasModel === false
				? undefined
				: { provider: "test", id: "m1", ...(options.modelApi ? { api: options.modelApi } : {}) },
		modelRegistry: {
			hasConfiguredAuth: () => options.hasAuth ?? true,
			streamSimple,
		},
		sessionManager: {
			getSessionId: () => "src-sess-42",
			getSessionFile: () => ("sessionFile" in options ? options.sessionFile : "/tmp/src-sess-42.jsonl"),
			getBranch: () => entries,
		},
		ui: { notify, custom, editor },
		newSession,
	} as unknown as ExtensionCommandContext;

	return { rec, pi, ctx, notify, custom, editor, newSession, seededMessages, customEntries };
}

describe("/handoff", () => {
	it("drafts synthesized brief, lets user edit via Ctrl+G, confirms, and seeds fresh session with provenance", async () => {
		const host = makeHandoffHost({
			overlayKeys: ["\x07", "\r"], // Ctrl+G -> edit -> Enter -> confirm
			editedText: "Edited handoff brief",
		});
		coordination(host.pi).getGoal = () => ({
			objective: "Finish #1487",
			status: "active",
			turns: 2,
			maxTurns: 20,
			tokens: 500,
		});
		registerErgonomics(host.pi);

		await host.rec.commands.get("handoff")?.handler("focus on coverage", host.ctx);
		expect(host.editor).toHaveBeenCalledTimes(1);
		expect(host.newSession).toHaveBeenCalledWith(expect.objectContaining({ parentSession: "/tmp/src-sess-42.jsonl" }));
		expect(host.seededMessages).toHaveLength(1);
		const seeded = host.seededMessages[0] as {
			msg: { customType: string; content: string };
			sendOpts: { triggerTurn: boolean };
		};
		expect(seeded.msg.customType).toBe(HANDOFF_MESSAGE_TYPE);
		expect(seeded.msg.content).toContain("Edited handoff brief");
		expect(seeded.msg.content).toContain("src-sess-42");
		expect(seeded.sendOpts.triggerTurn).toBe(false);
	});

	it("falls back deterministically offline when model/auth is unavailable or streaming fails", async () => {
		const offline = makeHandoffHost({ hasUI: false, hasModel: false });
		registerErgonomics(offline.pi);
		await offline.rec.commands.get("handoff")?.handler("next step", offline.ctx);
		expect(offline.seededMessages).toHaveLength(1);
		const content = (offline.seededMessages[0] as { msg: { content: string } }).msg.content;
		expect(content).toContain("# Session Handoff");
		expect(content).toContain("next step");
		expect(content).toContain("src-sess-42");

		const errored = makeHandoffHost({ hasUI: false, streamError: true });
		registerErgonomics(errored.pi);
		await errored.rec.commands.get("handoff")?.handler("", errored.ctx);
		expect(errored.seededMessages).toHaveLength(1);

		const stopError = makeHandoffHost({
			hasUI: false,
			streamResponse: { stopReason: "error", content: [] },
			sessionName: undefined,
			sessionFile: undefined,
			emptyBranch: true,
		});
		registerErgonomics(stopError.pi);
		await stopError.rec.commands.get("handoff")?.handler("", stopError.ctx);
		expect(stopError.seededMessages).toHaveLength(1);

		const emptySynth = makeHandoffHost({
			hasUI: true,
			overlayKeys: ["\x07", "\r"],
			editedText: undefined,
			streamResponse: { stopReason: "stop", content: [{ type: "text", text: "   " }] },
		});
		registerErgonomics(emptySynth.pi);
		await emptySynth.rec.commands.get("handoff")?.handler("", emptySynth.ctx);
		expect(emptySynth.seededMessages).toHaveLength(1);
	});

	it("leaves session untouched when cancelled in overlay or when newSession is cancelled", async () => {
		const cancelled = makeHandoffHost({ overlayKeys: ["\x1b"] });
		registerErgonomics(cancelled.pi);
		await cancelled.rec.commands.get("handoff")?.handler("", cancelled.ctx);
		expect(cancelled.newSession).not.toHaveBeenCalled();
		expect(cancelled.notify).toHaveBeenCalledWith("handoff cancelled", "info");

		const sessionCancelled = makeHandoffHost({ hasUI: false, newSessionCancelled: true });
		registerErgonomics(sessionCancelled.pi);
		await sessionCancelled.rec.commands.get("handoff")?.handler("", sessionCancelled.ctx);
		expect(sessionCancelled.notify).toHaveBeenCalledWith("handoff cancelled", "info");

		// Child session is ignored
		const child = makeHandoffHost({ sessionName: "Explore#1a2b3c4d" });
		registerErgonomics(child.pi);
		await child.rec.commands.get("handoff")?.handler("", child.ctx);
		expect(child.newSession).not.toHaveBeenCalled();

		// ensureProvenance is idempotent
		const already = ensureProvenance("Brief with src-sess-42", { sessionId: "src-sess-42" });
		expect(already).toBe("Brief with src-sess-42");

		// RPC mode: hasUI is true but custom() returns undefined without mounting factory -> proceeds instead of cancelling
		const rpc = makeHandoffHost({ hasUI: true, hasModel: false });
		rpc.ctx.ui.custom = vi.fn(async () => undefined) as never;
		registerErgonomics(rpc.pi);
		await rpc.rec.commands.get("handoff")?.handler("rpc focus", rpc.ctx);
		expect(rpc.newSession).toHaveBeenCalledTimes(1);
		expect(rpc.seededMessages).toHaveLength(1);
	});

	it("includes extracted fileOps in brief/spine and seeds pi-steps-state only when non-terminal steps exist", async () => {
		// 1. Active steps + fileOps -> seeds pi-steps-state
		const withActiveSteps = makeHandoffHost({ hasUI: false, hasModel: false });
		withActiveSteps.pi.events.on(STEPS_QUERY_EVENT, (raw) => {
			(raw as { reply: (snap: unknown) => void }).reply({
				version: 1,
				sessionId: "src-sess-42",
				steps: [
					{ title: "Step 1", status: "done" },
					{ title: "Step 2", status: "in_progress" },
				],
				updatedAt: 1000,
			});
		});
		registerErgonomics(withActiveSteps.pi);

		const drafted = await draftHandoffBrief(withActiveSteps.pi, withActiveSteps.ctx, "");
		expect(drafted.spine.fileOps).toEqual({ read: ["src/app.ts"], modified: ["src/fix.ts"] });
		expect(drafted.brief).toContain("Modified files: src/fix.ts");
		expect(drafted.brief).toContain("Read files: src/app.ts");

		await withActiveSteps.rec.commands.get("handoff")?.handler("", withActiveSteps.ctx);
		expect(withActiveSteps.customEntries).toHaveLength(1);
		expect(withActiveSteps.customEntries[0]?.customType).toBe("pi-steps-state");
		expect(withActiveSteps.customEntries[0]?.data).toMatchObject({
			version: 1,
			steps: [
				{ title: "Step 1", status: "done" },
				{ title: "Step 2", status: "in_progress" },
			],
		});

		// 2. All steps terminal (done/skipped) -> skips pi-steps-state seeding
		const allTerminal = makeHandoffHost({ hasUI: false, hasModel: false });
		allTerminal.pi.events.on(STEPS_QUERY_EVENT, (raw) => {
			(raw as { reply: (snap: unknown) => void }).reply({
				version: 1,
				sessionId: "src-sess-42",
				steps: [
					{ title: "Step 1", status: "done" },
					{ title: "Step 2", status: "skipped" },
				],
				updatedAt: 1000,
			});
		});
		registerErgonomics(allTerminal.pi);
		await allTerminal.rec.commands.get("handoff")?.handler("", allTerminal.ctx);
		expect(allTerminal.customEntries).toHaveLength(0);
	});

	it("allows virtual models without auth, reports router:outcome + appendUsage, and sets OSC 7501 blocked on confirm overlay", async () => {
		const usage = {
			input: 40,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 60,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const host = makeHandoffHost({
			modelApi: "pi-virtual",
			hasAuth: false,
			streamResponse: {
				provider: "openai-codex",
				model: "gpt-6-luna",
				stopReason: "stop",
				content: [{ type: "text", text: "# Virtual Handoff" }],
				usage,
			},
		});
		const admits: unknown[] = [];
		const outcomes: unknown[] = [];
		host.pi.events.on("router:rpc:admit", (p) => admits.push(p));
		host.pi.events.on("router:outcome", (p) => outcomes.push(p));
		registerErgonomics(host.pi);

		await host.rec.commands.get("handoff")?.handler("", host.ctx);
		expect(admits).toHaveLength(0);
		expect(outcomes).toEqual([
			{
				provider: "openai-codex",
				model: "gpt-6-luna",
				stopReason: "stop",
				usage,
			},
		]);
		expect(host.rec.usages).toEqual([{ kind: "handoff", provider: "openai-codex", model: "gpt-6-luna", usage }]);
		expect(host.custom.mock.calls[0]?.[1]).toEqual({
			overlay: true,
			blocked: { kind: "permission", message: "Confirm session handoff" },
		});

		// Fallback to ctx.model when response omits provider/model, and works when pi omits appendUsage
		const fallbackHost = makeHandoffHost({
			hasUI: false,
			streamResponse: { stopReason: "stop", content: [{ type: "text", text: "# Fallback Handoff" }], usage },
		});
		registerErgonomics(fallbackHost.pi);
		await fallbackHost.rec.commands.get("handoff")?.handler("", fallbackHost.ctx);
		expect(fallbackHost.rec.usages).toEqual([{ kind: "handoff", provider: "test", model: "m1", usage }]);

		const drafted = await draftHandoffBrief(
			{ events: fallbackHost.pi.events, getSessionName: () => "S" },
			fallbackHost.ctx,
			"",
		);
		expect(drafted.synthesized).toBe(true);
	});

	it("saves a headless handoff so it can be resumed before its first turn", async ({ onTestFinished }) => {
		const root = makeTestTempDir("handoff-headless-", onTestFinished);
		const created = SessionManager.create(root, join(root, "sessions"));
		const host = makeHandoffHost({ hasUI: false, hasModel: false, sessionManager: created });
		registerErgonomics(host.pi);
		await host.rec.commands.get("handoff")?.handler("", host.ctx);
		const resumed = SessionManager.continueRecent(root, join(root, "sessions"));
		expect(resumed.getSessionFile()).toBe(created.getSessionFile());
		expect(resumed.getSessionId()).toBe(created.getSessionId());
	});

	it("warns on stderr when a headless handoff cannot write the session file", async ({ onTestFinished }) => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			const root = makeTestTempDir("handoff-headless-", onTestFinished);
			const sessions = join(root, "sessions");
			const created = SessionManager.create(root, sessions);
			// A file where the session directory belongs makes the write fail.
			rmSync(sessions, { recursive: true, force: true });
			writeFileSync(sessions, "");
			const host = makeHandoffHost({ hasUI: false, hasModel: false, sessionManager: created });
			registerErgonomics(host.pi);
			await host.rec.commands.get("handoff")?.handler("", host.ctx);
			expect(host.seededMessages).toHaveLength(1);
			expect(stderr).toHaveBeenCalledWith(expect.stringContaining("handoff is not saved yet"));
		} finally {
			stderr.mockRestore();
		}
	});
});
