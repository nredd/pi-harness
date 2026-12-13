/**
 * Coverage for run record store validation and recovery: malformed and forged records, oversized
 * records that skip the cache, legacy records, metadata races and interrupted-run recovery.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, it, onTestFinished } from "vitest";
import { defaultPersistenceFs, type PersistenceFsLayer } from "../src/fs-persistence.js";
import type { PersistedRunState } from "../src/run-persistence.js";
import { createRunRecordStore } from "../src/run-record-store.js";

const FORMAT = "pi-workflow-run-v2";

function fixture(name = "run.json") {
	const dir = makeTestTempDir("dw-record-cov-", onTestFinished);
	const path = join(dir, name);
	return { dir, path, store: createRunRecordStore(defaultPersistenceFs()) };
}

function state(runId: string, extra: Record<string, unknown> = {}): PersistedRunState {
	return {
		runId,
		workflowName: "wf",
		script: "s",
		status: "running",
		phases: [],
		agents: [],
		logs: [],
		startedAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		...extra,
	} as PersistedRunState;
}

interface Forged {
	deltas: Record<string, unknown>[];
	entryGeneration?: string;
	head?: Record<string, unknown>;
}

/** Write a hash-chained log plus a matching head, so a hostile or damaged delta can be replayed. */
function forge(path: string, { deltas, entryGeneration = "g1", head = {} }: Forged): void {
	let previous = "";
	let bytes = 0;
	const lines = deltas.map((delta, index) => {
		const line = JSON.stringify({ generation: entryGeneration, sequence: index + 1, previous, delta });
		previous = createHash("sha256").update(line).digest("hex");
		bytes += Buffer.byteLength(line) + 1;
		return line;
	});
	writeFileSync(`${path}.events.jsonl`, `${lines.join("\n")}\n`);
	writeFileSync(
		path,
		JSON.stringify({
			format: FORMAT,
			generation: "g1",
			bytes,
			sequence: deltas.length,
			hash: previous,
			keys: ["runId", "status"],
			index: { runId: "forged", status: "running" },
			summary: {
				total: 0,
				done: 0,
				active: 0,
				running: 0,
				queued: 0,
				error: 0,
				skipped: 0,
				activeLabels: [],
				checkpoint: null,
				usage: {},
			},
			...head,
		}),
	);
}

const first = { set: { runId: "forged", status: "running" }, remove: [], arrays: {} };

describe("record validation", () => {
	it("rejects non-objects, unknown formats, nameless legacy records and malformed heads", () => {
		const { path, store } = fixture();
		for (const [body, message] of [
			["[]", /Invalid run record/],
			["5", /Invalid run record/],
			['{"format":"other"}', /Unsupported run record format/],
			['{"workflowName":"x"}', /Invalid legacy run identity/],
			[`{"format":"${FORMAT}","bytes":0}`, /Invalid run head/],
		] as const) {
			writeFileSync(path, body);
			assert.throws(() => store.read(path), message);
		}
	});
});

describe("forged logs", () => {
	it("replays an object patch for a key the state never had", () => {
		const { path, store } = fixture();
		forge(path, { deltas: [{ ...first, objects: { meta: { set: { a: 1 }, remove: [] } } }] });
		assert.deepEqual((store.read(path) as unknown as { meta: unknown }).meta, { a: 1 });
	});

	it("rejects an invalid array length and an out-of-range index", () => {
		const { path, store } = fixture();
		forge(path, { deltas: [{ ...first, arrays: { logs: { length: -1, set: [] } } }] });
		assert.throws(() => store.read(path), /Invalid run array length/);
		forge(path, { deltas: [{ ...first, arrays: { logs: { length: 1, set: [[5, "x"]] } } }] });
		assert.throws(() => store.read(path), /Invalid run array index/);
	});

	it("rejects an entry from another generation", () => {
		const { path, store } = fixture();
		forge(path, { deltas: [first], entryGeneration: "other" });
		assert.throws(() => store.read(path), /Invalid run log chain/);
	});

	it("reports no text for a text marker the log does not carry", () => {
		const { path, store } = fixture();
		forge(path, { deltas: [first], head: { pendingDelivery: { kind: "text" } } });
		const marker = store.peek(path)?.pendingDelivery as { text?: string } | undefined;
		assert.equal(marker?.text, undefined);
	});
});

