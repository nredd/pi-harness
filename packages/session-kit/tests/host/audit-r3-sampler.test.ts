import { captureStream } from "@nredd/pi-test-lib/capture";
import { expect, test, vi } from "vitest";
import { createSamplerSource } from "../../src/mon/source.ts";

function spyStreams() {
	const stdout: string[] = [];
	const stderr: string[] = [];
	const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(captureStream((text) => stdout.push(text)));
	const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(captureStream((text) => stderr.push(text)));
	return {
		stdout: () => stdout.join(""),
		stderr: () => stderr.join(""),
		restore: () => {
			stdoutSpy.mockRestore();
			stderrSpy.mockRestore();
		},
	};
}

test("session-kit mon/source maps sampler snapshots with zero stdout/stderr", async () => {
	const streams = spyStreams();
	const source = createSamplerSource();
	try {
		const view = await source.sample(new AbortController().signal);
		expect(view.memoryTotalBytes).toBeGreaterThan(0);
		expect(streams.stdout()).toBe("");
		expect(streams.stderr()).toBe("");
	} finally {
		await source.dispose();
		streams.restore();
	}
}, 15_000);
