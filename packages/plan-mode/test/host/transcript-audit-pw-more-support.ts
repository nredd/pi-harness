import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type AgentSessionRuntime, runRpcMode } from "@earendil-works/pi-coding-agent";
import type { Harness } from "@nredd/pi-test-lib/harness";
import { vi } from "vitest";

export interface RpcUiRequest {
	type: "extension_ui_request";
	id: string;
	method: string;
	title?: string;
	message?: string;
	options?: string[];
	prefill?: string;
	placeholder?: string;
	notifyType?: string;
}

export interface InteractiveRpcResult {
	stdout: string;
	stderr: string;
	lines: Record<string, unknown>[];
	uiRequests: RpcUiRequest[];
}

export async function runStockRpcInteractive(
	harness: Harness,
	commands: Array<{ message: string; settled: (lines: Record<string, unknown>[]) => boolean }>,
	onUiRequest?: (req: RpcUiRequest) => Record<string, unknown> | undefined,
): Promise<InteractiveRpcResult> {
	let stdoutText = "";
	let stderrText = "";
	const uiRequests: RpcUiRequest[] = [];
	const responded = new Set<string>();
	const stdin = new PassThrough();

	const parseAndRespond = () => {
		const lines = stdoutText
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		for (const line of lines) {
			if (line.type !== "extension_ui_request") continue;
			const id = String(line.id ?? "");
			if (!id || responded.has(id)) continue;
			const req = line as unknown as RpcUiRequest;
			uiRequests.push(req);
			responded.add(id);
			if (req.method === "notify" || req.method === "setStatus" || req.method === "setWidget") continue;
			const reply = onUiRequest?.(req) ?? { cancelled: true };
			stdin.write(`${JSON.stringify({ type: "extension_ui_response", id, ...reply })}\n`);
		}
		return lines;
	};

	const capture = (append: (text: string) => void) =>
		((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
			append(String(chunk));
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			if (typeof done === "function") done();
			return true;
		}) as typeof process.stdout.write;

	const stdout = vi.spyOn(process.stdout, "write").mockImplementation(
		capture((text) => {
			stdoutText += text;
		}),
	);
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(
		capture((text) => {
			stderrText += text;
		}),
	);
	const savedStdin = Object.getOwnPropertyDescriptor(process, "stdin");
	Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
	const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
	const listeners = new Map(["SIGTERM", "SIGHUP"].map((name) => [name, new Set(process.listeners(name))]));
	const runtime = {
		session: harness.session,
		setRebindSession() {},
		takeUnreportedDiagnostics: () => [],
		dispose: async () => {},
	} as unknown as AgentSessionRuntime;

	try {
		void runRpcMode(runtime);
		for (const [index, command] of commands.entries()) {
			stdin.write(`${JSON.stringify({ id: `c${index}`, type: "prompt", message: command.message })}\n`);
			await vi.waitFor(
				() => {
					const lines = parseAndRespond();
					if (!command.settled(lines)) throw new Error(`Waiting for RPC output of '${command.message}'`);
				},
				{ timeout: 15000, interval: 10 },
			);
		}
		const lines = parseAndRespond();
		return { stdout: stdoutText, stderr: stderrText, lines, uiRequests };
	} finally {
		stdin.end();
		try {
			await vi.waitFor(
				() => {
					if (!exit.mock.calls.length) throw new Error("Waiting for RPC shutdown");
				},
				{ timeout: 5000, interval: 10 },
			);
		} finally {
			try {
				const guard = await import(
					pathToFileURL(
						join(
							dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))),
							"modes/rpc/rpc-stdout-guard.js",
						),
					).href
				);
				guard.uninstallRpcStdoutGuard?.();
			} catch {
				// Best-effort cleanup if module layout changes.
			}
			for (const [name, previous] of listeners) {
				for (const listener of process.listeners(name)) {
					if (!previous.has(listener)) process.off(name, listener as (...args: unknown[]) => void);
				}
			}
			if (savedStdin) Object.defineProperty(process, "stdin", savedStdin);
			exit.mockRestore();
			stderr.mockRestore();
			stdout.mockRestore();
		}
	}
}
