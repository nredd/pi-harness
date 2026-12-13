import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, test, vi } from "vitest";
import type { AgentUsage } from "../src/agent.js";
import { WorkflowCheckpointSuspensionError, WorkflowError, WorkflowErrorCode } from "../src/errors.js";
import type { PersistedRunState } from "../src/run-persistence.js";
import type { WorkflowRunResult } from "../src/workflow.js";
import { _setPausedExecutionSettleTimeoutForTests, WorkflowManager } from "../src/workflow-manager.js";
import { withFakeHomeAsync } from "./fixtures/fake-home.js";

type RunWorkflowOptions = Record<string, any>;

const hooks = vi.hoisted(() => ({
	run: undefined as undefined | ((script: string, options: Record<string, any>) => Promise<unknown>),
}));

// Delegates to the real runner unless a test scripts it, so the manager's observer callbacks
// can be driven directly with events a real run cannot produce on demand.
vi.mock("../src/workflow.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/workflow.js")>();
	return {
		...actual,
		runWorkflow: (script: string, options: Record<string, any>) =>
			hooks.run ? hooks.run(script, options) : actual.runWorkflow(script, options),
	};
});

afterEach(() => {
	hooks.run = undefined;
	_setPausedExecutionSettleTimeoutForTests(undefined);
	vi.useRealTimers();
});

// ----------------------------------------------------------------------------- fixtures

const ONE_AGENT = `export const meta = { name: 'cov_manager', description: 'one agent' }
const a = await agent('do it', { label: 'a' })
return { a }`;

const WITH_PHASES = `export const meta = { name: 'cov_phases', description: 'phases', phases: [{ title: 'Work' }] }
phase('Work')
return await agent('do it', { label: 'a' })`;

const CHECKPOINT = `export const meta = { name: 'cov_gate', description: 'gate' }
await checkpoint({ kind: 'custom', checkpointId: 'gate-1', payload: {} })
return await agent('after', { label: 'after' })`;

function okAgent(result: unknown = "ok") {
	return {
		async run(_prompt: string, options?: { onUsage?: (u: AgentUsage) => void }) {
			options?.onUsage?.({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2, cost: 0 });
			return result;
		},
	};
}

function fakeResult(overrides: Partial<WorkflowRunResult> = {}): WorkflowRunResult {
	return {
		meta: { name: "cov_manager", description: "d" },
		result: "done",
		logs: [],
		phases: [],
		agentCount: 1,
		durationMs: 1,
		...overrides,
	};
}

async function withEnv<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
	const home = makeOwnedTempDir("pi-dw-mgr-cov-home-").dir;
	const cwd = makeOwnedTempDir("pi-dw-mgr-cov-cwd-").dir;
	try {
		return await withFakeHomeAsync(home, () => fn(cwd));
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	}
}

function manager(cwd: string, agent: object | undefined = okAgent()) {
	const m = new WorkflowManager({ cwd, agent: agent as never });
	m.on("error", () => {});
	m.on("paused", () => {});
	return m;
}

function savedRun(overrides: Partial<PersistedRunState> = {}): PersistedRunState {
	const now = new Date().toISOString();
	return {
		runId: "saved-run",
		workflowName: "cov_manager",
		script: ONE_AGENT,
		status: "paused",
		phases: [],
		agents: [],
		logs: [],
		startedAt: now,
		updatedAt: now,
		...overrides,
	};
}

/** A gate the scripted runner waits on, so a test can act while the run is in flight. */
function gate() {
	let release: () => void = () => {};
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

const settle = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
		await settle(5);
	}
}

// ----------------------------------------------------------------------------- construction and accessors

test(
	"a manager with no options binds to the process directory and exposes its session and registry",
	withEnv.bind(null, async () => {
		const m = new WorkflowManager();
		assert.equal(m.getCwd(), process.cwd());
		m.setSessionId("sess-1", "/tmp/sess-1.jsonl");
		assert.equal(m.getSessionId(), "sess-1");
		assert.equal(m.getSessionFile(), "/tmp/sess-1.jsonl");
		assert.equal(m.getModelRegistry(), undefined);
		const registry = {} as never;
		m.setModelRegistry(registry);
		assert.equal(m.getModelRegistry(), registry);
	}),
);

