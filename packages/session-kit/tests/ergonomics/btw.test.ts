import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it, vi } from "vitest";
import { askSideQuestion } from "../../src/ergonomics/btw.ts";
import { register as registerErgonomics } from "../../src/ergonomics/index.ts";

function makeBtwHost(
	options: {
		hasUI?: boolean;
		hasModel?: boolean;
		modelApi?: string;
		hasAuth?: boolean;
		response?: {
			provider?: string;
			model?: string;
			stopReason: string;
			content: { type: string; text: string }[];
			errorMessage?: string;
			usage?: {
				input: number;
				output: number;
				cacheRead: number;
				cacheWrite: number;
				totalTokens: number;
				cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
			};
		};
		sessionName?: string;
	} = {},
) {
	const rec = createRecordingPi({
		overrides: {
			appendEntry: vi.fn(),
			getSessionName: () => options.sessionName,
		},
	});
	const pi = rec.pi;
	const appendEntry = pi.appendEntry as ReturnType<typeof vi.fn>;

	const notify = vi.fn();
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
			comp.handleInput("q");
			return resolved;
		},
	);

	const streamSimple = vi.fn(() => ({
		result: async () =>
			options.response ?? {
				stopReason: "stop",
				content: [{ type: "text", text: "Side answer text" }],
			},
	}));

	const ctx = {
		hasUI: options.hasUI ?? true,
		isIdle: () => false, // works while streaming!
		model:
			options.hasModel === false
				? undefined
				: { provider: "test", id: "m1", ...(options.modelApi ? { api: options.modelApi } : {}) },
		modelRegistry: {
			hasConfiguredAuth: () => options.hasAuth ?? true,
			streamSimple,
		},
		sessionManager: {
			getSessionId: () => "sess-1",
			getBranch: () => [],
		},
		ui: { notify, custom },
	} as unknown as ExtensionCommandContext;

	return { rec, pi, ctx, notify, custom, appendEntry, streamSimple };
}

