import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it, vi } from "vitest";
import { register as registerErgonomics } from "../../src/ergonomics/index.ts";

function makeBtwHost(
	options: {
		hasUI?: boolean;
		hasModel?: boolean;
		hasAuth?: boolean;
		response?: { stopReason: string; content: { type: string; text: string }[]; errorMessage?: string };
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
		async (factory: (tui: unknown, theme: Theme, kb: unknown, done: (v: unknown) => void) => unknown) => {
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
		model: options.hasModel === false ? undefined : { provider: "test", id: "m1" },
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
});