// ----------------------------------------------------------------------------- adoptLiveRunsToSession

test(
	"adopting runs into a session skips terminal runs, foreign rows and failed metadata updates",
	withEnv.bind(null, async (cwd) => {
		const m = manager(cwd);
		m.setSessionId("old");
		assert.equal(m.adoptLiveRunsToSession(undefined), 0, "without a target session nothing is adopted");

		// A completed in-memory run with nothing undelivered keeps its session.
		const done = m.startInBackground(ONE_AGENT);
		await done.promise;
		assert.equal(m.adoptLiveRunsToSession("new", "old"), 0);
		assert.equal(m.getRun(done.runId)?.sessionId, "old");

		const persistence = m.getPersistence();
		const pending = { kind: "complete" as const, deliveryId: "d1" };
		// Disk-only rows: already in memory, already owned, owned by someone else, and adoptable.
		persistence.save(savedRun({ runId: "mem", status: "completed", sessionId: "old", pendingDelivery: pending }));
		(m as any).runs.set("mem", { runId: "mem" });
		persistence.save(savedRun({ runId: "owned", status: "completed", sessionId: "new", pendingDelivery: pending }));
		persistence.save(savedRun({ runId: "foreign", status: "completed", sessionId: "other", pendingDelivery: pending }));
		persistence.save(savedRun({ runId: "mine", status: "completed", sessionId: "old", pendingDelivery: pending }));
		persistence.save(savedRun({ runId: "mine2", status: "completed", sessionId: "old", pendingDelivery: pending }));

		const update = vi.spyOn(persistence, "updateMetadata").mockReturnValueOnce(false);
		const adopted = m.adoptLiveRunsToSession("new", "old");
		update.mockRestore();
		// One of the two adoptable rows lost its metadata update; the other was re-homed.
		assert.equal(adopted, 1);
		const owners = ["mine", "mine2"].map((id) => persistence.load(id)?.sessionId).sort();
		assert.deepEqual(owners, ["new", "old"]);
		// With no previous session known, disk-only rows are never claimed.
		const none = new WorkflowManager({ cwd });
		assert.equal(none.adoptLiveRunsToSession("new"), 0);
	}),
);

// ----------------------------------------------------------------------------- start paths

test(
	"a workflow name with no slug characters still gets a readable run id",
	withEnv.bind(null, async (cwd) => {
		const m = manager(cwd);
		const script = ONE_AGENT.replace("cov_manager", "!!!");
		const { runId, promise } = m.startInBackground(script);
		await promise;
		assert.match(runId, /^workflow-/);
	}),
);

test(
	"starting a run fails cleanly when its lease or its first save fails",
	withEnv.bind(null, async (cwd) => {
		const m = manager(cwd);
		const persistence = m.getPersistence();

		vi.spyOn(persistence, "acquireRunLease").mockReturnValueOnce(null);
		assert.throws(() => m.startInBackground(ONE_AGENT), /Could not acquire workflow run lease/);
		vi.spyOn(persistence, "acquireRunLease").mockReturnValueOnce(null);
		await assert.rejects(m.runSync(ONE_AGENT), /Could not acquire workflow run lease/);

		const release = vi.spyOn(persistence, "releaseRunLease");
		vi.spyOn(persistence, "save").mockImplementationOnce(() => {
			throw new Error("disk full");
		});
		assert.throws(() => m.startInBackground(ONE_AGENT), /disk full/);
		assert.equal(release.mock.calls.length, 1, "the lease is released");
		assert.equal(m.listLiveRuns().length, 0, "the half-started run is forgotten");
	}),
);

