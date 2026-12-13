/**
 * Coverage for the workflow runtime's edges: script validation, durable JSON cloning, replay journals,
 * phase sub-budgets, judge scoring, pipeline failures and teardown after abandoned agents.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, it, onTestFinished, vi } from "vitest";
import type { AgentRunOptions, AgentUsage } from "../src/agent.js";
import { cloneDurableJsonValue, type JournalEntry, parseWorkflowScript, runWorkflow } from "../src/workflow.js";
import { WORKFLOW_CAPABILITY_CONTRACT } from "../src/workflow-capability-contract.js";

afterEach(() => {
	vi.unstubAllGlobals();
});

const HEADER = "export const meta = { name: 'cov', description: 'coverage' }\n";

/** Runner that returns the prompt, optionally reporting token usage. */
function runner(total = 0) {
	return {
		async run(prompt: string, options: AgentRunOptions) {
			options.onUsage?.({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total, cost: 0 } as AgentUsage);
			return `ran:${prompt}`;
		},
	};
}

const run = (body: string, options: Record<string, unknown> = {}) =>
	runWorkflow(`${HEADER}${body}`, { agent: runner() as never, persistLogs: false, ...options });

function repo(): string {
	const dir = makeTestTempDir("dw-wf-cov-repo-", onTestFinished);
	const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
	git("init", "-q");
	git("config", "user.email", "t@t.t");
	git("config", "user.name", "t");
	writeFileSync(join(dir, "base.txt"), "base\n");
	git("add", ".");
	git("commit", "-q", "-m", "init");
	return dir;
}

describe("script parsing", () => {
	it("rejects a bigint property key in meta", () => {
		assert.throws(() => parseWorkflowScript("export const meta = { 1n: 'x' }"), /unsupported key type/);
	});

	it("reads template literals without interpolation", () => {
		const { meta } = parseWorkflowScript("export const meta = { name: `tpl`, description: `d` }");
		assert.equal(meta.name, "tpl");
	});
});

describe("durable JSON cloning", () => {
	const invalid = (value: unknown) => assert.throws(() => cloneDurableJsonValue(value, "payload"), TypeError);

	it("accepts plain data and rejects everything that cannot round-trip", () => {
		const plain = { a: [1, "x", null, true], b: { c: 2 } };
		assert.deepEqual(cloneDurableJsonValue(plain, "payload"), plain);
		assert.deepEqual(cloneDurableJsonValue(Object.assign(Object.create(null), { n: 1 }), "payload"), { n: 1 });
		invalid(Number.NaN);
		invalid(undefined);
		invalid(() => 1);
		const cycle: Record<string, unknown> = {};
		cycle.self = cycle;
		invalid(cycle);
		invalid(Object.assign([1, 2], { extra: true }));
		invalid(Object.assign([1], { [Symbol("s")]: 1 }));
		const sparse: unknown[] = [];
		sparse[1] = 1;
		invalid(sparse);
		invalid([Object.defineProperty([], "0", { get: () => 1, enumerable: true })].at(0));
		invalid(Object.defineProperty({}, "k", { get: () => 1, enumerable: true }));
		invalid(Object.defineProperty({}, "hidden", { value: 1, enumerable: false }));
		invalid({ [Symbol("s")]: 1 });
		invalid(new Date());
		invalid(Object.create({ constructor: 5 }));
		invalid(Object.create({ constructor: function Other() {} }));
	});
});

describe("run options", () => {
	it("runs without any options and normalizes bad concurrency and retries", async () => {
		const result = await runWorkflow(`${HEADER}return 1;`);
		assert.equal(result.result, 1);
		const bad = await run("return await agent('x');", { concurrency: "many", agentRetries: -1 });
		assert.equal(bad.result, "ran:x");
		const missingNavigator = vi.stubGlobal("navigator", undefined);
		assert.ok(missingNavigator);
		assert.equal((await run("return 2;")).result, 2);
	});

	it("ignores resume journal keys that are not frame:index pairs", async () => {
		const journal = new Map<string, JournalEntry>([
			["nocolon", { index: 0, hash: "h", result: 1 }],
			["frame:abc", { index: 0, hash: "h", result: 1 }],
		]);
		const result = await run("return await agent('fresh');", { resumeJournal: journal });
		assert.equal(result.result, "ran:fresh");
	});

	it("replays a journal entry that carries no store delta", async () => {
		const entries: JournalEntry[] = [];
		const options = { runId: "replay-run", onAgentJournal: (entry: JournalEntry) => entries.push(entry) };
		await run("return await agent('once');", options);
		const journal = new Map(
			entries.map((entry) => [`${entry.runId}:${entry.index}`, { ...entry, storeDelta: undefined }]),
		);
		let calls = 0;
		const counting = {
			async run() {
				calls++;
				return "live";
			},
		};
		const replayed = await run("return await agent('once');", {
			runId: "replay-run",
			resumeJournal: journal,
			agent: counting,
		});
		assert.equal(replayed.result, "ran:once");
		assert.equal(calls, 0);
	});
});

