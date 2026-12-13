/** Evidence-chain failover through real sessions: faux `google` (metered) and `anthropic` (OAuth or API key). */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	createHarness,
	createTestUiContext,
	fauxAssistantMessage,
	type Harness,
	registerFauxProvider,
} from "@nredd/pi-test-lib/harness";
import { afterEach, describe, expect, it } from "vitest";
import { type CollectorHandle, registerCollector } from "../../src/collectors.ts";
import type { ChainEntry, Profile, ProviderConfig } from "../../src/config.ts";
import { ExhaustionTracker } from "../../src/exhaustion.ts";
import { createSubscriptionRouter } from "../../src/index.ts";
import { refKey } from "../../src/model-ref.ts";
import { UsageService } from "../../src/usage.ts";
import { Clock } from "../fixtures/router.ts";

const MINUTE = 60_000;
const CARBON: ChainEntry = { provider: "google", id: "gemini-4-carbon" };
const NEON: ChainEntry = { provider: "google", id: "gemini-4-neon" };
const VERTEX: ChainEntry = { provider: "google-vertex", id: "gemini-4-carbon" };
const SONNET: ChainEntry = { provider: "anthropic", id: "claude-sonnet-5-5" };
const TERRA: ChainEntry = { provider: "openai-codex", id: "gpt-5.6-terra" };

function rpc(...details: unknown[]): string {
	return `429: ${JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", details } })}`;
}
const quotaId = (id: string) => ({
	"@type": "type.googleapis.com/google.rpc.QuotaFailure",
	violations: [{ quotaId: id }],
});
const retryDelay = (delay: string) => ({ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: delay });

const DAILY = rpc(quotaId("GenerateRequestsPerDayPerProjectPerModel"));
const PER_MINUTE = rpc(quotaId("GenerateRequestsPerMinutePerProjectPerModel"));
const _HINT_95S = rpc(retryDelay("95s"));
const _HINT_2H = rpc(retryDelay("7200s"));
const BARE = "429 Too Many Requests";
const BILLING = "402: prepayment credits depleted";
const AUTH = '403 {"error":{"code":403,"message":"quota project permission denied","status":"PERMISSION_DENIED"}}';

/** One scripted outcome: success, an error message, or partial text plus an error. */
type Step =
	| { kind: "success" }
	| { kind: "error"; error: string }
	| { kind: "partial"; partial: string; error: string };
const OK: Step = { kind: "success" };
const fail = (error: string): Step => ({ kind: "error", error });

interface Options {
	chain: ChainEntry[];
	strategy?: Profile["strategy"];
	providers?: Record<string, ProviderConfig>;
	/** Credentials per provider; `anthropic` OAuth reads usage through `usagePercent`. */
	tokens?: Record<string, string>;
	/** Anthropic usage utilization, or an HTTP status for a failed read. Mutable through `Scenario.usage`. */
	usage?: { percent: number } | { status: number };
	clock?: Clock;
}

/** A real router session with a real usage service whose only transport is scripted. */
class Scenario {
	readonly calls: string[] = [];
	/** Each response's message timestamp, parallel to `calls`. */
	readonly times: number[] = [];
	readonly fetches: string[] = [];
	readonly clock: Clock;
	readonly tracker: ExhaustionTracker;
	readonly notifications: string[] = [];
	readonly scripts = new Map<string, Step[]>();
	harness!: Harness;
	usage: { percent: number } | { status: number };
	/** Runs inside each usage fetch, before it answers; the fetch waits for it. */
	onFetch?: () => void | Promise<void>;
	/** The session's extension event bus, for the pi-subagents RPCs. */
	events!: ExtensionAPI["events"];
	private readonly registrations = [
		registerFauxProvider({ provider: "google", models: [{ id: CARBON.id }, { id: NEON.id }] }),
		registerFauxProvider({ provider: "google-vertex", models: [{ id: VERTEX.id }] }),
		registerFauxProvider({ provider: "anthropic", models: [{ id: SONNET.id }] }),
		registerFauxProvider({ provider: "openai-codex", models: [{ id: TERRA.id }] }),
	];

	constructor(readonly options: Options) {
		this.clock = options.clock ?? new Clock();
		this.tracker = new ExhaustionTracker(this.clock.now, this.clock.now);
		this.usage = options.usage ?? { percent: 0 };
	}