test(
	"runSync tracks a run that declares phases",
	withEnv.bind(null, async (cwd) => {
		const m = manager(cwd);
		const result = await m.runSync(WITH_PHASES);
		assert.deepEqual(result.phases, ["Work"]);
		assert.equal(m.getRun(result.runId as string)?.snapshot.phases[0], "Work");
	}),
);

test(
	"an external signal whose listener cannot be registered fails the run with a classified error",
	withEnv.bind(null, async (cwd) => {
		const m = manager(cwd);
		const signal = {
			aborted: false,
			addEventListener() {
				throw "no listeners today";
			},
			removeEventListener() {},
		} as unknown as AbortSignal;
		await assert.rejects(
			m.runSync(ONE_AGENT, undefined, { externalSignal: signal }),
			(error) =>
				error instanceof WorkflowError &&
				error.code === WorkflowErrorCode.AGENT_EXECUTION_ERROR &&
				/Failed to register external abort listener: no listeners today/.test(error.message),
		);
	}),
);

test(
	"an external abort that arrives after stop() does not replace the lifecycle abort",
	withEnv.bind(null, async (cwd) => {
		const hold = gate();
		hooks.run = async (_script, options) => {
			await hold.promise;
			if (options.signal.aborted)
				throw new WorkflowError("aborted", WorkflowErrorCode.WORKFLOW_ABORTED, { recoverable: true });
			return fakeResult();
		};
		const m = manager(cwd);
		const external = new AbortController();
		const run = m.runSync(ONE_AGENT, undefined, { externalSignal: external.signal });
		run.catch(() => {});
		await waitFor(() => m.listLiveRuns().length === 1, "the run to register");
		const runId = m.listLiveRuns()[0].runId;
		assert.equal(m.stop(runId), true);
		external.abort();
		hold.release();
		await assert.rejects(run);
		assert.equal(m.getRun(runId)?.status, "aborted");
		assert.equal((m.getRun(runId) as any).externalAbort, undefined, "the lifecycle abort stays authoritative");
	}),
);

// ----------------------------------------------------------------------------- observer callbacks

test(
	"callbacks for unknown agent ids are ignored without side effects",
	withEnv.bind(null, async (cwd) => {
		const events: string[] = [];
		hooks.run = async (_script, o: RunWorkflowOptions) => {
			o.onAgentModel({ id: "ghost", label: "g", model: "p/m" });
			o.onAgentUsage({ id: "ghost", label: "g", tokenUsage: { input: 1, output: 1, total: 2, cost: 0 } });
			o.onAgentSession({ callId: "ghost", sessionId: "s" });
			o.onAgentEnd({ id: "ghost", label: "g", result: "x" });
			o.onAgentHistory({ id: "ghost", label: "g", history: [] });
			return fakeResult();
		};
		const m = manager(cwd);
		for (const name of ["agentModel", "agentUsage", "agentSession", "agentEnd", "agentHistory"]) {
			m.on(name, () => events.push(name));
		}
		const { runId, promise } = m.startInBackground(ONE_AGENT);
		await promise;
		assert.deepEqual(m.getRun(runId)?.snapshot.agents, []);
		// Only the events that report on the id itself still go out.
		assert.deepEqual(events.sort(), ["agentEnd", "agentHistory"]);
	}),
);

