import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, lstat, mkdir, open, realpath, rmdir } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { effectiveWindowsBlockedApps } from "../../config.ts";
import { refusalGuidance, renderedErrorCode } from "../coerce.ts";
import {
	assertWslHostDiagnostics,
	readUserWslHostConfig,
	validateWslHostConfig,
	verifyWslHelperExecutable,
	WINDOWS_HELPER_PROTOCOL_VERSION,
	WINDOWS_READ_ONLY_COMMANDS,
	WslHelperContractError,
} from "../helper-contract.mjs";
import { replyLost } from "../reply-lost.ts";
import type { ComputerUsePlatformBackend } from "../types.ts";
import { createWindowsBackend, type WindowsHelperTransport } from "../windows/backend.ts";
import { watchUncertainExit } from "../windows/exit-report.ts";
import { windowsRequestBudgetMs } from "../windows/helper.ts";
import { isWsl, wslProbe } from "./wsl.ts";

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_PENDING = 32;
const MAX_TIMEOUT_MS = 120_000;
/** The error for an acknowledged host refusal. */
function helperRefusal(hostCode: string, mayHaveRaised: boolean): Error & { code: string } {
	const code = renderedErrorCode(hostCode);
	const guidance = refusalGuidance(code, mayHaveRaised);
	const message = `WSL host helper command failed (${code}).${guidance ? ` ${guidance}` : ""}`;
	return Object.assign(new Error(message), { code });
}

/** Refusal when the helper does not advertise effect-time blocklist enforcement. */
export class WslMutationUnavailableError extends Error {
	readonly code = "wsl_blocklist_forwarding_unavailable";

	constructor() {
		super("WSL mutation is refused until the host helper advertises effect-time-blocklist-v1.");
		this.name = "WslMutationUnavailableError";
	}
}

/** Owner-provisioned executable identity and one shared host-volume lease for all participating WSL sessions. */
export interface WslHostHelperConfig {
	path: string;
	sha256: string;
	lock: string;
}

/** Explicit host opt-in via env or user-global config. Never installs a helper, searches PATH, invokes a shell or enables interop. */
export function wslHostHelperConfig(): WslHostHelperConfig | undefined {
	const env = wslProbe.env();
	if (env.PI_COMPUTER_USE_WSL_HOST === "1") {
		return validateWslHostConfig(
			env,
			env.PI_COMPUTER_USE_WSL_HOST_HELPER,
			env.PI_COMPUTER_USE_WSL_HOST_SHA256,
			env.PI_COMPUTER_USE_WSL_HOST_LOCK,
			() => isWsl(),
		);
	}
	if (env.PI_COMPUTER_USE_WSL_HOST) return undefined;
	const configured = readUserWslHostConfig(env);
	if (!configured) return undefined;
	if (env.CI || !isWsl()) {
		throw new WslHelperContractError("WSL host control requires an interactive WSL guest, never a CI runner.");
	}
	return { path: configured.helper, sha256: configured.sha256, lock: configured.lock };
}

/** Non-throwing resolution helper for extension startup and status reporting on invalid user-global `wsl_host` config. */
export function resolveWslHostHelperConfig(): { config?: WslHostHelperConfig; error?: string } {
	try {
		return { config: wslHostHelperConfig() };
	} catch (error) {
		if (error instanceof WslHelperContractError) {
			return { error: error.message };
		}
		throw error;
	}
}

/** Stop waiting at the deadline even when a host-volume filesystem operation stalls. */
export async function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) {
		void work.catch(() => {});
		throw new Error("Operation aborted.");
	}
	return await new Promise<T>((resolve, reject) => {
		const abort = () => reject(new Error("Operation aborted."));
		signal.addEventListener("abort", abort, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
	});
}

interface Reply {
	id: string;
	mayHaveRaised: boolean;
	resolve(value: unknown): void;
	reject(error: Error, acknowledged?: boolean): void;
}

/**
 * Opt-in WSL stdio transport to the existing Windows executable.
 * Every request takes the configured host-volume lease, including reads that can hang UIA.
 * Uncertain delivery retains the lease: killing a WSL interop proxy is NOT proof that host work stopped.
 * The owner must stop the host helper before manually removing a retained lease directory.
 */
