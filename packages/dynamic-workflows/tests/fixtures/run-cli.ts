import { vi } from "vitest";

/** Names of the in-package command line entry points under `src/cli/`. */
export type CliName =
	| "accept-workflow-guidance"
	| "check-workflow-release"
	| "generate-workflow-capabilities"
	| "generate-workflow-context-measurement"
	| "generate-workflow-guidance-baseline"
	| "run-workflow-comprehension"
	| "run-workflow-delivery-choice";

/** What a command line entry point wrote and the exit code it left behind. */
export interface CliResult {
	stdout: string;
	stderr: string;
	exitCode: string | number | undefined;
}

/**
 * Run one `src/cli/` entry point in-process with the given arguments.
 *
 * The entry points execute on import, so each run resets the module registry, swaps in `argv`, captures
 * `console` and `process.stdout/stderr` output, and restores `process.exitCode` afterwards so a deliberate
 * failure never fails the test process.
 */
export async function runCli(name: CliName, args: string[] = []): Promise<CliResult> {
	vi.resetModules();
	const stdout: string[] = [];
	const stderr: string[] = [];
	const previousArgv = process.argv;
	// Bun keeps the last value when `exitCode` is reset to undefined, so start from an explicit 0.
	const previousExitCode = process.exitCode;
	process.exitCode = 0;
	process.argv = [previousArgv[0] ?? "node", `src/cli/${name}.ts`, ...args];
	const text = (parts: unknown[]) => parts.map(String).join(" ");
	vi.spyOn(console, "log").mockImplementation((...parts) => void stdout.push(text(parts)));
	vi.spyOn(console, "warn").mockImplementation((...parts) => void stderr.push(text(parts)));
	vi.spyOn(console, "error").mockImplementation((...parts) => void stderr.push(text(parts)));
	vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
		stdout.push(String(chunk));
		return true;
	});
	vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
		stderr.push(String(chunk));
		return true;
	});
	try {
		await import(`../../src/cli/${name}.ts`);
		return { stdout: stdout.join("\n"), stderr: stderr.join("\n"), exitCode: process.exitCode || undefined };
	} finally {
		vi.restoreAllMocks();
		process.argv = previousArgv;
		process.exitCode = previousExitCode ?? 0;
	}
}
