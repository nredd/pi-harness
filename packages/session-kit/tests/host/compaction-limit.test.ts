/**
 * The limit of the answering model in real sessions (#2017): a window of 100,000 has a limit of 90,000,
 * and Pi's trigger sits at 95,000.
 */
import { join } from "node:path";
import { type ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import {
	createHarness,
	createTestUiContext,
	fauxAssistantMessage,
	fauxToolCall,
	type Harness,
	type HarnessOptions,
} from "@nredd/pi-test-lib/harness";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { Type } from "typebox";
import { afterEach, describe, expect, it, type TestContext } from "vitest";
import { loadExtension } from "../../../subagents/tests/host/support.ts";
import { register as registerCompaction } from "../../src/compaction/index.ts";
import { type CompactRunner, defaultCompactRunner } from "../../src/compaction/precompact.ts";
import { DEFAULT_COMPACTION_CONFIG } from "../../src/config.ts";
import { PLAN_MODE_STATE_SNAPSHOT_EVENT } from "../../src/contracts.ts";

type Reply = ReturnType<typeof fauxAssistantMessage>;

/** 10,000 tokens by the faux provider's estimate. */
const BIG = 40_000;
const SMALL = 400;

const harnesses: Harness[] = [];
afterEach(async () => {
	for (const h of harnesses.splice(0)) {
		await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		h.cleanup();
	}
});

interface World {
	h: Harness;
	/** The summaries started in the background or for Pi, each with the outcome of its request. */
	summaries: Array<{ previousSummary: string | undefined; done: Promise<unknown> }>;
	/** What the session was asked to reply to, summary requests left out. */
	requests: string[];
	script(...replies: Reply[]): void;
	compactions(): Array<{ summary: string; firstKeptEntryId: string }>;
}

interface Options extends Partial<HarnessOptions> {
	/** What a summary request answers. */
	summary?: () => Reply | Promise<Reply>;
	before?: Array<(pi: ExtensionAPI) => void>;
	after?: Array<(pi: ExtensionAPI) => void>;
	modelLimits?: boolean;
	/** Let the task run ahead of the summary. */
	inFlight?: boolean;
}

async function world(
	onTestFinished: TestContext["onTestFinished"],
	{
		summary = () => fauxAssistantMessage("SUMMARY"),
		before = [],
		after = [],
		modelLimits = true,
		inFlight = false,
		...rest
	}: Options = {},
): Promise<World> {
	const root = rest.cwd ?? makeTestTempDir("compaction-limit-", onTestFinished);
	const summaries: World["summaries"] = [];
	const run: CompactRunner = (preparation, ctx, signal, instructions) => {
		const done = defaultCompactRunner(preparation, ctx, signal, instructions);
		summaries.push({ previousSummary: preparation.previousSummary, done: done.catch(() => {}) });
		return done;
	};
	const h = await createHarness({
		cwd: root,
		sessionManager: SessionManager.create(root, join(root, "sessions")),
		models: [{ id: "medium", contextWindow: 100_000 }],
		settings: { compaction: { reserveTokens: 5_000, keepRecentTokens: 2_000 }, retry: { enabled: false } },
		...rest,
		tools: [
			{
				name: "work",
				label: "work",
				description: "Do some work",
				parameters: Type.Object({ size: Type.Number() }),
				// Plan mode lets it run.
				annotations: { readOnlyHint: true },
				// Unless it runs ahead, the next reply comes after the summary that was started before it.
				execute: async (_id: string, params: unknown) => {
					if (!inFlight) await summaries.at(-1)?.done;
					await new Promise((resolve) => setImmediate(resolve));
					const { size } = params as { size: number };
					return { content: [{ type: "text" as const, text: "w".repeat(size) }], details: {} };
				},
			} as NonNullable<HarnessOptions["tools"]>[number],
		],
		extensionFactories: [
			...before,
			(pi) =>
				registerCompaction(pi, {
					compaction: { ...DEFAULT_COMPACTION_CONFIG, modelLimits },
					runCompact: run,
				}),
			// Answers the router's admission check at once, which takes 100 ms to fail open otherwise.
			(pi) => {
				pi.events.on("router:rpc:admit", (request) => {
					const { requestId } = request as { requestId: string };
					pi.events.emit(`router:rpc:admit:reply:${requestId}`, { success: true, data: { ok: true } });
				});
			},
			...after,
		],
	});
	harnesses.push(h);
	await h.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext() });
	const requests: string[] = [];
	const script: World["script"] = (...replies) => {
		h.setResponses(
			Array.from({ length: 60 }, () => (context: unknown) => {
				const text = JSON.stringify(context);
				if (text.includes("context summarization assistant")) return summary();
				requests.push(text);
				return replies.shift() ?? fauxAssistantMessage("done");
			}),
		);
	};
	const compactions = () =>
		h.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "compaction")
			.map((entry) => entry as unknown as { summary: string; firstKeptEntryId: string });
	return { h, summaries, requests, script, compactions };
}

