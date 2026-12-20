/** Every tracked request is ledgered once with the usage it reports (#1863). */
import { EventEmitter } from "node:events";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it, vi } from "vitest";
import { createSubscriptionRouter } from "../src/index.ts";
import { UsageService } from "../src/usage.ts";
import { type UsageBucket, VirtualUsageLedger, type VirtualUsagePersisted } from "../src/virtual-usage.ts";

const T0 = 1_800_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ALLOWANCE = "429 You have reached your monthly allowance. Resets in 2h.";

const usageOf = (input: number, output: number, cacheWrite = 0, cost = 0) => ({
	input,
	output,
	cacheRead: 9_000,
	cacheWrite,
	totalTokens: input + output + cacheWrite + 9_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
});

/** A real extension tracking the estimated `google-ai-ultra` group, with the persisted ledger in view. */
async function tracked() {
	let saved: VirtualUsagePersisted | undefined;
	const store = {
		load: () => undefined,
		save: (state: VirtualUsagePersisted) => {
			saved = state;
		},
	};
	const ledger = new VirtualUsageLedger(store, () => T0);
	const emitter = new EventEmitter();
	const { pi, handlers } = createRecordingPi({ overrides: { registerVirtualModel: vi.fn() } });
	await createSubscriptionRouter({
		config: { ok: true, auto: true, profiles: [] },
		usage: new UsageService({ now: () => T0, fetch: vi.fn(), getAccessToken: async () => "unused" }),
		virtualUsage: ledger,
		now: () => T0,
	})({
		...pi,
		events: {
			on: (channel, fn) => {
				emitter.on(channel, fn);
				return () => void emitter.off(channel, fn);
			},
			emit: (channel, data) => void emitter.emit(channel, data),
		},
	});
	const models = ["gemini-4-neon", "gemini-4-hydrogen"].map(
		(id) => ({ provider: "google-ai-ultra", id, api: "test" }) as unknown as Model<Api>,
	);
	const ctx = {
		scopedModels: [],
		ui: { notify: vi.fn() },
		modelRegistry: {
			getAvailable: () => models,
			find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
			hasConfiguredAuth: () => true,
			isUsingOAuth: () => true,
			getProvider: () => ({ auth: { oauth: { isSubscription: true } } }),
		},
	} as unknown as ExtensionCommandContext;
	await handlers.get("session_start")?.[0]?.({ type: "session_start" }, ctx);
	return {
		ledger,
		buckets: (): UsageBucket[] => saved?.groups["google-ai-ultra"]?.buckets ?? [],
		/** A session's own response, as `message_end` delivers it. */
		turn: async (model: string, fields: Record<string, unknown>) => {
			const message = { ...fauxAssistantMessage("ok"), provider: "google-ai-ultra", model, timestamp: T0, ...fields };
			await handlers.get("message_end")?.[0]?.({ type: "message_end", message }, ctx);
			return message;
		},
		/** A nested or background call, as `router:outcome` reports it. */
		outcome: (model: string, fields: Record<string, unknown>) =>
			void emitter.emit("router:outcome", { provider: "google-ai-ultra", model, stopReason: "stop", ...fields }),
	};
}