	async start(): Promise<this> {
		const { clock, options } = this;
		const usage = new UsageService({
			now: clock.now,
			getAccessToken: async (_ctx, provider) => options.tokens?.[provider],
			fetch: async (url) => {
				this.fetches.push(url);
				await this.onFetch?.();
				const read = this.usage;
				if ("status" in read) return new Response(null, { status: read.status });
				const resets_at = new Date(clock.now() + 3 * 3_600_000).toISOString();
				return new Response(JSON.stringify({ five_hour: { utilization: read.percent, resets_at } }));
			},
		});
		const profile: Profile = {
			id: "mixed",
			name: "Mixed",
			chain: options.chain,
			...(options.strategy ? { strategy: options.strategy } : {}),
		};
		this.harness = await createHarness({
			useModelRuntimeStream: true,
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 0 } },
			extensionFactories: [
				(pi) => {
					this.events = pi.events;
				},
				createSubscriptionRouter({
					config: { ok: true, profiles: [profile], ...(options.providers ? { providers: options.providers } : {}) },
					usage,
					tracker: this.tracker,
					now: clock.now,
				}),
			],
		});
		for (const registration of this.registrations) {
			const model = registration.getModel();
			this.harness.session.modelRuntime.registerProvider(model.provider, {
				baseUrl: model.baseUrl,
				apiKey: "faux",
				api: registration.api,
				models: registration.models,
			});
			registration.setResponses(
				Array.from({ length: 16 }, () => (_context, _options, _state, physical) => this.respond(physical)),
			);
		}
		await this.harness.session.bindExtensions({
			mode: "rpc",
			uiContext: createTestUiContext({
				notify: (message) => {
					this.notifications.push(message);
				},
			}),
		});
		const model = this.harness.session.modelRuntime.getModel("router", "mixed");
		if (!model) throw new Error("router/mixed was not registered");
		await this.harness.session.setModel(model);
		return this;
	}

	script(entry: ChainEntry, ...steps: Step[]): this {
		this.scripts.set(refKey(entry), steps);
		return this;
	}

	private respond(physical: { provider: string; id: string }): AssistantMessage {
		const key = refKey(physical);
		this.calls.push(key);
		const step = this.scripts.get(key)?.shift() ?? OK;
		// Every response takes a second, so distinct failures have distinct timestamps.
		this.clock.advance(1000);
		const timestamp = this.clock.now();
		this.times.push(timestamp);
		switch (step.kind) {
			case "success":
				return fauxAssistantMessage(`answered by ${key}`, { timestamp });
			case "error":
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: step.error, timestamp });
			case "partial":
				return fauxAssistantMessage(step.partial, { stopReason: "error", errorMessage: step.error, timestamp });
		}
	}

	/** Assistant completions for one prompt. */
	async prompt(): Promise<AssistantMessage[]> {
		const before = this.harness.events.length;
		await this.harness.session.prompt("exercise evidence");
		return this.harness.events
			.slice(before)
			.flatMap((event) => (event.type === "message_end" && event.message.role === "assistant" ? [event.message] : []));
	}

	/** One `router:rpc:admit` round trip. */
	admit(model: string): Promise<unknown> {
		return new Promise((resolve) => {
			this.events.on("router:rpc:admit:reply:admission", (reply) => resolve((reply as { data: unknown }).data));
			this.events.emit("router:rpc:admit", { requestId: "admission", model });
		});
	}

	cleanup(): void {
		this.harness?.cleanup();
		for (const registration of this.registrations) registration.unregister();
	}
}

let scenario: Scenario | undefined;
afterEach(() => scenario?.cleanup());

async function run(options: Options): Promise<Scenario> {
	scenario = new Scenario(options);
	return scenario.start();
}

describe("uncollected metered providers fail over on inferred evidence", () => {
	it("S7: per-minute throttles never mark and core retries the same model", async () => {
		const s = await run({ chain: [CARBON, NEON] });
		s.script(CARBON, fail(PER_MINUTE), fail(PER_MINUTE), fail(PER_MINUTE), fail(PER_MINUTE));
		await s.prompt();
		expect(s.calls).toEqual(Array(4).fill("google/gemini-4-carbon"));
		expect(s.tracker.active()).toEqual([]);
	});

	it("S8: a success between two unknown 429s resets the count", async () => {
		const s = await run({ chain: [CARBON, NEON] });
		s.script(CARBON, fail(BARE), OK, fail(BARE), OK);
		await s.prompt();
		s.clock.advance(MINUTE);
		await s.prompt();
		expect(s.calls).toEqual(Array(4).fill("google/gemini-4-carbon"));
		expect(s.tracker.active()).toEqual([]);
	});

	it("S9/K3: a terminal 402 is not confirmed at settle: the error stands, nothing is marked or switched (#1720)", async () => {
		const s = await run({ chain: [CARBON, NEON, VERTEX] });
		s.script(CARBON, fail(BILLING));
		const messages = await s.prompt();
		expect(s.calls).toEqual(["google/gemini-4-carbon"]);
		expect(messages.at(-1)).toMatchObject({ stopReason: "error", errorMessage: BILLING });
		expect(s.tracker.active()).toEqual([]);
		expect(s.notifications).toEqual([]);
		expect(s.harness.session.sessionManager.getBranch().filter((entry) => entry.type === "context_edit")).toEqual([]);
		// Only a fresh request dispatches again, and it routes from the unchanged evidence to the same first entry.
		s.script(CARBON, OK);
		await s.prompt();
		expect(s.calls).toEqual(["google/gemini-4-carbon", "google/gemini-4-carbon"]);
	});

	it("auth failures surface and never mark, even when they mention quota", async () => {
		const s = await run({ chain: [CARBON, NEON] });
		s.script(CARBON, fail(AUTH), fail(AUTH), fail(AUTH), fail(AUTH));
		const messages = await s.prompt();
		expect(s.calls.every((call) => call === "google/gemini-4-carbon")).toBe(true);
		expect(messages.at(-1)).toMatchObject({ stopReason: "error", errorMessage: AUTH });
		expect(s.tracker.active()).toEqual([]);
	});
});

