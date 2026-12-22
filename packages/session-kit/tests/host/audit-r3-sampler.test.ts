import { expect, test } from "vitest";
import { createSamplerSource } from "../../src/mon/source.ts";
import { spyStreams } from "./transcript-audit/transcript-audit-support.ts";

test("session-kit mon/source maps sampler snapshots with zero stdout/stderr", async () => {
	const streams = spyStreams();
	const source = createSamplerSource();
	try {
		const view = await source.sample(new AbortController().signal);
		expect(view.memoryTotalBytes).toBeGreaterThan(0);
		expect(streams.stdout).toBe("");
		expect(streams.stderr).toBe("");
	} finally {
		await source.dispose();
		streams.restore();
	}
}, 15_000);