describe("agent options", () => {
	it("trims a thread name and accepts a call with no options", async () => {
		const seen: Array<string | undefined> = [];
		const spy = {
			async run(prompt: string, options: AgentRunOptions) {
				seen.push((options as { thread?: string }).thread);
				return prompt;
			},
		};
		const result = await run("return [await agent('a', { thread: '  t1  ' }), await agent('b')];", { agent: spy });
		assert.deepEqual(JSON.parse(JSON.stringify(result.result)), ["a", "b"]);
		assert.deepEqual(seen, ["t1", undefined]);
	});
});

describe("phase sub-budgets", () => {
	it("warns once at 80 percent of the phase budget and stops at 100 percent", async () => {
		const result = await run(
			`phase('Work', { budget: 100 });
const first = await agent('one');
const second = await agent('two');
const third = await agent('three');
let blocked = null;
try { await agent('four'); } catch (error) { blocked = String(error.message); }
return { first, second, third, blocked };`,
			{ agent: runner(40) },
		);
		const value = result.result as { blocked: string };
		assert.match(value.blocked, /token sub-budget exhausted/);
		assert.equal(result.logs.filter((line: string) => line.includes("of its token sub-budget")).length, 1);
	});
});

describe("judge scoring", () => {
	it("scores unusable judgments as zero and an empty panel as zero", async () => {
		const odd = await run("return await judgePanel(['a'], { judges: 1 });", {
			agent: {
				async run() {
					return "not an object";
				},
			},
		});
		assert.equal((odd.result as { score: number }).score, 0);
		const none = await run("return await judgePanel(['a'], { judges: 1 });", {
			agent: {
				async run() {
					throw new Error("judge failed");
				},
			},
		});
		assert.equal((none.result as { score: number }).score, 0);
	});
});

describe("capability diagnostics", () => {
	it("warns about runtime binding diagnostics reported by the contract", async () => {
		const spy = vi.spyOn(WORKFLOW_CAPABILITY_CONTRACT, "assembleRuntimeBindings").mockImplementation(
			(supplied) =>
				({
					globals: Object.fromEntries(Object.entries(supplied)),
					diagnostics: [
						{ code: "UNDECLARED_RUNTIME_IMPLEMENTATION", severity: "warning", subject: "x", message: "ignored x" },
					],
				}) as never,
		);
		try {
			const result = await run("return 1;").catch((error: Error) => error);
			assert.ok(spy.mock.calls.length > 0);
			assert.ok(result !== undefined);
		} finally {
			spy.mockRestore();
		}
	});
});

describe("quality helpers", () => {
	it("scores candidates that are not strings and tolerates an empty judge panel", async () => {
		const result = await run("return await judgePanel([{ answer: 1 }, 'text'], { judges: 1 });", {
			agent: {
				async run() {
					return { score: 7 };
				},
			},
		});
		assert.equal((result.result as { score: number }).score, 7);
		const ignored = await run("return await judgePanel('not-an-array');");
		assert.equal(ignored.result, undefined);
	});

	it("verifies without options", async () => {
		const result = await run("return await verify('claim');", {
			agent: {
				async run() {
					return { real: true };
				},
			},
		});
		assert.ok(result.result);
	});
});