test(
	"replayed agents without a seeded row start fresh, and end events keep what they carry",
	withEnv.bind(null, async (cwd) => {
		hooks.run = async (_script, o: RunWorkflowOptions) => {
			o.onAgentStart({ id: "r:0", label: "replayed", prompt: "p", replayed: true });
			o.onAgentEnd({ id: "r:0", label: "replayed", result: "cached", tokens: 0 });
			o.onAgentStart({ id: "r:1", label: "usage", prompt: "p" });
			o.onAgentEnd({ id: "r:1", label: "usage", result: "ok", tokenUsage: { input: 1, output: 2, total: 3, cost: 0 } });
			o.onAgentStart({ id: "r:2", label: "scalar", prompt: "p" });
			o.onAgentEnd({ id: "r:2", label: "scalar", result: "ok", tokens: 7 });
			o.onAgentStart({ id: "r:3", label: "bare", prompt: "p" });
			o.onAgentEnd({ id: "r:3", label: "bare", result: null });
			return fakeResult({ agentCount: 4 });
		};
		const m = manager(cwd);
		const { runId, promise } = m.startInBackground(ONE_AGENT);
		await promise;
		const byLabel = Object.fromEntries(m.getRun(runId)?.snapshot.agents.map((a) => [a.label, a]) ?? []);
		assert.equal(byLabel.replayed.status, "done");
		assert.equal(byLabel.replayed.tokens, undefined, "a replayed agent keeps no live tokens");
		assert.equal(byLabel.usage.tokens, 3);
		assert.equal(byLabel.scalar.tokens, 7);
		assert.equal(byLabel.scalar.tokenUsage, undefined);
		assert.equal(byLabel.bare.tokens, undefined);
		assert.equal(byLabel.bare.status, "error");
	}),
);

test(
	"committed agent usage accumulates onto a legacy aggregate that lacks cost and cache fields",
	withEnv.bind(null, async (cwd) => {
		hooks.run = async (_script, o: RunWorkflowOptions) => {
			o.onTokenUsage({ input: 1, output: 1, total: 2 } as never);
			o.onAgentStart({ id: "r:0", label: "a", prompt: "p" });
			o.onAgentUsage({
				id: "r:0",
				label: "a",
				tokenUsage: { input: 2, output: 2, cacheRead: 0, cacheWrite: 0, total: 4, cost: 0 },
				committedUsage: { input: 2, output: 2, cacheRead: 0, cacheWrite: 0, total: 4, cost: 0.25 },
			});
			return fakeResult();
		};
		const m = manager(cwd);
		const { runId, promise } = m.startInBackground(ONE_AGENT);
		await promise;
		assert.equal(m.getRun(runId)?.snapshot.tokenUsage?.total, 6);
		assert.equal(m.getRun(runId)?.snapshot.tokenUsage?.cost, 0.25);
	}),
);

test(
	"an all-empty fleet warns with an overflow count past the label cap",
	withEnv.bind(null, async (cwd) => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		hooks.run = async (_script, o: RunWorkflowOptions) => {
			for (let i = 0; i < 7; i++) {
				o.onAgentStart({ id: `r:${i}`, label: `agent-${i}`, prompt: "p" });
				o.onAgentEnd({ id: `r:${i}`, label: `agent-${i}`, result: null });
			}
			return fakeResult({ agentCount: 7 });
		};
		const m = manager(cwd);
		const { runId, promise } = m.startInBackground(ONE_AGENT);
		await promise;
		assert.match(m.getRun(runId)?.snapshot.logs.at(-1) ?? "", /all 7 agent\(s\) returned nothing \(.*\(\+2 more\)\)/);
		assert.equal(warn.mock.calls.length, 1);
	}),
);

// ----------------------------------------------------------------------------- terminal classification

test(
	"a non-Error thrown by the runner becomes a recoverable abort-coded failure",
	withEnv.bind(null, async (cwd) => {
		hooks.run = async () => {
			throw "plain string failure";
		};
		const m = manager(cwd);
		const { runId, promise } = m.startInBackground(ONE_AGENT);
		await assert.rejects(
			promise,
			(error) => error instanceof WorkflowError && error.message === "plain string failure",
		);
		assert.equal(m.getRun(runId)?.status, "failed");
	}),
);

test(
	"a usage-limit error that never went through onRunFatal still pauses an uncontrolled run",
	withEnv.bind(null, async (cwd) => {
		hooks.run = async () => {
			throw new WorkflowError("Usage limit reached. Resets in 1h", WorkflowErrorCode.PROVIDER_USAGE_LIMIT, {
				recoverable: false,
				resetHint: "Resets in 1h",
			});
		};
		const m = manager(cwd);
		const paused: unknown[] = [];
		m.on("paused", (event) => paused.push(event));
		const { runId, promise } = m.startInBackground(ONE_AGENT);
		await assert.rejects(promise);
		assert.equal(m.getRun(runId)?.status, "paused");
		assert.equal((paused.at(-1) as any).reason, "usage_limit");
	}),
);

