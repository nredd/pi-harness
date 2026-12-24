/**
 * viewer.bench.ts — `ConversationViewer.render()` against transcripts of
 * growing size.
 *
 * The highest-value benchmark in the repo: this is the only frame-rate path
 * whose cost is unbounded in the data it renders. The shared transcript painter
 * returns every line of the transcript and the viewer reads only the visible
 * ones, so a warm frame's cost is the painter's walk over its rows.
 *
 * Cold vs warm is the other axis worth knowing: Pi's row components cache their
 * lines, so the first frame parses the Markdown and later frames reuse. The
 * first frame here includes replaying the session into rows.
 */
import { initTheme } from "@earendil-works/pi-coding-agent";
import { describe } from "vitest";
import { ConversationViewer } from "../src/ui/conversation-viewer.ts";
import { bench } from "./fixtures/benchmark.ts";
import { makeSession, mountViewer } from "./fixtures/perf-fixtures.ts";

const SIZES = [50, 500, 5000];
initTheme("dark");

describe("ConversationViewer.render — warm cache", () => {
	for (const n of SIZES) {
		const viewer = mountViewer(ConversationViewer, makeSession(n));
		viewer.render(120); // prime: first frame parses, the measured ones reuse
		bench(`${n} messages`, () => {
			viewer.render(120);
		});
	}
});

describe("ConversationViewer.render — cold cache (first frame)", () => {
	// What a viewer costs the moment it is opened on an agent that already has
	// history: every sample renders a viewer that has never rendered, so the
	// row caches start empty and every message is parsed from scratch.
	//
	// Building those viewers is NOT part of the measurement — `makeSession(500)`
	// allocates 500 message objects and their text, which timed inline would be
	// charged to the render. They are built up front, into a pool sized to the
	// exact number of samples, and each sample takes the next one.
	//
	// A pool rather than tinybench's `beforeEach`, because vitest never gives
	// tinybench a chance to run it: `runBenchmarkSuite` constructs
	// `new Task(bench, name, fn)` with three arguments and drops the fourth
	// options object entirely, so per-task hooks are silently ignored. Bench-level
	// options (`time`, `iterations`) do survive — they go through `new Bench(...)`.
	// A hook-based version of this ran zero samples and reported "NaNx faster".
	const WARMUP = 2;
	const SAMPLES = { 50: 40, 500: 12 } as Record<number, number>;

	for (const n of [50, 500]) {
		const iterations = SAMPLES[n]!;
		const pool = Array.from({ length: iterations + WARMUP }, () => mountViewer(ConversationViewer, makeSession(n)));
		let next = 0;
		bench(
			`${n} messages`,
			() => {
				// Modulo only guards a miscount; a wrapped entry would be warm, not cold.
				pool[next++ % pool.length].render(120);
			},
			{ time: 0, iterations, warmupTime: 0, warmupIterations: WARMUP },
		);
	}
});