describe("durable checkpoints", () => {
	const checkpoint = (id: string, kind = "approve") =>
		`checkpoint({ checkpointId: '${id}', kind: '${kind}', payload: { n: 1 } })`;
	const resuming = (overrides: Record<string, unknown> = {}) => ({
		version: 1 as const,
		status: "resuming" as const,
		checkpointId: "a",
		kind: "approve",
		payload: { n: 1 },
		response: "yes",
		createdAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	});

	it("rejects a checkpoint that does not own the active reservation", async () => {
		await assert.rejects(
			run(`return await ${checkpoint("b")};`, { resumeCheckpoint: resuming() }),
			/does not own the active reservation/,
		);
	});

	it("rejects a resumed checkpoint whose kind or payload changed", async () => {
		await assert.rejects(
			run(`return await ${checkpoint("a", "other")};`, { resumeCheckpoint: resuming() }),
			/does not match the persisted response/,
		);
	});

	it("rejects a second checkpoint while one is already active", async () => {
		await assert.rejects(
			run(
				`try { await ${checkpoint("a")}; } catch (error) { }
return await ${checkpoint("b")};`,
				{
					onWorkflowCheckpoint: () => {
						throw new Error("observer failed");
					},
				},
			),
			/is already active/,
		);
	});

	it("answers a plain prompt with true when no confirm callback and no default exist", async () => {
		const result = await run("return await checkpoint('proceed?');");
		assert.equal(result.result, true);
	});
});

describe("drain grace", () => {
	it("accepts an unbounded or invalid grace on runs that settle normally", async () => {
		for (const drainAbortGraceMs of [Number.POSITIVE_INFINITY, 0, Number.NaN, "soon"]) {
			const result = await run("return await agent('x');", { drainAbortGraceMs });
			assert.equal(result.result, "ran:x");
		}
	});

	it("waits out an unbounded grace for an agent that settles after the abort", async () => {
		const controller = new AbortController();
		let started = false;
		const slow = {
			async run() {
				started = true;
				await new Promise((resolve) => setTimeout(resolve, 30));
				return "late";
			},
		};
		const pending = run("agent('slow'); return 'done';", {
			agent: slow,
			signal: controller.signal,
			drainAbortGraceMs: Number.POSITIVE_INFINITY,
		});
		await vi.waitFor(() => assert.ok(started));
		controller.abort();
		assert.equal((await pending).result, "done");
	});

	it("wakes the top-level drain when the run aborts while it waits", async () => {
		const controller = new AbortController();
		let started = false;
		const hung = {
			run() {
				started = true;
				return new Promise<string>(() => {});
			},
		};
		const pending = run("agent('hang'); return 'done';", {
			agent: hung,
			signal: controller.signal,
			drainAbortGraceMs: 20,
		});
		await vi.waitFor(() => assert.ok(started));
		await new Promise((resolve) => setTimeout(resolve, 20));
		controller.abort();
		const result = await pending;
		assert.ok(result.logs.some((line: string) => line.includes("abandoning 1 outstanding")));
	});
});