describe("virtual usage accounting", () => {
	it("records the usage of a foreground turn and of a background call in the same minute", async () => {
		const h = await tracked();
		await h.turn("gemini-4-neon", { usage: usageOf(30_000, 2_000, 970, 0.25) });
		// A short background call such as a session title, on a cheaper model, reported with its usage.
		h.outcome("gemini-4-hydrogen", { usage: usageOf(400, 12), timestamp: T0 + 20_000 });
		expect(h.buckets()).toEqual([
			{ t: T0 - (T0 % MINUTE), m: "gemini-4-neon", r: 1, k: 32_970, u: 0.25 },
			{ t: T0 - (T0 % MINUTE), m: "gemini-4-hydrogen", r: 1, k: 412, u: 0 },
		]);
	});

	it("counts a request that reports no usage and estimates nothing for it", async () => {
		const h = await tracked();
		h.outcome("gemini-4-hydrogen", {});
		h.outcome("gemini-4-hydrogen", { usage: "unreadable" });
		h.outcome("gemini-4-hydrogen", { usage: [1, 2] });
		await h.turn("gemini-4-hydrogen", { usage: undefined });
		expect(h.buckets()).toEqual([{ t: T0 - (T0 % MINUTE), m: "gemini-4-hydrogen", r: 4, k: 0, u: 0 }]);
	});

	it("counts an aborted request only when it reports billable usage, and never as recovery", async () => {
		const h = await tracked();
		await h.turn("gemini-4-neon", { stopReason: "error", errorMessage: ALLOWANCE });
		expect(h.ledger.activeClamp("google-ai-ultra", T0)).toEqual({ resetAt: T0 + 2 * HOUR, hasReset: true });

		// Aborted before the provider billed anything: no request, no tokens.
		await h.turn("gemini-4-neon", { stopReason: "aborted", usage: usageOf(0, 0) });
		h.outcome("gemini-4-neon", { stopReason: "aborted" });
		expect(h.buckets()).toEqual([]);

		// Aborted mid-stream after input was billed: the request and its tokens count, the clamp stays.
		await h.turn("gemini-4-neon", { stopReason: "aborted", usage: usageOf(5_000, 40) });
		expect(h.buckets()).toEqual([{ t: T0 - (T0 % MINUTE), m: "gemini-4-neon", r: 1, k: 5_040, u: 0 }]);
		expect(h.ledger.activeClamp("google-ai-ultra", T0)).toBeDefined();

		// A completed response is recovery evidence and clears it.
		await h.turn("gemini-4-neon", { usage: usageOf(10, 1) });
		expect(h.ledger.activeClamp("google-ai-ultra", T0)).toBeUndefined();
	});

	it("adds usage that arrives late for an observed message without counting the request again", async () => {
		const h = await tracked();
		const message = await h.turn("gemini-4-neon", { usage: usageOf(0, 0) });
		expect(h.buckets()).toEqual([{ t: T0 - (T0 % MINUTE), m: "gemini-4-neon", r: 1, k: 0, u: 0 }]);

		const late = { messageRef: message, timestamp: T0 };
		h.outcome("gemini-4-neon", { ...late, usage: usageOf(1_000, 200, 0, 0.5) });
		expect(h.buckets()).toEqual([{ t: T0 - (T0 % MINUTE), m: "gemini-4-neon", r: 1, k: 1_200, u: 0.5 }]);

		// The same report again, a smaller one, and a late failure of the same message add nothing.
		h.outcome("gemini-4-neon", { ...late, usage: usageOf(1_000, 200, 0, 0.5) });
		h.outcome("gemini-4-neon", { ...late, usage: usageOf(10, 2) });
		h.outcome("gemini-4-neon", {
			...late,
			stopReason: "error",
			errorMessage: ALLOWANCE,
			usage: usageOf(90_000, 0, 0, 9),
		});
		expect(h.buckets()).toEqual([{ t: T0 - (T0 % MINUTE), m: "gemini-4-neon", r: 1, k: 1_200, u: 0.5 }]);
		expect(h.ledger.activeClamp("google-ai-ultra", T0)).toBeUndefined();

		// Only the increase is added, per quantity: more tokens at the same cost, then more cost at fewer tokens.
		h.outcome("gemini-4-neon", { ...late, usage: usageOf(1_000, 500, 0, 0.5) });
		expect(h.buckets()).toEqual([{ t: T0 - (T0 % MINUTE), m: "gemini-4-neon", r: 1, k: 1_500, u: 0.5 }]);
		h.outcome("gemini-4-neon", { ...late, usage: usageOf(100, 0, 0, 0.75) });
		expect(h.buckets()).toEqual([{ t: T0 - (T0 % MINUTE), m: "gemini-4-neon", r: 1, k: 1_500, u: 0.75 }]);
		h.outcome("gemini-4-neon", { ...late, usage: usageOf(2_000, 0, 0, 0.1) });
		expect(h.buckets()).toEqual([{ t: T0 - (T0 % MINUTE), m: "gemini-4-neon", r: 1, k: 2_000, u: 0.75 }]);
		// The highest report of each quantity is what was ledgered, so repeating it adds nothing.
		h.outcome("gemini-4-neon", { ...late, usage: usageOf(2_000, 0, 0, 0.75) });
		expect(h.buckets()).toEqual([{ t: T0 - (T0 % MINUTE), m: "gemini-4-neon", r: 1, k: 2_000, u: 0.75 }]);
	});
});