describe("collected providers keep read-only confirmation", () => {
	const OAUTH = { anthropic: "synthetic-oauth" };

	it.each([
		[
			"quota-worded 401",
			'401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token lacks quota scope"}}',
		],
		["quota-worded 503", "503: quota backend failed"],
		["safety stop mentioning quota", "Provider stopped with: SAFETY (quota)"],
		["per-minute throttle", PER_MINUTE],
	])("S10-S12: a %s never marks, even when a fresh read would show the block", async (_name, text) => {
		const s = await run({ chain: [SONNET, NEON], tokens: OAUTH });
		s.usage = { percent: 100 };
		s.script(SONNET, fail(text), fail(text), fail(text), fail(text));
		const messages = await s.prompt();
		expect(s.calls.every((call) => call === "anthropic/claude-sonnet-5-5")).toBe(true);
		expect(messages.at(-1)).toMatchObject({ stopReason: "error", errorMessage: text });
		expect(s.tracker.active()).toEqual([]);
	});

	it("S7: a hint-only failure under 60 seconds never reads or marks", async () => {
		const s = await run({ chain: [SONNET, NEON], tokens: OAUTH });
		const before = s.fetches.length;
		s.usage = { percent: 100 };
		const short = "429: retry in 30s";
		s.script(SONNET, fail(short), fail(short), fail(short), fail(short));
		await s.prompt();
		expect(s.calls).toEqual(Array(4).fill("anthropic/claude-sonnet-5-5"));
		expect(s.fetches.length).toBe(before);
		expect(s.tracker.active()).toEqual([]);
	});

	// Decision record: a weak match never reads.
	it("S15: a weak gate match never reads or marks, even when a fresh read would show the block", async () => {
		const s = await run({ chain: [SONNET, NEON], tokens: OAUTH });
		const before = s.fetches.length;
		s.usage = { percent: 100 };
		const weak = "processed 429 tokens";
		s.script(SONNET, fail(weak), fail(weak), fail(weak), OK);
		const messages = await s.prompt();
		expect(s.calls).toEqual(Array(4).fill("anthropic/claude-sonnet-5-5"));
		expect(messages.at(-1)).toMatchObject({ stopReason: "stop" });
		expect(s.fetches.length).toBe(before);
		expect(s.tracker.active()).toEqual([]);
	});

	it("S2: a fresh read with room is authoritative; a daily token never reaches inference", async () => {
		const s = await run({ chain: [SONNET, NEON], tokens: OAUTH, usage: { percent: 40 } });
		s.script(SONNET, fail(DAILY), fail(DAILY), fail(DAILY), fail(DAILY));
		await s.prompt();
		expect(s.calls).toEqual(Array(4).fill("anthropic/claude-sonnet-5-5"));
		expect(s.tracker.active()).toEqual([]);
	});

	it("S3: a failed read confirms nothing by default", async () => {
		const s = await run({ chain: [SONNET, NEON], tokens: OAUTH, usage: { status: 500 } });
		s.script(SONNET, fail(DAILY), fail(DAILY), fail(DAILY), fail(DAILY));
		await s.prompt();
		expect(s.calls).toEqual(Array(4).fill("anthropic/claude-sonnet-5-5"));
		expect(s.fetches.length).toBeGreaterThan(0);
		expect(s.tracker.active()).toEqual([]);
	});

	it("S3: a registered collector without a usage credential confirms nothing", async () => {
		const s = await run({ chain: [SONNET, NEON] });
		s.script(SONNET, fail(DAILY), fail(DAILY), fail(DAILY), fail(DAILY));
		await s.prompt();
		expect(s.calls).toEqual(Array(4).fill("anthropic/claude-sonnet-5-5"));
		expect(s.tracker.active()).toEqual([]);
	});

	it("S3: a collector replaced during confirmation confirms nothing", async () => {
		let handle: CollectorHandle | undefined;
		const replacement = { provider: "google", kind: "custom", read: async () => ({ windows: [] }) } as const;
		// Warm-ups before the failure read normally; the confirmation read retires its own registration.
		handle = registerCollector({
			provider: "google",
			kind: "custom",
			read: async () => {
				if (scenario?.calls.length) handle?.replace(replacement);
				return { windows: [] };
			},
		});
		try {
			const s = await run({ chain: [CARBON, NEON], tokens: { google: "synthetic-oauth" } });
			s.script(CARBON, fail(DAILY));
			await s.prompt();
			expect(s.calls).toEqual(["google/gemini-4-carbon", "google/gemini-4-carbon"]);
			expect(s.tracker.active()).toEqual([]);
		} finally {
			handle();
		}
	});
});

