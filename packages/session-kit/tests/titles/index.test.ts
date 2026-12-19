import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultConfig } from "../../src/config.ts";
import { register } from "../../src/titles/index.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

interface Setup {
	mode?: string;
	name?: string;
	sessionFile?: string | undefined;
	branch?: unknown[];
	reply?: { stopReason: string; content: unknown };
	available?: readonly string[];
	authenticated?: readonly string[];
	/** Mutable so a test can change what resolves between attempts. */
	availableRef?: { current: string[] };
	titleModel?: string;
}

const USER_ENTRY = { type: "message", message: { role: "user", content: "fix the login bug" } };
const ASSISTANT_ENTRY = { type: "message", message: { role: "assistant", content: [{ type: "text", text: "on it" }] } };

let agentDir: string;
const savedAgentDir = process.env.PI_CODING_AGENT_DIR;

beforeEach(({ onTestFinished }) => {
	agentDir = makeTestTempDir("kit-titles-", onTestFinished);
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
	if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
});

function writeManifest(manifest: unknown, mode = 0o600): void {
	const file = path.join(agentDir, "enterprise.local.json");
	writeFileSync(file, JSON.stringify(manifest), { mode });
	chmodSync(file, mode);
}

function setup(options: Setup = {}) {
	const handlers = new Map<string, Handler>();
	let name = options.name;
	const setSessionName = vi.fn((n: string) => {
		name = n;
	});
	const pi = {
		on: (event: string, handler: Handler) => handlers.set(event, handler),
		getSessionName: () => name,
		setSessionName,
	};
	const available = options.availableRef ?? { current: options.available ?? ["anthropic/claude-haiku-5-5"] };
	const streamSimple = vi.fn((..._args: unknown[]) => ({
		result: async () => options.reply ?? { stopReason: "stop", content: [{ type: "text", text: '"Fix Login Bug."' }] },
	}));
	const ctx = {
		mode: options.mode ?? "tui",
		sessionManager: {
			getSessionFile: () => ("sessionFile" in options ? options.sessionFile : "/tmp/s.jsonl"),
			getBranch: () => options.branch ?? [USER_ENTRY, ASSISTANT_ENTRY],
		},
		modelRegistry: {
			find: (provider: string, id: string) =>
				available.current.includes(`${provider}/${id}`) ? { provider, id } : undefined,
			hasConfiguredAuth: (model: { provider: string; id: string }) =>
				(options.authenticated ?? available.current).includes(`${model.provider}/${model.id}`),
			streamSimple,
		},
	};
	register(pi as never, { ...defaultConfig(), titleModel: options.titleModel });
	return {
		pi,
		ctx,
		setSessionName,
		streamSimple,
		start: () => handlers.get("session_start")?.({}, ctx),
		end: () => handlers.get("agent_end")?.({ messages: [] }, ctx) as Promise<void>,
	};
}