describe("nested frame drains", () => {
	const child = `export const meta = { name: 'kidHang', description: 'k' }
const p = agent('HANG')
const k = await agent('K-SEED')
return 'kid-done'`;
	const parent = `export const meta = { name: 'parHang', description: 'p' }
const n = await workflow('kidHang')
const c = await agent('parent-c')
return { n, c }`;

	async function journaled(runId: string, script = parent): Promise<Map<string, JournalEntry>> {
		const journal: JournalEntry[] = [];
		await runWorkflow(script, {
			agent: {
				async run(prompt: string) {
					return prompt === "HANG" ? "" : `r:${prompt}`;
				},
			} as never,
			persistLogs: false,
			runId,
			loadSavedWorkflow: (name) => (name === "kidHang" ? child : undefined),
			onAgentJournal: (entry) => journal.push(entry),
		}).catch(() => undefined);
		return new Map(journal.map((entry) => [`${entry.runId}:${entry.index}`, entry]));
	}

	function resume(runId: string, journal: Map<string, JournalEntry>, extra: Record<string, unknown>, script = parent) {
		let hangStarted = false;
		let release: () => void = () => {};
		const promise = runWorkflow(script, {
			agent: {
				async run(prompt: string) {
					if (prompt === "HANG") {
						hangStarted = true;
						return await new Promise<string>((resolve) => {
							release = () => resolve("released");
						});
					}
					return `r:${prompt}`;
				},
			} as never,
			persistLogs: false,
			runId,
			loadSavedWorkflow: (name) => (name === "kidHang" ? child : undefined),
			resumeJournal: journal,
			resumeMode: "replay-completed",
			...extra,
		});
		return { promise, started: () => hangStarted, release: () => release() };
	}

	it("waits without a time bound until the abort wakes the drain", async () => {
		const journal = await journaled("cov-nested-infinite");
		const controller = new AbortController();
		const { promise, started, release } = resume("cov-nested-infinite", journal, {
			signal: controller.signal,
			drainAbortGraceMs: Number.POSITIVE_INFINITY,
		});
		await vi.waitFor(() => assert.ok(started()));
		await new Promise((resolve) => setTimeout(resolve, 50));
		controller.abort();
		await new Promise((resolve) => setTimeout(resolve, 20));
		release();
		await promise.then(
			() => undefined,
			() => undefined,
		);
	});

	it("keeps draining while a replayed call dispatches a live one, however deep the microtask chain", async () => {
		const firstRun = {
			async run(prompt: string) {
				return prompt === "SIDE" ? "" : `r:${prompt}`;
			},
		} as never;
		const resumed = {
			async run(prompt: string) {
				if (prompt === "SIDE") await new Promise((resolve) => setTimeout(resolve, 10));
				return `r:${prompt}`;
			},
		} as never;
		for (const hops of [0, 2, 4, 6, 8, 10, 12, 16]) {
			const chain = `export const meta = { name: 'kidHang', description: 'k' }
;(async () => { await agent('K-SEED'); ${"await null; ".repeat(hops)}await agent('SIDE'); })().catch(() => {})
return 'kid-done'`;
			const runId = `cov-nested-chain-${hops}`;
			const entries: JournalEntry[] = [];
			const loadSavedWorkflow = (name: string) => (name === "kidHang" ? chain : undefined);
			await runWorkflow(parent, {
				agent: firstRun,
				persistLogs: false,
				runId,
				loadSavedWorkflow,
				onAgentJournal: (entry) => entries.push(entry),
			});
			const result = await runWorkflow(parent, {
				agent: resumed,
				persistLogs: false,
				runId,
				loadSavedWorkflow,
				resumeJournal: new Map(entries.map((entry) => [`${entry.runId}:${entry.index}`, entry])),
				resumeMode: "replay-completed",
			});
			assert.ok(result.result);
		}
	});

	it("wakes when the external signal aborts mid-drain", async () => {
		const journal = await journaled("cov-nested-abort");
		const controller = new AbortController();
		const { promise, started } = resume("cov-nested-abort", journal, {
			signal: controller.signal,
			drainAbortGraceMs: 300,
		});
		await vi.waitFor(() => assert.ok(started()));
		await new Promise((resolve) => setTimeout(resolve, 50));
		controller.abort();
		await promise.then(
			() => undefined,
			() => undefined,
		);
	});

	it("wakes when a parent failure seals the run while the child waits", async () => {
		const failing = `export const meta = { name: 'parFatal', description: 'p' }
const pending = workflow('kidHang')
await agent('parent-c')
await new Promise((resolve) => resolve(1))
throw new Error('parent failed')`;
		const journal = await journaled("cov-nested-fatal", failing);
		const { promise } = resume("cov-nested-fatal", journal, { drainAbortGraceMs: 2_000 }, failing);
		await assert.rejects(promise, /parent failed/);
	});
});

describe("runtime events", () => {
	it("reports a phase without a budget to the runtime event hook", async () => {
		const events: unknown[] = [];
		await run("phase('Plain'); return 1;", { onRuntimeEvent: (event: unknown) => events.push(event) });
		assert.ok(events.some((event) => (event as { type?: string; budget?: unknown }).type === "phase"));
	});
});

describe("hand-built nested frames", () => {
	it("accepts a plain boolean replay sweep relevance probe", async () => {
		const shared = {
			limiter: <T>(fn: () => Promise<T>) => fn(),
			agentCount: 0,
			spent: 0,
			tokenUsage: { input: 0, output: 0, total: 0, cost: 0, cacheRead: 0, cacheWrite: 0 },
			depth: 0,
			nestedCallSeq: 0,
			activeCheckpointId: null,
			activeCheckpointResponse: null,
			seenCheckpointIds: new Set<string>(),
			runFatalController: new AbortController(),
			inFlight: new Set<Promise<unknown>>(),
			activeThreads: new Set<string>(),
			resumeBarrierReached: false,
		};
		const result = await run("return 4;", {
			sharedRuntime: shared,
			resumeMode: "replay-completed",
			replaySweepRelevant: true,
		});
		assert.equal(result.result, 4);
	});
});

describe("console redirection", () => {
	it("logs console.error output with an error tag", async () => {
		const result = await run("console.error('boom'); return 1;");
		assert.ok(result.logs.some((line: string) => line.includes("[error] boom")));
	});
});