export class WslHelperClient implements WindowsHelperTransport {
	private child?: ChildProcessWithoutNullStreams;
	private reply?: Reply;
	private readonly lifetime = new AbortController();
	private queued = 0;
	private compatible = false;
	private hasEffectTimeBlocklist = false;
	private compatibilityRefused = false;

	constructor(private readonly config: WslHostHelperConfig) {}

	/**
	 * Validate the explicit file and digest before the helper starts; never provision or repair the Windows host.
	 * A started helper is not verified again: `process` starts one per client and `dispose` is terminal, so the
	 * file is never executed again, and hashing it over the host mount takes about a second.
	 */
	async ensureInstalled(signal?: AbortSignal): Promise<void> {
		this.check(signal);
		if (this.child) return;
		const deadline = AbortSignal.timeout(5_000);
		const combined = AbortSignal.any([deadline, this.lifetime.signal, ...(signal ? [signal] : [])]);
		await bounded(this.verifyInstalled(combined), combined);
	}

	private async verifyInstalled(signal: AbortSignal): Promise<void> {
		await verifyWslHelperExecutable(this.config.path, {
			expectedSha256: this.config.sha256,
			requireCanonical: true,
			requireExecutable: true,
			requirePeHeader: false,
			signal,
			check: (nextSignal) => this.check(nextSignal),
			fsOps: { access, open, realpath },
		});
	}

	private check(signal?: AbortSignal): void {
		if (this.lifetime.signal.aborted)
			throw new Error("WSL host helper transport is closed. Restart Pi; check any retained input lease first.");
		if (signal?.aborted) throw new Error("Operation aborted.");
	}

	/** True when no shutdown, fault, refusal, or active request has dirtied this transport. */
	isCleanIdle(): boolean {
		return !this.lifetime.signal.aborted && this.queued === 0 && !this.reply && !this.compatibilityRefused;
	}

	/** Terminal after timeout/abort: no late response can authorize another request. */
	dispose(): void {
		this.lifetime.abort();
		this.reply?.reject(new Error("WSL host helper transport closed."));
		this.reply = undefined;
		const child = this.child;
		this.child = undefined;
		if (!child) return;
		child.stdin.destroy();
		child.stdout.destroy();
		child.stderr.destroy();
		child.kill("SIGTERM");
		setTimeout(() => {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		}, 250).unref();
		child.unref();
	}

	private process(): ChildProcessWithoutNullStreams {
		if (this.child) return this.child;
		const child = spawn(this.config.path, [], {
			cwd: path.dirname(this.config.path),
			stdio: ["pipe", "pipe", "pipe"],
			shell: false,
		});
		this.child = child;
		let buffer = Buffer.alloc(0);
		const fail = (error: Error) => {
			this.reply?.reject(error);
			this.dispose();
		};
		child.stdin.on("error", fail);
		child.stdout.on("error", fail);
		child.stderr.on("error", fail);
		child.on("error", fail);
		// Drains stderr; only the closed form of an uncertain exit is kept, never other host diagnostics or app data.
		const uncertainExit = watchUncertainExit(child.stderr);
		child.stdout.on("data", (chunk: Buffer) => {
			if (buffer.length + chunk.length > MAX_FRAME_BYTES)
				return fail(new Error("WSL host helper response exceeded the frame limit."));
			buffer = Buffer.concat([buffer, chunk]);
			const newline = buffer.indexOf(10);
			if (newline < 0) return;
			const line = buffer.subarray(0, newline);
			buffer = buffer.subarray(newline + 1);
			try {
				const response = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
				if (
					buffer.length ||
					!this.reply ||
					response?.id !== this.reply.id ||
					response.protocolVersion !== WINDOWS_HELPER_PROTOCOL_VERSION ||
					typeof response.ok !== "boolean"
				)
					throw new Error("WSL host helper returned an unexpected protocol frame.");
				// Match the native Response union before treating delivery as acknowledged.
				const validEnvelope = response.ok
					? Object.hasOwn(response, "result") && !Object.hasOwn(response, "error")
					: !Object.hasOwn(response, "result") &&
						typeof response.error?.code === "string" &&
						response.error.code.length > 0 &&
						typeof response.error.message === "string";
				if (!validEnvelope) throw new Error("WSL host helper returned an invalid response envelope.");
				const pending = this.reply;
				this.reply = undefined;
				if (response.ok) pending.resolve(response.result);
				else pending.reject(helperRefusal(response.error.code, pending.mayHaveRaised), true);
			} catch {
				fail(new Error("WSL host helper returned an invalid protocol frame."));
			}
		});
		child.on("close", () => {
			if (this.reply)
				fail(new Error(`WSL host helper disconnected before replying; input lease retained.${uncertainExit()}`));
			// Never restart behind existing observations: a new helper could reuse native refs.
			else if (this.child === child) this.dispose();
		});
		return child;
	}

