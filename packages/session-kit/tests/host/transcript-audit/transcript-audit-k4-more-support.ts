import { type AgentSessionRuntime, runPrintMode } from "@earendil-works/pi-coding-agent";
import type { Harness } from "@nredd/pi-test-lib/harness";
import { vi } from "vitest";
import { defaultConfig, FEATURES, type Feature, type KitConfig } from "../../../src/config.ts";

/** Build a KitConfig with only the listed features enabled. */
export function onlyFeatures(...enabled: Feature[]): KitConfig {
	const set = new Set<Feature>(enabled);
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = set.has(feature);
	return config;
}

/** Run stock `runPrintMode` while capturing both stdout and stderr. */
export async function runPrintCapture(
	harness: Harness,
	mode: "text" | "json",
	initialMessage: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	let stdout = "";
	let stderr = "";
	const makeWriter = (append: (chunk: string) => void) =>
		((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
			append(String(chunk));
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			if (typeof done === "function") done();
			return true;
		}) as typeof process.stdout.write;
	const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(
		makeWriter((s) => {
			stdout += s;
		}),
	);
	const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(
		makeWriter((s) => {
			stderr += s;
		}),
	);
	const runtime = {
		session: harness.session,
		setRebindSession() {},
		takeUnreportedDiagnostics: () => [],
		dispose: async () => {},
	} as unknown as AgentSessionRuntime;
	try {
		const exitCode = await runPrintMode(runtime, { mode, initialMessage });
		return { exitCode, stdout, stderr };
	} finally {
		outSpy.mockRestore();
		errSpy.mockRestore();
	}
}