describe("chain situations", () => {
	it("C2: a balanced chain uses the metered member only while measured ones are blocked", async () => {
		const s = await run({
			chain: [NEON, SONNET],
			strategy: "balanced",
			tokens: { anthropic: "synthetic-oauth" },
			usage: { percent: 90 },
		});
		await s.prompt();
		// Warm the anthropic cache, then route again: measured beats fallback even at 90% used.
		await s.prompt();
		expect(s.calls.at(-1)).toBe("anthropic/claude-sonnet-5-5");
		// Once the measured member is blocked, the metered member is the fallback.
		s.usage = { percent: 100 };
		s.clock.advance(MINUTE);
		await s.harness.session.prompt("/router refresh");
		await s.prompt();
		expect(s.calls.at(-1)).toBe("google/gemini-4-neon");
	});

	it("C9: a terminal failure starts no evidence read, so there is nothing to cancel and no edit or mark", async () => {
		const s = await run({
			chain: [SONNET, NEON],
			tokens: { anthropic: "synthetic-oauth" },
			providers: { anthropic: { fallbackOnReadError: true } },
		});
		await s.harness.session.prompt("/router refresh");
		const before = s.fetches.length;
		s.usage = { status: 500 };
		s.script(SONNET, fail(BILLING));
		await s.prompt();
		expect(s.fetches.length).toBe(before);
		expect(s.calls).toEqual(["anthropic/claude-sonnet-5-5"]);
		expect(s.tracker.active()).toEqual([]);
		expect(s.harness.session.sessionManager.getBranch().filter((entry) => entry.type === "context_edit")).toEqual([]);
		expect(s.notifications.filter((text) => text.includes("out of quota"))).toEqual([]);
		expect(s.harness.eventsOfType("message_end").at(-1)?.message).toMatchObject({ errorMessage: BILLING });
	});

	it("C10: a terminal failure with partial output is not confirmed, edited, continued or marked (#1720)", async () => {
		const s = await run({ chain: [CARBON, VERTEX] });
		s.script(CARBON, { kind: "partial", partial: "visible", error: BILLING });
		const messages = await s.prompt();
		expect(s.calls).toEqual(["google/gemini-4-carbon"]);
		expect(messages.at(-1)).toMatchObject({ stopReason: "error", errorMessage: BILLING });
		expect(s.tracker.active()).toEqual([]);
		expect(s.harness.session.sessionManager.getBranch().filter((entry) => entry.type === "context_edit")).toEqual([]);
		expect(s.notifications.filter((text) => text.includes("out of quota"))).toEqual([]);
		// Nothing was marked, so the next request routes to the same first entry again.
		await s.prompt();
		expect(s.calls.at(-1)).toBe("google/gemini-4-carbon");
	});

	it("/router reset forgets failure counts", async () => {
		const s = await run({ chain: [CARBON, NEON] });
		// One counted unknown 429, then per-minute throttles exhaust core retries without a success.
		s.script(CARBON, fail(BARE), fail(PER_MINUTE), fail(PER_MINUTE), fail(PER_MINUTE));
		await s.prompt();
		await s.harness.session.prompt("/router reset");
		// The first unknown 429 was forgotten: one more within 10 minutes is not a repeat.
		s.script(CARBON, fail(BARE), OK);
		s.clock.advance(MINUTE);
		await s.prompt();
		expect(s.tracker.active()).toEqual([]);
		expect(s.calls).toEqual(Array(6).fill("google/gemini-4-carbon"));
	});
});
