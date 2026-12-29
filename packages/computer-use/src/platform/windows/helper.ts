import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { effectiveWindowsBlockedApps } from "../../config.ts";
import { renderedCount, renderedElementText } from "../coerce.ts";
import {
	MAX_TIMER_MS,
	WINDOWS_EFFECT_TIME_BLOCKLIST_CAPABILITY,
	WINDOWS_HELPER_PROTOCOL_VERSION,
	WINDOWS_LIVE_TARGET_CAPABILITY,
	WINDOWS_READ_ONLY_COMMANDS,
	WINDOWS_REQUEST_DEADLINE_CAPABILITY,
	WINDOWS_SESSION_DIAGNOSTICS_CAPABILITY,
} from "../helper-contract.mjs";
import { REPLY_LOST, replyLost } from "../reply-lost.ts";
import { watchUncertainExit } from "./exit-report.ts";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SETUP_HELPER_SCRIPT = path.join(PACKAGE_ROOT, "scripts", "setup-helper.mjs");
const HELPER_SETUP_TIMEOUT_MS = 60_000;
const COMMAND_TIMEOUT_MS = 15_000;
/**
 * How far ahead of the client's own timeout the helper's request deadline sits. Past it the helper posts and writes
 * nothing further. The margin is for the refusal to get back: a provider call already in flight, the closing root
 * observation and the transport. It does not cover reads the helper leaves ungated, so a slow provider there can
 * still end as a lost reply.
 */
export const WINDOWS_REQUEST_DEADLINE_MARGIN_MS = 1_500;

export {
	WINDOWS_EFFECT_TIME_BLOCKLIST_CAPABILITY,
	WINDOWS_HELPER_PROTOCOL_VERSION,
	WINDOWS_LIVE_TARGET_CAPABILITY,
	WINDOWS_REQUEST_DEADLINE_CAPABILITY,
	WINDOWS_SESSION_DIAGNOSTICS_CAPABILITY,
};

/**
 * The `budgetMs` of a request whose caller waits `remainingMs` more. A duration, which the helper counts on its own
 * monotonic clock from receipt: a WSL2 guest and its Windows host do not share a wall clock.
 */
export function windowsRequestBudgetMs(remainingMs: number): number {
	return Math.max(0, Math.floor(remainingMs - WINDOWS_REQUEST_DEADLINE_MARGIN_MS));
}

/** Advisory session identity; never authorize actions from this potentially stale sample. */
export interface WindowsSessionDiagnostics {
	pid: number;
	session_id: number;
	window_station: string;
	input_desktop: string;
	integrity_level: number;
	capabilities: string[];
}

export const WINDOWS_HELPER_PATH =
	process.env.PI_COMPUTER_USE_WINDOWS_HELPER_PATH ||
	path.join(os.homedir(), ".pi", "agent", "helpers", "pi-computer-use", "windows-bridge.exe");

interface Pending<T> {
	resolve(value: T): void;
	reject(error: Error): void;
	timer: NodeJS.Timeout;
	child: ChildProcessWithoutNullStreams;
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw new Error("Operation aborted.");
}

async function isExecutable(filePath: string): Promise<boolean> {
	try {
		await access(filePath, fsConstants.X_OK);
		return true;
	} catch {
		return false;
	}
}

async function runProcess(
	command: string,
	args: string[],
	timeoutMs: number,
	signal?: AbortSignal,
	env?: NodeJS.ProcessEnv,
): Promise<void> {
	if (signal?.aborted) throw new Error("Operation aborted.");
	await new Promise<void>((resolve, reject) => {
		const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], env });
		let stdout = "";
		let stderr = "";
		const cleanup = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		const timer = setTimeout(() => {
			child.kill("SIGTERM");
			cleanup();
			reject(new Error(`Command timed out after ${timeoutMs}ms: ${command} ${args.join(" ")}`));
		}, timeoutMs);
		const onAbort = () => {
			child.kill("SIGTERM");
			cleanup();
			reject(new Error("Operation aborted."));
		};
		child.stdout.on("data", (chunk) => {
			stdout += String(chunk);
		});
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.on("error", (error) => {
			cleanup();
			reject(error);
		});
		child.on("close", (code) => {
			cleanup();
			if (code === 0) return resolve();
			const output = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
			reject(new Error(`Command failed (${code}): ${command} ${args.join(" ")}\n${output}`.trim()));
		});
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** The selected helper cannot safely deliver physical input. */
export class WindowsHelperCapabilityError extends Error {
	readonly code = "helper_capability_missing";
}