const work = (size = BIG) => fauxAssistantMessage(fauxToolCall("work", { size }), { stopReason: "toolUse" });
/** Up to just above the limit of 90,000: the summary starts with the last of these. */
const toTheLimit = () => Array.from({ length: 9 }, () => work());

const runs = (h: Harness) => h.eventsOfType("agent_end").length;

describe("a model at its limit", () => {
	it("gets a summary put in while the task goes on", async ({ onTestFinished }) => {
		const { h, summaries, requests, script, compactions } = await world(onTestFinished);
		script(...toTheLimit(), work(SMALL), work(SMALL));
		await h.session.prompt("TASK-START");

		expect(runs(h)).toBe(1);
		expect(requests).toHaveLength(12);
		expect(summaries).toHaveLength(1);
		expect(compactions()).toHaveLength(1);
		// Written at the limit, put in after the next reply, and the request after that is the first to have it.
		expect(requests[9]).not.toContain("SUMMARY");
		expect(requests[10]).toContain("SUMMARY");
		expect(requests[10]).toContain("$PI_SESSION_FILE");
		expect(h.session.getContextUsage()?.tokens).toBeLessThan(30_000);
		expect(h.eventsOfType("compaction_start")).toEqual([]);
		expect(h.eventsOfType("entry_appended").filter((event) => event.entry.type === "compaction")).toHaveLength(1);
	});

	it("has `todo` remind of its steps when the state block is cut off before them", async ({ onTestFinished }) => {
		const { h, requests, script } = await world(onTestFinished, {
			before: [
				await loadExtension("todo"),
				(pi) => {
					pi.events.on(PLAN_MODE_STATE_SNAPSHOT_EVENT, (query) => {
						(query as { reply: (snapshot: unknown) => void }).reply({
							active: true,
							mode: "manual",
							phase: "executing",
							replanTriggers: ["a long trigger ".repeat(400)],
						});
					});
				},
			],
		});
		const steps = [{ title: "LAND-IT", status: "pending" }];
		script(
			fauxAssistantMessage(fauxToolCall("update_steps", { steps }), { stopReason: "toolUse" }),
			...toTheLimit(),
			work(SMALL),
			work(SMALL),
		);
		await h.session.prompt("TASK-START");
		const swapped = requests.findIndex((request) => request.includes("SUMMARY"));
		expect(swapped).toBeGreaterThan(0);
		expect(requests[swapped]).not.toContain("Steps:");
		expect(requests[swapped]).toContain("LAND-IT");
	});

	it("compacts a second time in the same task, on top of the first summary", async ({ onTestFinished }) => {
		const { h, summaries, script, compactions } = await world(onTestFinished);
		script(...toTheLimit(), work(SMALL), ...toTheLimit(), work(SMALL));
		await h.session.prompt("TASK-START");

		expect(runs(h)).toBe(1);
		expect(h.eventsOfType("compaction_start")).toEqual([]);
		expect(compactions()).toHaveLength(2);
		expect(summaries).toHaveLength(2);
		expect(summaries[1]?.previousSummary).toContain("SUMMARY");
		expect(summaries[1]?.previousSummary).not.toContain("$PI_SESSION_FILE");
	});

	it("takes a plain /compact right after a swap", async ({ onTestFinished }) => {
		const { h, script, compactions } = await world(onTestFinished);
		// The reply after the swap is large enough for there to be something to summarize again.
		script(...toTheLimit(), work(SMALL), fauxAssistantMessage("w".repeat(BIG)));
		await h.session.prompt("TASK-START");
		expect(h.eventsOfType("compaction_start")).toEqual([]);
		expect(compactions()).toHaveLength(1);
		await h.session.compact();
		expect(compactions()).toHaveLength(2);
	});

	it("takes /compact with instructions, and a plain one later", async ({ onTestFinished }) => {
		const { h, summaries, script, compactions } = await world(onTestFinished);
		script(...toTheLimit(), work(SMALL), work(), work(SMALL));
		await h.session.prompt("TASK-START");
		expect(h.eventsOfType("compaction_start")).toEqual([]);
		await h.session.compact("keep the numbers");
		expect(summaries).toHaveLength(2);
		expect(compactions()).toHaveLength(2);
		script(work(), work(SMALL));
		await h.session.prompt("go on");
		await h.session.compact();
		expect(compactions()).toHaveLength(3);
	});

	it("goes without a summary that failed, and doesn't pay again on the next turn", async ({ onTestFinished }) => {
		const failed = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "summary refused" });
		const { h, summaries, script, compactions } = await world(onTestFinished, {
			summary: failed,
			settings: { compaction: { reserveTokens: 1_000, keepRecentTokens: 5_000 }, retry: { enabled: false } },
		});
		script(...toTheLimit(), work(SMALL), work(SMALL), work(SMALL));
		await h.session.prompt("TASK-START");
		expect(runs(h)).toBe(1);
		expect(summaries).toHaveLength(1);
		expect(compactions()).toEqual([]);
	});

	it("lets Pi's trigger wait for the summary being written", async ({ onTestFinished }) => {
		const { h, summaries, requests, script, compactions } = await world(onTestFinished, {
			inFlight: true,
			summary: () => new Promise((resolve) => setTimeout(() => resolve(fauxAssistantMessage("SUMMARY")), 200)),
		});
		// The ninth result crosses the limit of 90,000 and the tenth Pi's trigger of 95,000.
		script(...toTheLimit(), work());
		await h.session.prompt("TASK-START");
		expect(runs(h)).toBe(1);
		expect(summaries).toHaveLength(1);
		expect(compactions()).toHaveLength(1);
		expect(h.eventsOfType("compaction_end")).toMatchObject([{ reason: "threshold" }]);
		// Pi's own compaction appends no entry event, so `subagents` can't count one twice.
		expect(h.eventsOfType("entry_appended").filter((event) => event.entry.type === "compaction")).toEqual([]);
		expect(requests.at(-1)).toContain("SUMMARY");
	});

	it("ends at once when the user aborts while Pi's trigger waits", async ({ onTestFinished }) => {
		const { h, script, compactions } = await world(onTestFinished, {
			inFlight: true,
			summary: () => new Promise(() => {}),
		});
		script(...toTheLimit(), work());
		const waiting = new Promise<void>((resolve) => {
			h.session.subscribe((event) => {
				if (event.type === "compaction_start") setTimeout(resolve, 20);
			});
		});
		const done = h.session.prompt("TASK-START");
		await waiting;
		await h.session.abort();
		await done;
		expect(compactions()).toEqual([]);
	});

	it("leaves an overflow to Pi, whose retry gets the ready summary", async ({ onTestFinished }) => {
		const overflow = fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" });
		const { h, summaries, requests, script, compactions } = await world(onTestFinished);
		script(...toTheLimit(), overflow);
		await h.session.prompt("TASK-START");

		expect(summaries).toHaveLength(1);
		expect(compactions()).toHaveLength(1);
		expect(h.eventsOfType("compaction_end")).toMatchObject([{ reason: "overflow", willRetry: true }]);
		// The retry ran, on the compacted history.
		expect(requests).toHaveLength(11);
		expect(requests.at(-1)).toContain("SUMMARY");
	});

	it("keeps the summary for the next turn when another extension drops the entry", async ({ onTestFinished }) => {
		let dropped = 0;
		const { h, summaries, script, compactions } = await world(onTestFinished, {
			after: [
				(pi) => {
					pi.on("turn_end", (event) => {
						if (dropped || !event.entries.some((entry) => entry.type === "compaction")) return undefined;
						dropped++;
						return { entries: event.entries.filter((entry) => entry.type !== "compaction") };
					});
				},
			],
		});
		script(...toTheLimit(), work(SMALL), work(SMALL), work(SMALL));
		await h.session.prompt("TASK-START");
		expect(dropped).toBe(1);
		expect(summaries).toHaveLength(1);
		expect(compactions()).toHaveLength(1);
	});

	it("follows the router to a model with a lower limit", async ({ onTestFinished }) => {
		let target = "large";
		const { h, summaries, script, compactions } = await world(onTestFinished, {
			models: [
				{ id: "large", contextWindow: 1_000_000 },
				{ id: "medium", contextWindow: 100_000 },
			],
			before: [
				(pi) => {
					pi.registerVirtualModel({
						provider: "router",
						id: "auto",
						name: "Auto",
						route: (_request, ctx) => ({
							model: ctx.modelRegistry.find("faux", target) as NonNullable<typeof ctx.model>,
							thinkingLevel: "off" as const,
						}),
					});
				},
			],
		});
		const virtual = h.session.extensionRunner.createContext().modelRegistry.find("router", "auto");
		if (!virtual) throw new Error("no virtual model");
		await h.session.setModel(virtual);
		script(...toTheLimit(), work(SMALL));
		await h.session.prompt("TASK-START");
		expect(summaries).toEqual([]);

		target = "medium";
		script(work(SMALL), work(SMALL));
		await h.session.prompt("go on");
		expect(summaries).toHaveLength(1);
		expect(compactions()).toHaveLength(1);
	});

	it("compacts a resumed session that is over the limit", async ({ onTestFinished }) => {
		const earlier = await world(onTestFinished, { modelLimits: false });
		earlier.script(...toTheLimit());
		await earlier.h.session.prompt("TASK-START");
		expect(earlier.compactions()).toEqual([]);

		const file = earlier.h.sessionManager.getSessionFile();
		if (!file) throw new Error("no session file");
		const resumed = await world(onTestFinished, {
			cwd: earlier.h.cwd,
			sessionManager: SessionManager.open(file),
		});
		resumed.script(work(SMALL), work(SMALL));
		await resumed.h.session.prompt("go on");
		expect(resumed.summaries).toHaveLength(1);
		expect(resumed.compactions()).toHaveLength(1);
		expect(resumed.requests.at(-1)).toContain("SUMMARY");
	});

	it("stays in Plan mode across the swap", async ({ onTestFinished }) => {
		const { h, summaries, requests, script, compactions } = await world(onTestFinished, {
			before: [await loadExtension("plan-mode")],
		});
		script();
		await h.session.prompt("/plan start");
		// Plan mode withholds `work`, so the context grows with what the user writes.
		for (let i = 0; i < 11; i++) {
			await h.session.prompt("w".repeat(BIG));
			await summaries.at(-1)?.done;
		}
		expect(h.eventsOfType("compaction_start")).toEqual([]);
		expect(compactions()).toHaveLength(1);
		expect(compactions()[0]?.summary).toContain("Plan: mode=");
		// Its tool is still the one on offer afterwards.
		expect(requests.at(-1)).toContain("exit_plan_mode");
	});

	it("leaves a session alone with compaction switched off", async ({ onTestFinished }) => {
		const { h, summaries, script, compactions } = await world(onTestFinished, {
			settings: { compaction: { enabled: false, reserveTokens: 5_000, keepRecentTokens: 2_000 } },
		});
		script(...toTheLimit(), work(SMALL), work(SMALL));
		await h.session.prompt("TASK-START");
		expect(summaries).toEqual([]);
		expect(compactions()).toEqual([]);
	});
});