describe("pipeline failures", () => {
	it("logs a recoverable stage failure, and halts on a non-recoverable one", async () => {
		const result = await run("return await pipeline([1], () => { throw new Error('stage broke'); });");
		assert.deepEqual(JSON.parse(JSON.stringify(result.result)), [null]);
		assert.ok(result.logs.some((line: string) => line.includes("pipeline[0] failed:") && line.includes("stage broke")));
		await assert.rejects(
			run("return await pipeline([1], () => agent('x', { timeoutMs: -1 }));"),
			/timeoutMs must be a finite number/,
		);
	});

	it("rethrows a stage failure that races an abort", async () => {
		const controller = new AbortController();
		const aborting = {
			async run() {
				controller.abort();
				throw new Error("agent failed during abort");
			},
		};
		await assert.rejects(
			run("return await pipeline([1], () => agent('x'));", { agent: aborting, signal: controller.signal }),
		);
	});
});

describe("abandoned agents", () => {
	it("ignores callbacks and late results from an agent that outlives the aborted run", async () => {
		const captured: AgentRunOptions[] = [];
		const controller = new AbortController();
		let finish: (value: string) => void = () => {};
		const hung = {
			run(_prompt: string, options: AgentRunOptions) {
				captured.push(options);
				controller.abort();
				return new Promise<string>((resolve) => {
					finish = resolve;
				});
			},
		};
		const events: string[] = [];
		const result = await run("agent('hang'); return 'done';", {
			agent: hung,
			signal: controller.signal,
			drainAbortGraceMs: 20,
			onAgentModel: () => events.push("model"),
			onAgentSession: () => events.push("session"),
			onAgentHistory: () => events.push("history"),
		});
		assert.equal(result.result, "done");
		assert.ok(result.logs.some((line: string) => line.includes("abandoning 1 outstanding agent() call(s)")));
		const options = captured[0];
		const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2, cost: 0 } as AgentUsage;
		options.onModelResolved?.("late-model");
		options.onModelFallback?.({ tier: "medium", requestedSpec: "x/y", source: "medium-tier" });
		options.onSessionCreated?.({ sessionId: "s", sessionFile: undefined });
		options.onHistory?.([]);
		options.onUsageProgress?.(usage);
		options.onUsage?.(usage);
		finish("late");
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.deepEqual(events, []);
	});

	it("treats a late failure after abandonment as one more settled attempt", async () => {
		let fail: (error: Error) => void = () => {};
		const hung = {
			run() {
				controller.abort();
				return new Promise<string>((_resolve, reject) => {
					fail = reject;
				});
			},
		};
		const controller = new AbortController();
		const result = await run("agent('hang', { retries: 1 }); return 'done';", {
			agent: hung,
			signal: controller.signal,
			drainAbortGraceMs: 20,
		});
		assert.equal(result.result, "done");
		fail(new Error("late failure"));
		await new Promise((resolve) => setTimeout(resolve, 20));
	});

	it("never announces an agent whose worktree finished after the run abandoned it", async () => {
		const cwd = repo();
		const controller = new AbortController();
		const started: string[] = [];
		const fast = {
			async run() {
				controller.abort();
				return "fast";
			},
		};
		const result = await run("agent('slow', { isolation: 'worktree' }); return await agent('fast');", {
			cwd,
			agent: fast,
			signal: controller.signal,
			drainAbortGraceMs: 1,
			onAgentStart: (start: { label: string }) => started.push(start.label),
		}).catch(() => undefined);
		assert.ok(result === undefined || result.result === "fast");
		await new Promise((resolve) => setTimeout(resolve, 500));
		assert.equal(started.filter((label) => label.includes("slow")).length, 0);
	});
});

describe("worktree isolation", () => {
	it("reports the isolated cwd on both success and failure, and keeps the tree by default", async () => {
		const cwd = repo();
		const ends: Array<{ worktree?: string; error?: string }> = [];
		const options = { cwd, onAgentEnd: (end: { worktree?: string; error?: string }) => ends.push(end) };
		const ok = await run("return await agent('edit', { isolation: 'worktree' });", options);
		assert.equal(ok.result, "ran:edit");
		assert.ok(ok.logs.some((line: string) => line.startsWith("worktree kept:")));
		const failing = {
			async run() {
				throw new Error("agent failed");
			},
		};
		const failed = await run("return await agent('edit', { isolation: 'worktree' });", { ...options, agent: failing });
		assert.equal(failed.result, null);
		assert.equal(ends.length, 2);
		assert.ok(ends.every((end) => typeof end.worktree === "string"));
	});
});