export class WindowsHelperClient {
	private readonly inputCapabilities = new WeakMap<ChildProcessWithoutNullStreams, Promise<void>>();
	private installChecked = false;
	private child?: ChildProcessWithoutNullStreams;
	private pending = new Map<string, Pending<unknown>>();

	dispose(): void {
		const error = new Error("Windows helper closed because the Pi session ended.");
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			// Every pending request was written.
			pending.reject(replyLost(error));
		}
		this.pending.clear();

		const child = this.child;
		this.child = undefined;
		if (!child) return;
		child.stdin.destroy();
		child.stdout.destroy();
		child.stderr.destroy();
		child.kill("SIGTERM");
		child.unref();
	}

	async ensureInstalled(signal?: AbortSignal): Promise<void> {
		if ((await isExecutable(WINDOWS_HELPER_PATH)) && this.installChecked) return;
		// Re-enter Electron and Bun standalone hosts as their JavaScript runtimes.
		await runProcess(
			process.execPath,
			[SETUP_HELPER_SCRIPT, "--platform", "windows", "--runtime"],
			HELPER_SETUP_TIMEOUT_MS,
			signal,
			{ ...process.env, ELECTRON_RUN_AS_NODE: "1", BUN_BE_BUN: "1" },
		);
		this.installChecked = true;
		if (!(await isExecutable(WINDOWS_HELPER_PATH)))
			throw new Error(`Failed to install Windows helper at ${WINDOWS_HELPER_PATH}.`);
	}

	private async process(signal?: AbortSignal): Promise<ChildProcessWithoutNullStreams> {
		await this.ensureInstalled(signal);
		if (this.child && this.child.exitCode === null && !this.child.killed) return this.child;
		const child = spawn(WINDOWS_HELPER_PATH, [], { stdio: ["pipe", "pipe", "pipe"] });
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdin.setDefaultEncoding("utf8");
		// A helper that closes its stdin fails the next write: the write callback gets `EPIPE` and settles that request,
		// then the stream emits `error`. Without a listener that `error` is uncaught and ends the host process.
		child.stdin.on("error", () => undefined);
		// Each child frames its own lines, so a dead child's partial output cannot corrupt its successor's replies.
		let buffer = "";
		child.stdout.on("data", (chunk: string) => {
			buffer = this.onStdout(buffer, chunk);
		});
		const uncertainExit = watchUncertainExit(child.stderr);
		child.on("exit", () => {
			if (this.child === child) this.child = undefined;
		});
		child.on("error", () => {
			if (this.child === child) this.child = undefined;
		});
		// `close` fires after stdout drained, so replies already written are delivered first.
		child.on("close", () => this.rejectPending(child, uncertainExit()));
		this.child = child;
		return child;
	}

	/** Fail every request still waiting on `child` now, instead of at its command timeout. */
	private rejectPending(child: ChildProcessWithoutNullStreams, detail: string): void {
		for (const [id, pending] of this.pending) {
			if (pending.child !== child) continue;
			this.pending.delete(id);
			clearTimeout(pending.timer);
			// Every pending request was written: `command` registers it, then writes in the same tick.
			const error = new Error(`Windows helper exited before replying.${detail}`) as Error & { code?: string };
			error.code = "helper_disconnected";
			pending.reject(replyLost(error));
		}
	}

	/** Settle the requests answered by the complete lines in `buffer + chunk`; returns the unfinished tail. */
	private onStdout(previous: string, chunk: string): string {
		let buffer = previous + chunk;
		for (;;) {
			const newline = buffer.indexOf("\n");
			if (newline < 0) return buffer;
			const line = buffer.slice(0, newline).trim();
			buffer = buffer.slice(newline + 1);
			if (!line) continue;
			let parsed: any;
			try {
				parsed = JSON.parse(line);
			} catch {
				continue;
			}
			const pending = this.pending.get(parsed.id);
			if (!pending) continue;
			this.pending.delete(parsed.id);
			clearTimeout(pending.timer);
			if (parsed.protocolVersion !== WINDOWS_HELPER_PROTOCOL_VERSION) {
				pending.reject(
					replyLost(
						new Error(
							`Windows helper protocol mismatch: expected ${WINDOWS_HELPER_PROTOCOL_VERSION}, got ${renderedCount(parsed.protocolVersion)}. Restart Pi to use the installed helper.`,
						),
					),
				);
			} else if (parsed.ok === true) {
				pending.resolve(parsed.result);
			} else {
				const message = renderedElementText(parsed.error?.message) || "Windows helper command failed.";
				const error = new Error(message) as Error & { code?: string };
				error.code = parsed.error?.code;
				pending.reject(error);
			}
		}
	}

	/** Verify the same helper process before permitting a physical-input command. */
	private async requireInputCapabilities(child: ChildProcessWithoutNullStreams, signal?: AbortSignal): Promise<void> {
		let pending = this.inputCapabilities.get(child);
		if (!pending) {
			pending = (async () => {
				const diagnostics = await this.command<unknown>("diagnostics", {}, { signal, timeoutMs: 5_000 }).catch(
					(error: Error & { code?: string }) => {
						// The command this admits was never written, so a lost probe is not a lost reply of it.
						throw error.code === REPLY_LOST ? error.cause : error;
					},
				);
				const capabilities =
					diagnostics && typeof diagnostics === "object" && "capabilities" in diagnostics
						? diagnostics.capabilities
						: undefined;
				if (
					!Array.isArray(capabilities) ||
					!capabilities.includes(WINDOWS_LIVE_TARGET_CAPABILITY) ||
					!capabilities.includes(WINDOWS_EFFECT_TIME_BLOCKLIST_CAPABILITY) ||
					!capabilities.includes(WINDOWS_REQUEST_DEADLINE_CAPABILITY)
				) {
					throw new WindowsHelperCapabilityError(
						"Windows helper lacks required physical-input capabilities. Update the helper " +
							"(`npm run build:windows` in the package), then restart Pi.",
					);
				}
				if (this.child !== child || child.exitCode !== null || child.killed) {
					throw new WindowsHelperCapabilityError("Windows helper changed during physical-input admission.");
				}
			})();
			this.inputCapabilities.set(child, pending);
		}
		await pending;
	}

	async command<T>(
		cmd: string,
		args: Record<string, unknown> = {},
		options?: { timeoutMs?: number; signal?: AbortSignal },
	): Promise<T> {
		const signal = options?.signal;
		const timeoutMs = options?.timeoutMs ?? COMMAND_TIMEOUT_MS;
		// The helper's request deadline is counted from this: `NaN` would be sent as `null`, and past `MAX_TIMER_MS`
		// Node's timer fires at once while the helper still has its budget.
		if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMER_MS) {
			throw new RangeError(`Windows helper command '${cmd}' timeout ${timeoutMs}ms is outside 1 to ${MAX_TIMER_MS}ms.`);
		}
		// A signal that is already aborted never fires again: refuse before installing, spawning or sending.
		throwIfAborted(signal);
		const child = await this.process(signal);
		// ...and so does one aborted while the install check or helper start was in flight.
		throwIfAborted(signal);
		// Read-only is the listed set, so a command added without a thought for it gets every guard.
		const readOnly = WINDOWS_READ_ONLY_COMMANDS.has(cmd);
		if (!readOnly) {
			await this.requireInputCapabilities(child, signal);
			throwIfAborted(signal);
			if (this.child !== child || child.exitCode !== null || child.killed) {
				throw new WindowsHelperCapabilityError("Windows helper changed during physical-input admission.");
			}
		}
		const id = randomUUID();
		const requestArgs = readOnly ? args : { ...args, blockedApps: effectiveWindowsBlockedApps() };
		const budgetMs = readOnly ? undefined : windowsRequestBudgetMs(timeoutMs);
		return await new Promise<T>((resolve, reject) => {
			// Every completion path owns the same cleanup, including abort and failed writes.
			const cleanup = () => {
				this.pending.delete(id);
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
			};
			// Idempotent: a write callback error after a timeout or abort re-runs the cleanup and its reject is a no-op.
			const fail = (error: Error) => {
				cleanup();
				reject(error);
			};
			// Registered right before the write, which runs in the same tick, so an abort always follows the write.
			const onAbort = () => fail(replyLost(new Error("Operation aborted.")));
			// The write below was attempted before this timer can fire, so when no reply arrives by the deadline delivery
			// is unknown: `reply_lost`. `act_ui` then stops that step as `unknown` and advises against replaying it;
			// that is guidance to the caller, not enforcement.
			const timer = setTimeout(
				() => fail(replyLost(new Error(`Helper command '${cmd}' timed out after ${timeoutMs}ms.`))),
				timeoutMs,
			);
			this.pending.set(id, {
				resolve: (value) => {
					cleanup();
					resolve(value as T);
				},
				reject: fail,
				timer,
				child,
			});
			signal?.addEventListener("abort", onAbort, { once: true });
			try {
				child.stdin.write(
					`${JSON.stringify({ protocolVersion: WINDOWS_HELPER_PROTOCOL_VERSION, id, cmd, args: requestArgs, budgetMs })}\n`,
					(error) => {
						if (error) fail(error);
					},
				);
			} catch (error) {
				fail(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}
}

export const windowsHelper = new WindowsHelperClient();