// ----------------------------------------------------------------------------- superseded executions

test(
	"a superseded execution settling later neither releases nor evicts anything",
	withEnv.bind(null, async (cwd) => {
		const hold = gate();
		hooks.run = async () => {
			await hold.promise;
			return fakeResult();
		};
		const m = manager(cwd);
		const { runId, promise } = m.startInBackground(ONE_AGENT);
		await waitFor(() => m.getRun(runId) !== undefined, "registration");
		const release = vi.spyOn(m.getPersistence(), "releaseRunLease");
		(m as any).runs.delete(runId); // another execution took the run over
		hold.release();
		await promise;
		assert.equal(release.mock.calls.length, 0, "a stale completion leaves the new owner's lease alone");
	}),
);

test(
	"a superseded paused execution settles without touching the lease",
	withEnv.bind(null, async (cwd) => {
		const hold = gate();
		hooks.run = async () => {
			await hold.promise;
			return fakeResult();
		};
		const m = manager(cwd);
		const { runId, promise } = m.startInBackground(ONE_AGENT);
		await waitFor(() => m.getRun(runId) !== undefined, "registration");
		assert.equal(m.pause(runId), true);
		const release = vi.spyOn(m.getPersistence(), "releaseRunLease");
		(m as any).runs.delete(runId);
		hold.release();
		await promise;
		assert.equal(release.mock.calls.length, 0);
	}),
);

test(
	"a superseded checkpoint suspension still rethrows but does not announce a pause",
	withEnv.bind(null, async (cwd) => {
		const hold = gate();
		hooks.run = async () => {
			await hold.promise;
			throw new WorkflowCheckpointSuspensionError("gate-1");
		};
		const m = manager(cwd);
		const paused: unknown[] = [];
		m.on("paused", (event) => paused.push(event));
		const { runId, promise } = m.startInBackground(ONE_AGENT);
		await waitFor(() => m.getRun(runId) !== undefined, "registration");
		(m as any).runs.delete(runId);
		hold.release();
		await assert.rejects(promise, WorkflowCheckpointSuspensionError);
		assert.deepEqual(paused, []);
	}),
);

test(
	"a stale deferred progress write is dropped once the run is no longer current",
	withEnv.bind(null, async (cwd) => {
		vi.useFakeTimers();
		const hold = gate();
		hooks.run = async (_script, o: RunWorkflowOptions) => {
			o.onAgentJournal({ index: 0, runId: "r", hash: "h", result: "x" });
			await hold.promise;
			return fakeResult();
		};
		const m = manager(cwd);
		const { runId, promise } = m.startInBackground(ONE_AGENT);
		promise.catch(() => {});
		await vi.advanceTimersByTimeAsync(0);
		const save = vi.spyOn(m.getPersistence(), "save");
		(m as any).runs.delete(runId);
		await vi.advanceTimersByTimeAsync(500);
		assert.equal(save.mock.calls.length, 0);
		hold.release();
		await promise;
	}),
);

test(
	"settling interrupted agents stamps one that never recorded a start",
	withEnv.bind(null, async (cwd) => {
		const hold = gate();
		hooks.run = async () => {
			await hold.promise;
			return fakeResult();
		};
		const m = manager(cwd);
		const { runId, promise } = m.startInBackground(ONE_AGENT);
		await waitFor(() => m.getRun(runId) !== undefined, "registration");
		const managed = m.getRun(runId) as any;
		managed.snapshot.agents.push({ id: 99, label: "orphan", prompt: "p", status: "running" });
		assert.equal(m.pause(runId), true);
		hold.release();
		await promise;
		const orphan = m
			.getPersistence()
			.load(runId)
			?.agents.find((a) => a.id === 99);
		assert.equal(orphan?.status, "skipped");
		assert.equal(orphan?.startedAt, orphan?.endedAt);
	}),
);