describe("/btw", () => {
	it("answers in a dismissible overlay while streaming without mutating transcript or history", async () => {
		const host = makeBtwHost();
		registerErgonomics(host.pi);
		const cmd = host.rec.commands.get("btw");
		expect(cmd).toBeDefined();

		await cmd?.handler("what port does this use?", host.ctx);
		expect(host.custom).toHaveBeenCalledTimes(1);
		expect(host.appendEntry).not.toHaveBeenCalled();
		expect(host.rec.sentMessages).toHaveLength(0);
		expect(host.rec.sentUserMessages).toHaveLength(0);
	});

	it("notifies answer when hasUI is false and handles usage/model/auth/provider errors", async () => {
		const noUi = makeBtwHost({ hasUI: false });
		registerErgonomics(noUi.pi);
		await noUi.rec.commands.get("btw")?.handler("   ", noUi.ctx);
		expect(noUi.notify).toHaveBeenCalledWith("usage: /btw <question>", "warning");

		await noUi.rec.commands.get("btw")?.handler("quick question", noUi.ctx);
		expect(noUi.notify).toHaveBeenCalledWith("Side answer text", "info");

		const noModel = makeBtwHost({ hasModel: false });
		registerErgonomics(noModel.pi);
		await noModel.rec.commands.get("btw")?.handler("q", noModel.ctx);
		expect(noModel.notify).toHaveBeenCalledWith(expect.stringContaining("No active model"), "error");

		const noAuth = makeBtwHost({ hasAuth: false });
		registerErgonomics(noAuth.pi);
		await noAuth.rec.commands.get("btw")?.handler("q", noAuth.ctx);
		expect(noAuth.notify).toHaveBeenCalledWith(expect.stringContaining("No configured credentials"), "error");

		const errResp = makeBtwHost({ response: { stopReason: "error", content: [], errorMessage: "rate limit" } });
		registerErgonomics(errResp.pi);
		await errResp.rec.commands.get("btw")?.handler("q", errResp.ctx);
		expect(errResp.notify).toHaveBeenCalledWith(expect.stringContaining("rate limit"), "error");

		const abortedResp = makeBtwHost({ response: { stopReason: "aborted", content: [] } });
		registerErgonomics(abortedResp.pi);
		await abortedResp.rec.commands.get("btw")?.handler("q", abortedResp.ctx);
		expect(abortedResp.notify).toHaveBeenCalledWith(expect.stringContaining("aborted"), "error");

		const emptyResp = makeBtwHost({
			hasUI: false,
			response: { stopReason: "stop", content: [{ type: "text", text: "   " }] },
		});
		registerErgonomics(emptyResp.pi);
		await emptyResp.rec.commands.get("btw")?.handler("q", emptyResp.ctx);
		expect(emptyResp.notify).toHaveBeenCalledWith("(empty response)", "info");

		// Child session is ignored
		const child = makeBtwHost({ sessionName: "Explore#1a2b3c4d" });
		registerErgonomics(child.pi);
		await child.rec.commands.get("btw")?.handler("q", child.ctx);
		expect(child.streamSimple).not.toHaveBeenCalled();

		// RPC mode: hasUI is true but custom() returns undefined without calling factory -> falls back to notify
		const rpc = makeBtwHost({ hasUI: true });
		rpc.ctx.ui.custom = vi.fn(async () => undefined) as never;
		registerErgonomics(rpc.pi);
		await rpc.rec.commands.get("btw")?.handler("rpc question", rpc.ctx);
		expect(rpc.notify).toHaveBeenCalledWith("Side answer text", "info");
	});

	it.each(["print", "json"])("writes the answer and usage error to stderr in %s mode", async (mode) => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			const host = makeBtwHost({ hasUI: false });
			(host.ctx as { mode: string }).mode = mode;
			registerErgonomics(host.pi);
			await host.rec.commands.get("btw")?.handler("", host.ctx);
			await host.rec.commands.get("btw")?.handler("quick question", host.ctx);
			expect(stderr.mock.calls).toEqual([["usage: /btw <question>\n"], ["Side answer text\n"]]);
			expect(host.notify).not.toHaveBeenCalled();
		} finally {
			stderr.mockRestore();
		}
	});

	it("allows virtual models without auth, emits router:outcome, records appendUsage, and does not set blocked or gate on admit", async () => {
		const usage = {
			input: 20,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 30,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const host = makeBtwHost({
			modelApi: "pi-virtual",
			hasAuth: false,
			response: {
				provider: "anthropic",
				model: "claude-sonnet-4-6",
				stopReason: "stop",
				content: [{ type: "text", text: "Virtual answer" }],
				usage,
			},
		});
		const admits: unknown[] = [];
		const outcomes: unknown[] = [];
		host.pi.events.on("router:rpc:admit", (p) => admits.push(p));
		host.pi.events.on("router:outcome", (p) => outcomes.push(p));
		registerErgonomics(host.pi);

		await host.rec.commands.get("btw")?.handler("virtual question", host.ctx);
		expect(admits).toHaveLength(0);
		expect(outcomes).toEqual([
			{
				provider: "anthropic",
				model: "claude-sonnet-4-6",
				stopReason: "stop",
				usage,
			},
		]);
		expect(host.rec.usages).toEqual([{ kind: "btw", provider: "anthropic", model: "claude-sonnet-4-6", usage }]);
		// /btw MUST NOT set blocked on ctx.ui.custom
		const customOpts = host.custom.mock.calls[0]?.[1] as Record<string, unknown> | undefined;
		expect(customOpts).toEqual({ overlay: true });
		expect(customOpts?.blocked).toBeUndefined();

		// Response without provider/model falls back to ctx.model; calling askSideQuestion without pi works too
		const fallbackHost = makeBtwHost({
			hasUI: false,
			response: { stopReason: "stop", content: [{ type: "text", text: "Fallback" }], usage },
		});
		registerErgonomics(fallbackHost.pi);
		await fallbackHost.rec.commands.get("btw")?.handler("q", fallbackHost.ctx);
		expect(fallbackHost.rec.usages).toEqual([{ kind: "btw", provider: "test", model: "m1", usage }]);
		expect(await askSideQuestion(fallbackHost.ctx, "direct")).toBe("Fallback");
	});
});