describe("titles agent_end", () => {
	it("silently contains a stream adapter failure, does not retry, and resets on a new session", async () => {
		const t = setup();
		t.streamSimple.mockImplementationOnce(() => {
			throw new Error("private stream failure");
		});
		await t.end();
		await t.end();
		expect(t.streamSimple).toHaveBeenCalledOnce();
		expect(t.setSessionName).not.toHaveBeenCalled();
		t.start();
		await t.end();
		expect(t.streamSimple).toHaveBeenCalledTimes(2);
		expect(t.setSessionName).toHaveBeenCalledExactlyOnceWith("Fix Login Bug");
	});

	it("names an unnamed TUI session once", async () => {
		const t = setup();
		await t.end();
		await t.end();
		expect(t.setSessionName).toHaveBeenCalledExactlyOnceWith("Fix Login Bug");
		expect(t.streamSimple).toHaveBeenCalledTimes(1);
	});

	it.each(["print", "json", "rpc"])("skips %s mode", async (mode) => {
		const t = setup({ mode });
		await t.end();
		expect(t.streamSimple).not.toHaveBeenCalled();
	});

	it("never overwrites an existing name", async () => {
		const t = setup({ name: "mine" });
		await t.end();
		expect(t.streamSimple).not.toHaveBeenCalled();
		expect(t.setSessionName).not.toHaveBeenCalled();
	});

	it("skips --no-session", async () => {
		const t = setup({ sessionFile: undefined });
		await t.end();
		expect(t.streamSimple).not.toHaveBeenCalled();
	});

	it("does nothing until the branch has a user message, then names it", async () => {
		const branch: unknown[] = [ASSISTANT_ENTRY];
		const t = setup({ branch });
		await t.end();
		expect(t.streamSimple).not.toHaveBeenCalled();
		branch.unshift(USER_ENTRY);
		await t.end();
		expect(t.setSessionName).toHaveBeenCalledExactlyOnceWith("Fix Login Bug");
	});

	it("skips subagent child sessions", async () => {
		const t = setup({ name: "Explore#1a2b3c4d" });
		await t.end();
		expect(t.streamSimple).not.toHaveBeenCalled();
	});

	it("skips while plan mode is active, then names after it ends", async () => {
		const plan = (enabled: boolean) => ({ type: "custom", customType: "plan-mode-state", data: { enabled } });
		const branch: unknown[] = [USER_ENTRY, ASSISTANT_ENTRY, plan(true)];
		const t = setup({ branch });
		await t.end();
		expect(t.streamSimple).not.toHaveBeenCalled();
		branch.push(plan(false));
		await t.end();
		expect(t.setSessionName).toHaveBeenCalledWith("Fix Login Bug");
	});

	it("is silent and does not retry when no model resolves", async () => {
		const t = setup({ available: [] });
		await t.end();
		await t.end();
		expect(t.streamSimple).not.toHaveBeenCalled();
		expect(t.setSessionName).not.toHaveBeenCalled();
	});

	it("uses an available configured titleModel", async () => {
		const t = setup({ titleModel: "work/small", available: ["work/small", "openai-codex/gpt-6-luna"] });
		await t.end();
		expect(t.streamSimple.mock.calls[0]?.[0]).toMatchObject({ provider: "work", id: "small" });
	});

	it.each([
		["invalid", ["openai-codex/gpt-6-luna"], undefined],
		["unavailable", ["openai-codex/gpt-6-luna"], undefined],
		["unauthenticated", ["work/small", "openai-codex/gpt-6-luna"], []],
	] as const)("does not fall through when titleModel is %s", async (_case, available, authenticated) => {
		const t = setup({ titleModel: _case === "invalid" ? "work/" : "work/small", available, authenticated });
		await t.end();
		expect(t.streamSimple).not.toHaveBeenCalled();
	});

	it("uses the second default when no titleModel is configured", async () => {
		const t = setup({ available: ["openai-codex/gpt-6-luna"] });
		await t.end();
		expect(t.streamSimple.mock.calls[0]?.[0]).toMatchObject({ provider: "openai-codex" });
	});

	it("ignores an errored reply and tries only once", async () => {
		const t = setup({ reply: { stopReason: "error", content: [] } });
		await t.end();
		await t.end();
		expect(t.streamSimple).toHaveBeenCalledTimes(1);
		expect(t.setSessionName).not.toHaveBeenCalled();
	});

	it("does not name when the user named the session during the call", async () => {
		const t = setup();
		const pending = t.end();
		(t.pi as { getSessionName: () => string | undefined }).getSessionName = () => "manual";
		await pending;
		expect(t.setSessionName).not.toHaveBeenCalled();
	});

	it("resolves through machine-local aliases, haiku-5-5 first", async () => {
		writeManifest({
			version: 1,
			subagents: { modelAliases: { "claude-haiku-4-5": ["corp/h45"], "claude-haiku-5-5": ["corp/h55"] } },
		});
		const t = setup({ available: ["corp/h45", "corp/h55", "openai-codex/gpt-6-luna"] });
		await t.end();
		expect(t.streamSimple.mock.calls[0]?.[0]).toMatchObject({ provider: "corp", id: "h55" });
	});

	it("falls to the next alias when the first is unavailable", async () => {
		writeManifest({
			version: 1,
			subagents: { modelAliases: { "claude-haiku-4-5": ["corp/h45"], "claude-haiku-5-5": ["corp/h55"] } },
		});
		const t = setup({ available: ["corp/h45"] });
		await t.end();
		expect(t.streamSimple.mock.calls[0]?.[0]).toMatchObject({ provider: "corp", id: "h45" });
	});

	it("ignores aliases from a manifest with loose permissions", async () => {
		writeManifest({ version: 1, subagents: { modelAliases: { "claude-haiku-5-5": ["corp/h55"] } } }, 0o644);
		const t = setup({ available: ["corp/h55"] });
		await t.end();
		expect(t.streamSimple).not.toHaveBeenCalled();
	});

	it("ignores a malformed manifest silently", async () => {
		writeFileSync(path.join(agentDir, "enterprise.local.json"), "{nope", { mode: 0o600 });
		const t = setup({ available: ["openai-codex/gpt-6-luna"] });
		await t.end();
		expect(t.streamSimple.mock.calls[0]?.[0]).toMatchObject({ provider: "openai-codex" });
	});

	it("allows a fresh attempt after session_start", async () => {
		const available = { current: [] as string[] };
		const t = setup({ availableRef: available });
		await t.end();
		expect(t.streamSimple).not.toHaveBeenCalled();
		available.current = ["anthropic/claude-haiku-5-5"];
		t.start();
		await t.end();
		expect(t.streamSimple).toHaveBeenCalledTimes(1);
		expect(t.setSessionName).toHaveBeenCalledWith("Fix Login Bug");
	});

	it("supports @<tier> virtual models without auth, router admit fallback, router:outcome, and appendUsage", async () => {
		const rec = createRecordingPi({
			overrides: {
				getSessionName: () => undefined,
			},
		});
		const setSessionName = vi.fn();
		rec.pi.setSessionName = setSessionName;
		const outcomes: unknown[] = [];
		rec.pi.events.on("router:outcome", (payload) => outcomes.push(payload));
		rec.pi.events.on("router:rpc:admit", (raw) => {
			const req = raw as { requestId: string; model: string };
			rec.pi.events.emit(`router:rpc:admit:reply:${req.requestId}`, {
				success: true,
				data: { ok: req.model !== "anthropic/claude-haiku-5-5" },
			});
		});

		const usage = {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const streamSimple = vi.fn((..._args: unknown[]) => ({
			result: async () => ({
				provider: "openai-codex",
				model: "gpt-6-luna",
				stopReason: "stop",
				content: [{ type: "text", text: "Admitted Fallback Title" }],
				usage,
			}),
		}));
		const ctx = {
			mode: "tui",
			sessionManager: {
				getSessionFile: () => "/tmp/s.jsonl",
				getBranch: () => [USER_ENTRY, ASSISTANT_ENTRY],
			},
			modelRegistry: {
				find: (provider: string, id: string) =>
					provider === "anthropic" || provider === "openai-codex" ? { provider, id } : undefined,
				hasConfiguredAuth: () => true,
				streamSimple,
			},
		};
		register(rec.pi, defaultConfig());
		for (const h of rec.handlers.get("agent_end") ?? []) await h({ messages: [] }, ctx as never);
		expect(streamSimple.mock.calls[0]?.[0]).toMatchObject({ provider: "openai-codex", id: "gpt-6-luna" });
		expect(setSessionName).toHaveBeenCalledWith("Admitted Fallback Title");
		expect(outcomes).toEqual([
			{
				provider: "openai-codex",
				model: "gpt-6-luna",
				stopReason: "stop",
				usage: {
					input: usage.input,
					output: usage.output,
					cacheRead: usage.cacheRead,
					cacheWrite: usage.cacheWrite,
					cost: { total: usage.cost.total },
				},
			},
		]);
		expect(rec.usages).toEqual([{ kind: "title", provider: "openai-codex", model: "gpt-6-luna", usage }]);

		// Virtual model (@fast -> router/fast) without auth + fallback to model.provider/model.id when response omits them
		const recVirtual = createRecordingPi({ overrides: { getSessionName: () => undefined } });
		const setVirtualName = vi.fn();
		recVirtual.pi.setSessionName = setVirtualName;
		const virtualStream = vi.fn(() => ({
			result: async () => ({
				stopReason: "stop",
				content: [{ type: "text", text: "Virtual Tier Title" }],
				usage,
			}),
		}));
		const virtualCtx = {
			mode: "tui",
			sessionManager: {
				getSessionFile: () => "/tmp/s.jsonl",
				getBranch: () => [USER_ENTRY, ASSISTANT_ENTRY],
			},
			modelRegistry: {
				find: (provider: string, id: string) =>
					provider === "router" && id === "fast" ? { provider, id, api: "pi-virtual" } : undefined,
				hasConfiguredAuth: () => false,
				streamSimple: virtualStream,
			},
		};
		register(recVirtual.pi, { ...defaultConfig(), titleModel: "@fast" });
		for (const h of recVirtual.handlers.get("agent_end") ?? []) await h({ messages: [] }, virtualCtx as never);
		expect(setVirtualName).toHaveBeenCalledWith("Virtual Tier Title");
		expect(recVirtual.usages).toEqual([{ kind: "title", provider: "router", model: "fast", usage }]);
	});
});