// ----------------------------------------------------------------------------- persistence failures

test(
	"an ordinary progress persist that fails is reported and the run carries on",
	withEnv.bind(null, async (cwd) => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const m = manager(cwd);
		const persistence = m.getPersistence();
		const real = persistence.save.bind(persistence);
		let calls = 0;
		vi.spyOn(persistence, "save").mockImplementation((state) => {
			// The initial save must succeed for the run to start; every later one fails.
			if (calls++ === 0) return real(state);
			throw new Error("disk full");
		});
		const { runId, promise } = m.startInBackground(ONE_AGENT);
		await promise;
		assert.equal(m.getRun(runId)?.status, "completed");
		assert.ok(warn.mock.calls.some(([message]) => String(message).includes("Persist run failed")));
	}),
);

// ----------------------------------------------------------------------------- checkpoints: attach

test(
	"attaching to a draining run without a checkpoint is rejected, and a stopped run reports it is still settling",
	withEnv.bind(null, async (cwd) => {
		const hold = gate();
		hooks.run = async () => {
			await hold.promise;
			return fakeResult();
		};
		const m = manager(cwd);
		const { runId, promise } = m.startInBackground(ONE_AGENT);
		promise.catch(() => {});
		await waitFor(() => m.getRun(runId) !== undefined, "registration");
		await assert.rejects(m.attachCheckpointResponse(runId, "gate-1", {}), /run has no durable checkpoint/);

		// stop() releases the lease while the non-cooperative execution is still pending.
		_setPausedExecutionSettleTimeoutForTests(10);
		assert.equal(m.stop(runId), true);
		await assert.rejects(m.attachCheckpointResponse(runId, "gate-1", {}), /is still settling/);
		hold.release();
	}),
);

test(
	"attaching a checkpoint response to a settled run that is busy, checkpoint-less or already answered",
	withEnv.bind(null, async (cwd) => {
		const m = manager(cwd);
		const persistence = m.getPersistence();
		persistence.save(savedRun({ runId: "plain", status: "paused" }));
		await assert.rejects(m.attachCheckpointResponse("plain", "gate-1", {}), /run has no durable checkpoint/);

		const checkpoint = {
			version: 1 as const,
			checkpointId: "gate-1",
			kind: "custom",
			payload: {},
			status: "resuming" as const,
			response: { ok: true },
			createdAt: new Date().toISOString(),
		};
		persistence.save(savedRun({ runId: "answered", status: "paused", checkpoint }));
		const save = vi.spyOn(persistence, "save");
		await m.attachCheckpointResponse("answered", "gate-1", { ok: true });
		assert.equal(save.mock.calls.length, 0, "an identical response is a no-op");
		await assert.rejects(m.attachCheckpointResponse("answered", "gate-1", { ok: false }), /conflicting response/);

		vi.spyOn(persistence, "acquireRunLease").mockReturnValueOnce(null);
		await assert.rejects(m.attachCheckpointResponse("answered", "gate-1", { ok: true }), /is busy/);
	}),
);

test(
	"attaching after the suspended execution settled takes the on-disk path",
	withEnv.bind(null, async (cwd) => {
		const m = manager(cwd);
		const started = m.startInBackground(CHECKPOINT);
		await assert.rejects(started.promise, /checkpoint/i);
		await m.attachCheckpointResponse(started.runId, "gate-1", { accepted: true });
		assert.equal(m.getPersistence().load(started.runId)?.checkpoint?.status, "resuming");
		assert.equal(m.getRun(started.runId)?.checkpoint?.status, "resuming");
	}),
);