	/** Bound queueing, lock acquisition and response wait by one deadline; preserve Windows pixel coordinates. */
	async command<T>(
		cmd: string,
		args: Record<string, unknown> = {},
		options?: { timeoutMs?: number; signal?: AbortSignal },
	): Promise<T> {
		this.check(options?.signal);
		const readOnly = WINDOWS_READ_ONLY_COMMANDS.has(cmd);
		if (!readOnly && this.compatible && !this.hasEffectTimeBlocklist) throw new WslMutationUnavailableError();
		const rawTimeoutMs = options?.timeoutMs ?? 15_000;
		if (!Number.isFinite(rawTimeoutMs) || rawTimeoutMs < 1)
			throw new Error("WSL command timeout must be a positive finite number.");
		const timeoutMs = Math.min(rawTimeoutMs, MAX_TIMEOUT_MS);
		if (this.queued >= MAX_PENDING) throw new Error("WSL host helper queue is full.");
		const id = randomUUID();
		const requestArgs = readOnly ? args : { ...args, blockedApps: effectiveWindowsBlockedApps() };
		// The budget is what is left when the frame is written, after queueing, admission and the lease wait.
		const frameWith = (budgetMs: number | undefined) =>
			`${JSON.stringify({ protocolVersion: WINDOWS_HELPER_PROTOCOL_VERSION, id, cmd, args: requestArgs, budgetMs })}\n`;
		const budgetFrom = (remainingMs: number) => (readOnly ? undefined : windowsRequestBudgetMs(remainingMs));
		// The whole timeout gives the longest frame this request can have.
		if (Buffer.byteLength(frameWith(budgetFrom(timeoutMs))) > MAX_REQUEST_BYTES)
			throw new Error("WSL host helper request exceeded the frame limit.");
		const startedAt = performance.now();
		const deadline = AbortSignal.timeout(timeoutMs);
		const signal = AbortSignal.any([deadline, this.lifetime.signal, ...(options?.signal ? [options.signal] : [])]);
		let acquired = false;
		let identity: { dev: number; ino: number } | undefined;
		let sent = false;
		let answered = false;
		// Whether the command's own frame was written, not only the diagnostics before it.
		let commandSent = false;
		let checkingCompatibility = false;
		this.queued++;
		try {
			await bounded(this.ensureInstalled(signal), signal);
			while (!acquired) {
				this.check(signal);
				try {
					const attempt = mkdir(this.config.lock, { mode: 0o700 }).then(async () => {
						const stat = await lstat(this.config.lock);
						if (!stat.isDirectory()) throw new Error("WSL host input lease is not a directory.");
						const owner = { dev: stat.dev, ino: stat.ino };
						// A late acquisition has no synchronously observed owner. Retain it for manual recovery.
						if (signal.aborted) throw new Error("Operation aborted; input lease retained.");
						return owner;
					});
					identity = await bounded(attempt, signal);
					acquired = true;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
					await delay(25, undefined, { signal });
				}
			}
			this.check(signal);
			const child = this.process();
			const send = (requestId: string, mayHaveRaised: boolean, requestFrame: string) =>
				new Promise<unknown>((resolve, reject) => {
					answered = false;
					const cleanup = () => signal.removeEventListener("abort", abort);
					const abort = () => {
						cleanup();
						reject(
							new Error(
								deadline.aborted
									? `WSL host command '${cmd}' timed out; input lease retained.`
									: "Operation aborted; input lease retained.",
							),
						);
						this.dispose();
					};
					this.reply = {
						id: requestId,
						mayHaveRaised,
						resolve: (value) => {
							answered = true;
							cleanup();
							resolve(value);
						},
						reject: (error, acknowledged = false) => {
							answered = acknowledged;
							cleanup();
							reject(error);
						},
					};
					signal.addEventListener("abort", abort, { once: true });
					sent = true;
					child.stdin.write(requestFrame, (error) => {
						if (error) {
							this.reply?.reject(error);
							this.dispose();
						}
					});
				});
			if (this.compatibilityRefused) throw new Error("WSL host helper transport is closed.");
			if (!this.compatible) {
				checkingCompatibility = true;
				const diagnosticsId = randomUUID();
				const diagnostics = await send(
					diagnosticsId,
					false,
					`${JSON.stringify({ protocolVersion: WINDOWS_HELPER_PROTOCOL_VERSION, id: diagnosticsId, cmd: "diagnostics", args: {} })}\n`,
				);
				const { hasEffectTimeBlocklist } = assertWslHostDiagnostics(diagnostics);
				this.hasEffectTimeBlocklist = hasEffectTimeBlocklist;
				this.compatible = true;
				checkingCompatibility = false;
			}
			if (!readOnly && !this.hasEffectTimeBlocklist) throw new WslMutationUnavailableError();
			this.check(signal);
			// Only a `look` that captures an image restores or raises its window. A menu is never captured, but the
			// request does not carry the root kind, so it is treated like a window.
			const frame = frameWith(budgetFrom(timeoutMs - (performance.now() - startedAt)));
			const reply = send(id, cmd === "look" && args.includeImage !== false, frame);
			commandSent = true;
			return (await reply) as T;
		} catch (error) {
			if (checkingCompatibility) this.compatibilityRefused = true;
			if (sent && !answered) {
				this.dispose();
				throw commandSent ? replyLost(error) : error;
			}
			throw error;
		} finally {
			this.queued--;
			// Timeout/disconnect/abort after send leaves host execution uncertain. NEVER steal or age out a lease.
			try {
				if (acquired && identity && (!sent || answered) && !signal.aborted)
					await bounded(this.releaseLease(identity, signal), signal).catch((error: unknown) => {
						// The failed release replaces the reply of a command that was written.
						throw commandSent ? replyLost(error) : error;
					});
			} finally {
				// Release an acknowledged diagnostics-only lease before terminal shutdown.
				if (checkingCompatibility) this.dispose();
			}
		}
	}

	/** Only remove the directory identity created by this request; unexpected replacement is retained. */
	private async releaseLease(owner: { dev: number; ino: number }, signal: AbortSignal): Promise<void> {
		this.check(signal);
		const current = await lstat(this.config.lock);
		if (!current.isDirectory() || current.dev !== owner.dev || current.ino !== owner.ino)
			throw new Error("WSL host input lease changed; refusing removal.");
		if (signal.aborted) throw new Error("Operation aborted; input lease retained.");
		await rmdir(this.config.lock);
	}
}

/**
 * Build the WSL -> Windows platform backend so clean-idle session resets (`/new`, `/resume`,
 * `/reload`) recycle the stdio helper cleanly while faulted or in-flight transports stay closed.
 */
export function createWslWindowsBackend(config: WslHostHelperConfig): ComputerUsePlatformBackend {
	let client = new WslHelperClient(config);
	const transport: WindowsHelperTransport = {
		ensureInstalled: (signal) => client.ensureInstalled(signal),
		command: (cmd, args, options) => client.command(cmd, args, options),
		dispose() {
			const cleanIdle = client.isCleanIdle();
			client.dispose();
			if (cleanIdle) client = new WslHelperClient(config);
		},
	};
	return createWindowsBackend(transport);
}