describe("log reads and commits", () => {
	it("fails closed when the log shrinks or a read comes up short", () => {
		const { path } = fixture();
		const real = defaultPersistenceFs();
		let shortReads = false;
		const fs: PersistenceFsLayer = {
			...real,
			readSync: ((...args: unknown[]) =>
				shortReads ? 0 : (real.readSync as (...a: unknown[]) => number)(...args)) as never,
		};
		const store = createRunRecordStore(fs);
		store.save(path, state("r1"));
		store.forget(path);
		shortReads = true;
		assert.throws(() => store.read(path), /Truncated committed run log/);
		shortReads = false;
		truncateSync(store.logPath(path), 3);
		assert.throws(() => store.updateMetadata(path, { sessionId: "s" }), /Truncated committed run log/);
	});

	it("saves on top of a record too large to cache", () => {
		const { path, store } = fixture();
		const big = state("big", { logs: ["x".repeat(4_300_000)] });
		store.save(path, big);
		store.forget(path);
		store.save(path, { ...big, status: "completed" });
		assert.equal(store.read(path)?.status, "completed");
	});

	it("persists undefined array items as null, array and object index fields, and skips undefined members", () => {
		const { path, store } = fixture();
		store.save(
			path,
			state("arr", {
				logs: [undefined, "a"],
				currentPhase: ["p"],
				tokenUsage: { input: 1 },
				args: { keep: 1, drop: undefined },
				checkpoint: { checkpointId: "c", kind: "input", status: "pending" },
			}),
		);
		assert.deepEqual(store.read(path)?.args, { keep: 1 });
		assert.equal(store.peek(path)?.tokenUsage?.input, 1);
		assert.deepEqual(store.read(path)?.logs, [null, "a"]);
		assert.deepEqual(store.peek(path)?.currentPhase as unknown, ["p"]);
	});

	it("evicts the oldest cached record beyond the cache entry limit", () => {
		const { dir, store } = fixture();
		for (let i = 0; i < 10; i++) store.save(join(dir, `r${i}.json`), state(`r${i}`));
		assert.equal(store.read(join(dir, "r0.json"))?.runId, "r0");
	});
});

describe("legacy records", () => {
	it("previews lazily, fails once the file is gone, and migrates on metadata updates", () => {
		const { dir, path, store } = fixture();
		writeFileSync(path, JSON.stringify(state("legacy", { status: "completed" })));
		const preview = store.peek(path);
		assert.ok(preview);
		assert.equal(preview.script, "s");
		// Saving the preview reuses its cached summary.
		store.save(join(dir, "copy.json"), preview);
		rmSync(path);
		assert.throws(() => preview.script, /Run record disappeared/);

		writeFileSync(path, JSON.stringify(state("legacy", { status: "completed" })));
		assert.equal(store.updateMetadata(path, { sessionId: "s1" }), true);
		assert.equal(store.read(path)?.sessionId, "s1");
	});

	it("settles interrupted legacy records, with and without an agents list", () => {
		const withAgents = fixture();
		writeFileSync(
			withAgents.path,
			JSON.stringify(state("la", { agents: [{ id: 1, label: "a", prompt: "p", status: "running" }] })),
		);
		assert.equal(withAgents.store.recoverInterrupted(withAgents.path), true);
		assert.equal(withAgents.store.read(withAgents.path)?.status, "paused");
		assert.equal(withAgents.store.read(withAgents.path)?.agents[0].status, "skipped");

		const bare = fixture();
		const { agents: _agents, ...noAgents } = state("lb");
		writeFileSync(bare.path, JSON.stringify(noAgents));
		assert.equal(bare.store.recoverInterrupted(bare.path), true);
		assert.deepEqual(bare.store.read(bare.path)?.agents, []);
	});
});

describe("metadata and recovery on heads", () => {
	it("reports a missing record and a delivery id mismatch", () => {
		const { path, store } = fixture();
		assert.equal(store.updateMetadata(path, { sessionId: "s" }), false);
		assert.equal(store.recoverInterrupted(path), false);
		assert.equal(store.peek(path), null);
		store.save(path, state("m", { pendingDelivery: { kind: "complete", deliveryId: "d1" } }));
		assert.equal(store.updateMetadata(path, { sessionId: "s" }, "other"), false);
		assert.equal(store.updateMetadata(path, { sessionId: "s" }, "d1"), true);
	});

	it("drops an index field patched to undefined", () => {
		const { path, store } = fixture();
		store.save(path, state("u", { sessionId: "s0" }));
		assert.equal(store.updateMetadata(path, { sessionId: undefined }), true);
		assert.equal(store.peek(path)?.sessionId, undefined);
	});

	it("leaves a settled run alone and recovers a paused run that still has active agents", () => {
		const { path, store } = fixture();
		store.save(path, state("done", { status: "completed" }));
		assert.equal(store.recoverInterrupted(path), false);

		const paused = fixture();
		paused.store.save(
			paused.path,
			state("p", { status: "paused", agents: [{ id: 1, label: "a", prompt: "p", status: "queued" }] }),
		);
		assert.equal(paused.store.recoverInterrupted(paused.path), true);
		assert.equal(paused.store.read(paused.path)?.agents[0].status, "skipped");
		assert.ok(existsSync(paused.store.logPath(paused.path)));
		assert.ok(readFileSync(paused.path, "utf8").length > 0);
	});

	it("recovers a head whose state never listed agents", () => {
		const { path, store } = fixture();
		const { agents: _agents, ...noAgents } = state("na");
		store.save(path, noAgents as PersistedRunState);
		assert.equal(store.recoverInterrupted(path), true);
		assert.deepEqual(store.read(path)?.agents, []);
	});
});