test(
	"attaching during a drain is idempotent for the same response and rolls back when the write fails",
	withEnv.bind(null, async (cwd) => {
		const hold = gate();
		const sibling = {
			async run() {
				await hold.promise;
				return "late";
			},
		};
		const m = manager(cwd, sibling);
		const script = `export const meta = { name: 'cov_drain', description: 'gate while a sibling drains' }
await parallel([
  () => agent('slow', { label: 'slow' }),
  () => checkpoint({ kind: 'custom', checkpointId: 'gate-1', payload: {} }),
])`;
		const started = m.startInBackground(script);
		started.promise.catch(() => {});
		await waitFor(() => m.getRun(started.runId)?.checkpoint?.status === "waiting", "the waiting checkpoint");

		const persistence = m.getPersistence();
		const save = vi.spyOn(persistence, "save").mockImplementationOnce(() => {
			throw new Error("disk full");
		});
		await assert.rejects(m.attachCheckpointResponse(started.runId, "gate-1", { v: 1 }), /disk full/);
		save.mockRestore();
		assert.equal(m.getRun(started.runId)?.checkpoint?.status, "waiting", "the live record was rolled back");

		await m.attachCheckpointResponse(started.runId, "gate-1", { v: 1 });
		const before = vi.spyOn(persistence, "save");
		await m.attachCheckpointResponse(started.runId, "gate-1", { v: 1 });
		assert.equal(before.mock.calls.length, 0, "re-attaching the same response writes nothing");
		hold.release();
		await started.promise.catch(() => {});
	}),
);

// ----------------------------------------------------------------------------- resume

const CHECKPOINT_RECORD = (status: "waiting" | "resuming" | "consumed", response?: unknown) => ({
	version: 1 as const,
	checkpointId: "gate-1",
	kind: "custom",
	payload: {},
	status,
	createdAt: new Date().toISOString(),
	...(response === undefined ? {} : { response }),
});

test(
	"resume validates the checkpoint it is asked to continue from",
	withEnv.bind(null, async (cwd) => {
		const m = manager(cwd);
		const persistence = m.getPersistence();
		persistence.save(savedRun({ runId: "no-checkpoint" }));
		await assert.rejects(m.resume("no-checkpoint", { checkpointId: "gate-1" }), /run has no durable checkpoint/);

		persistence.save(savedRun({ runId: "waiting", checkpoint: CHECKPOINT_RECORD("waiting") }));
		await assert.rejects(m.resume("waiting", { checkpointId: "other" }), /stale checkpoint response/);
		await assert.rejects(m.resume("waiting", { checkpointId: "gate-1" }), /has no attached response/);
		await assert.rejects(m.resume("waiting"), /resume requires its exact checkpoint ID/);

		persistence.save(
			savedRun({ runId: "done", status: "completed", checkpoint: CHECKPOINT_RECORD("consumed", { ok: true }) }),
		);
		assert.equal(
			await m.resume("done", { checkpointId: "gate-1" }),
			true,
			"an already-consumed checkpoint is a no-op success",
		);
	}),
);

test(
	"resume gives up when the paused execution is stopped while it settles",
	withEnv.bind(null, async (cwd) => {
		const hold = gate();
		hooks.run = async (_script, options) => {
			await hold.promise;
			if (options.signal.aborted) {
				throw new WorkflowError("aborted", WorkflowErrorCode.WORKFLOW_ABORTED, { recoverable: true });
			}
			return fakeResult();
		};
		const m = manager(cwd);
		const { runId, promise } = m.startInBackground(ONE_AGENT);
		promise.catch(() => {});
		await waitFor(() => m.getRun(runId) !== undefined, "registration");
		assert.equal(m.pause(runId), true);
		const resuming = m.resume(runId);
		assert.equal(m.stop(runId), true);
		hold.release();
		assert.equal(await resuming, false);
		assert.equal(m.getRun(runId)?.status, "aborted");
	}),
);

test(
	"resume of a legacy record normalizes agents, journal, usage, timestamps and arguments",
	withEnv.bind(null, async (cwd) => {
		const m = manager(cwd);
		const persistence = m.getPersistence();
		// A record as an older release (or a damaged file) leaves it behind.
		const legacy = savedRun({
			runId: "legacy",
			status: "failed",
			args: { old: true },
			tokenUsage: { input: 1, output: 1, total: 2 },
			agents: [
				// A row with a start but no end, and one whose only timestamp is its end.
				{ id: 1, label: "started", prompt: "p", status: "done", startedAt: "2026-01-01T00:00:00.000Z" },
				{ id: 2, label: "ended", prompt: "p", status: "done", endedAt: "2026-01-01T00:00:01.000Z" },
				{ id: 3, label: "ghost", prompt: "p", status: "running", startedAt: "2026-01-01T00:00:02.000Z" },
			],
			journal: [{ index: 0, hash: "h", result: "cached" } as never],
		});
		persistence.save(legacy);
		// save() stamps its own updatedAt, so serve the unparseable stamp a damaged file would carry.
		const load = persistence.load.bind(persistence);
		vi.spyOn(persistence, "load").mockImplementation((id) => {
			const record = load(id);
			return record && id === "legacy" ? { ...record, updatedAt: "not-a-date" } : record;
		});
		assert.equal(await m.resume("legacy", { args: { fresh: true } }), true);
		await waitFor(() => m.getRun("legacy")?.status !== "running", "the resumed run to settle");
		const record = persistence.load("legacy");
		assert.deepEqual(record?.args, { fresh: true });
		assert.ok(record?.agents.some((a) => a.label === "ghost" && a.status === "skipped"));
	}),
);

test(
	"resume tolerates a record whose collections are not arrays",
	withEnv.bind(null, async (cwd) => {
		const m = manager(cwd);
		const persistence = m.getPersistence();
		persistence.save({
			...savedRun({ runId: "mangled" }),
			agents: "nope",
			journal: "nope",
			phases: "nope",
			logs: "nope",
		} as never);
		assert.equal(await m.resume("mangled"), true);
		await waitFor(() => m.getRun("mangled")?.status !== "running", "the resumed run to settle");
	}),
);

// ----------------------------------------------------------------------------- deletion and attempts

test(
	"deleting a run cancels its pending throttled persist",
	withEnv.bind(null, async (cwd) => {
		const hold = gate();
		hooks.run = async (_script, o: RunWorkflowOptions) => {
			o.onAgentJournal({ index: 0, runId: "r", hash: "h", result: "x" });
			await hold.promise;
			return fakeResult();
		};
		const m = manager(cwd);
		const { runId, promise } = m.startInBackground(ONE_AGENT);
		promise.catch(() => {});
		await waitFor(() => (m as any).persistTimers.has(runId), "the throttled persist to be scheduled");
		assert.equal(m.deleteRun(runId), true);
		assert.equal((m as any).persistTimers.has(runId), false);
		hold.release();
		await promise.catch(() => {});
	}),
);

test(
	"recording auto-resume attempts is idempotent for a live run and tolerates a failed metadata merge",
	withEnv.bind(null, async (cwd) => {
		const hold = gate();
		hooks.run = async () => {
			await hold.promise;
			return fakeResult();
		};
		const m = manager(cwd);
		const { runId, promise } = m.startInBackground(ONE_AGENT);
		promise.catch(() => {});
		await waitFor(() => m.getRun(runId) !== undefined, "registration");
		m.recordAutoResumeAttempts(runId, 2);
		const save = vi.spyOn(m.getPersistence(), "save");
		m.recordAutoResumeAttempts(runId, 2);
		assert.equal(save.mock.calls.length, 0, "recording the same count twice writes nothing");
		hold.release();
		await promise;

		// A leaseless run merges through updateMetadata; a refused merge leaves the cache alone.
		const persistence = m.getPersistence();
		persistence.save(savedRun({ runId: "disk", autoResumeAttempts: 0 }));
		vi.spyOn(persistence, "updateMetadata").mockReturnValueOnce(false);
		m.recordAutoResumeAttempts("disk", 3);
		assert.equal(persistence.load("disk")?.autoResumeAttempts, 0);
	}),
);
