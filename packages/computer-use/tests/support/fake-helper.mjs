// Scriptable fake of the native computer-use helper's NDJSON protocol, for client tests with no real helper.
//
// One protocol engine, two transports:
//   - `startFakeHelper`: a unix-socket server (macOS daemon, `PI_CU_SOCKET_PATH`).
//   - `createFakeChild`: a ChildProcess-like with `stdin`/`stdout`/`stderr` streams (Windows and Linux
//     helpers speak the same lines over stdio) plus `createFakeSpawn` to route `spawn(command, args)`.
//
// Wire profiles (`profile`):
//   - "flat" (macOS): request `{id, cmd, ...args}`, reply `{id, ok, result}` or `{id, ok:false, error:{message, code}}`.
//   - "envelope" (Windows/Linux): request `{protocolVersion, id, cmd, args}`, every reply also carries `protocolVersion`.
// A new command needs no change here: register `handlers[cmd]`. Unscripted commands get `fail("unknown command")`.
//
// A handler is an action, a function `(request, context) => action | Promise<action>`, or an array of
// those consumed one per call (the last entry sticks). Actions come from the constructors below.
import { EventEmitter } from "node:events";
import net from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { onTestFinished } from "vitest";

/**
 * @typedef {{ kind: "reply"; body: Record<string, unknown> }
 *   | { kind: "raw"; text: string }
 *   | { kind: "split"; action: HelperAction; parts: number; gapMs: number }
 *   | { kind: "slow"; ms: number; action: HelperAction }
 *   | { kind: "drop" }
 *   | { kind: "silent" }
 *   | { kind: "protocol"; protocolVersion: number; action: HelperAction }
 *   | { kind: "exit"; ms: number; action: HelperAction }
 *   | { kind: "effect"; fn: (engine: HelperEngine) => unknown; action: HelperAction }} HelperAction
 */
/**
 * @typedef {{ id: string; cmd: string; args: Record<string, unknown>; raw: Record<string, unknown> }} HelperRequest A parsed request; `args` is
 * the wire-level argument object, keyed by each command's own fields.
 */
/** @typedef {HelperAction | ((request: HelperRequest, engine: HelperEngine) => HelperAction | Promise<HelperAction>)} HelperHandlerEntry */
/** @typedef {HelperHandlerEntry | HelperHandlerEntry[]} HelperHandler */
/**
 * @typedef {object} HelperEngine
 * @property {"flat" | "envelope"} profile Wire profile.
 * @property {number} protocolVersion Protocol version the engine speaks.
 * @property {string} platform Name in the protocol-mismatch message.
 * @property {Record<string, unknown>} diagnostics `diagnostics` result fields.
 * @property {HelperRequest[]} requests Every parsed request.
 * @property {Record<string, HelperHandler>} handlers Scripted handlers by command.
 * @property {(cmd: string, handler: HelperHandler) => void} script Replace the script for `cmd`.
 * @property {(() => void) | undefined} onExit Transport exit hook.
 * @property {(line: string, io: HelperIo) => Promise<void>} handleLine Handle one request line.
 */
/** @typedef {{ write(text: string): void; end(): void; sleep(ms: number): Promise<void> }} HelperIo */
/**
 * @typedef {object} HelperEngineOptions
 * @property {"flat" | "envelope"} [profile] Wire profile.
 * @property {number} [protocolVersion] Protocol version.
 * @property {Record<string, HelperHandler>} [handlers] Scripted handlers by command.
 * @property {Record<string, unknown>} [diagnostics] `diagnostics` result overrides.
 * @property {string} [platform] Platform name for mismatch messages.
 */

/**
 * Success reply carrying `result`.
 * @param {unknown} [result] Result payload.
 * @returns {HelperAction} The action.
 */
export const ok = (result = {}) => ({ kind: "reply", body: { ok: true, result } });
/**
 * Error reply with `message` and optional `code` (e.g. `"permission_denied"`).
 * @param {string} message Error message.
 * @param {string} [code] Error code.
 * @returns {HelperAction} The action.
 */
export const fail = (message, code) => ({
	kind: "reply",
	body: { ok: false, error: code === undefined ? { message } : { message, code } },
});
/**
 * Reply with an arbitrary extra body, e.g. a missing `ok` or a bare `{ ok: false }`.
 * @param {Record<string, unknown>} value Reply body.
 * @returns {HelperAction} The action.
 */
export const body = (value) => ({ kind: "reply", body: value });
/**
 * Write `text` verbatim (add your own newline).
 * @param {string} text Text.
 * @returns {HelperAction} The action.
 */
export const raw = (text) => ({ kind: "raw", text });
/**
 * A line that is not JSON.
 * @returns {HelperAction} The action.
 */
export const malformed = () => raw("{not json\n");
/**
 * Deliver `action` in `parts` TCP/stream chunks, `gapMs` apart: split frames.
 * @param {HelperAction} action Inner action.
 * @param {number} [parts] Chunk count.
 * @param {number} [gapMs] Gap between chunks.
 * @returns {HelperAction} The action.
 */
export const split = (action, parts = 2, gapMs = 5) => ({ kind: "split", action, parts, gapMs });
/**
 * Delay `action` by `ms`.
 * @param {number} ms Delay.
 * @param {HelperAction} [action] Inner action.
 * @returns {HelperAction} The action.
 */
export const slow = (ms, action = ok()) => ({ kind: "slow", ms, action });
/**
 * Close the connection without replying: disconnect mid-request.
 * @returns {HelperAction} The action.
 */
export const drop = () => ({ kind: "drop" });
/**
 * Never reply.
 * @returns {HelperAction} The action.
 */
export const silent = () => ({ kind: "silent" });
/**
 * Envelope profile only: reply with a different `protocolVersion` than the server's.
 * @param {number} protocolVersion Version to reply with.
 * @param {HelperAction} [action] Inner action.
 * @returns {HelperAction} The action.
 */
export const withProtocol = (protocolVersion, action = ok()) => ({ kind: "protocol", protocolVersion, action });
/**
 * Deliver `action`, then end the helper process `ms` later (the transport's `engine.onExit`).
 * @param {number} ms Delay.
 * @param {HelperAction} [action] Inner action.
 * @returns {HelperAction} The action.
 */
export const exitAfter = (ms, action = ok()) => ({ kind: "exit", ms, action });
/**
 * Run `fn` (e.g. flip a flag, stop the server), then deliver `action`.
 * @param {(engine: HelperEngine) => unknown} fn Side effect.
 * @param {HelperAction} [action] Inner action.
 * @returns {HelperAction} The action.
 */
export const effect = (fn, action = ok()) => ({ kind: "effect", fn, action });

/**
 * Default `diagnostics` result for `protocolVersion`; override any field via `diagnostics`.
 * @param {number} protocolVersion Protocol version.
 * @param {Record<string, unknown>} [overrides] Field overrides.
 * @returns {Record<string, unknown>} The result.
 */
export function defaultDiagnostics(protocolVersion, overrides = {}) {
	return {
		protocolVersion,
		architectureVersion: 1,
		invariants: ["fake"],
		pid: process.pid,
		accessibility: true,
		screenRecording: true,
		// The macOS helper's boot-relative clock, which keyboard deadlines are expressed in.
		uptimeMs: 1_000_000,
		...overrides,
	};
}

/**
 * Protocol engine, transport-free. `handleLine(line, io)` parses one request line and plays the scripted
 * action through `io = { write(text), end(), sleep(ms) }`. `requests` records every parsed request.
 * @param {HelperEngineOptions} [options] Engine options.
 * @returns {HelperEngine} The engine.
 */
export function createHelperEngine({
	profile = "flat",
	protocolVersion = 8,
	handlers = {},
	diagnostics = {},
	platform = "Windows",
} = {}) {
	/** @type {Map<string, number>} */
	const queues = new Map();
	/** @type {HelperEngine} */
	const engine = {
		profile,
		protocolVersion,
		/** Envelope profile only: the name in the protocol-mismatch message ("Windows" or "Linux"). */
		platform,
		diagnostics: {
			...(profile === "envelope" && platform === "Windows" && protocolVersion >= 6
				? { capabilities: ["fail-closed-live-target-v1", "request-deadline-v1", "effect-time-blocklist-v1"] }
				: {}),
			...diagnostics,
		},
		requests: [],
		handlers: { ...handlers },
		/** Replace (or add) the script for `cmd`. */
		script(cmd, handler) {
			engine.handlers[cmd] = handler;
			queues.delete(cmd);
		},
		/** Called by the transport; the real helper exits ~0.2 s after replying to `shutdown`. */
		onExit: undefined,
		async handleLine(line, io) {
			const trimmed = line.trim();
			if (!trimmed) return;
			/**
			 * @param {string} message Message.
			 * @param {string} id Reply id.
			 * @returns {Promise<void>} Settles when played.
			 */
			const invalid = (message, id) => play(fail(message, "invalid_request"), io, id);
			let request;
			try {
				request = JSON.parse(trimmed);
			} catch (error) {
				// Swift answers id "invalid"; Rust echoes the id it can extract, else "unknown".
				await invalid(
					profile === "envelope"
						? `Invalid request: ${error instanceof Error ? error.message : String(error)}`
						: "Input was not valid JSON",
					profile === "envelope" ? "unknown" : "invalid",
				);
				return;
			}
			const isObject = request !== null && typeof request === "object" && !Array.isArray(request);
			if (profile === "flat") {
				if (!isObject) return await invalid("Request must be a JSON object", "invalid");
				const parsed = {
					id: typeof request.id === "string" ? request.id : "invalid",
					cmd: request.cmd,
					args: omit(request, ["id", "cmd"]),
					raw: request,
				};
				engine.requests.push(parsed);
				await play(await resolve(parsed), io, parsed.id);
				return;
			}
			// Envelope (serde `Request`): protocolVersion number, id string, cmd string, args present.
			const id = isObject && typeof request.id === "string" ? request.id : "unknown";
			const missing = ["protocolVersion", "id", "cmd", "args"].find((key) => !isObject || !(key in request));
			if (missing) return await invalid(`Invalid request: missing field \`${missing}\``, id);
			if (
				typeof request.protocolVersion !== "number" ||
				typeof request.id !== "string" ||
				typeof request.cmd !== "string"
			) {
				return await invalid("Invalid request: invalid type", id);
			}
			if (request.protocolVersion !== protocolVersion) {
				return await invalid(
					`Unsupported ${engine.platform} helper protocol ${request.protocolVersion}; expected ${protocolVersion}. Restart Pi to use the installed helper.`,
					id,
				);
			}
			const parsed = { id, cmd: request.cmd, args: request.args, raw: request };
			engine.requests.push(parsed);
			await play(await resolve(parsed), io, id);
		},
	};

	/**
	 * @param {HelperRequest} request Request.
	 * @returns {Promise<HelperAction>} Scripted action.
	 */
	async function resolve(request) {
		/** @type {HelperHandler | undefined} */
		let handler = engine.handlers[request.cmd];
		if (handler === undefined) {
			if (request.cmd === "diagnostics") return ok(defaultDiagnostics(protocolVersion, engine.diagnostics));
			// Real helpers reply, then exit ~0.2 s later (bridge.swift `shutdown`); relaunch is the test's job.
			if (request.cmd === "shutdown") return exitAfter(200, ok({ shuttingDown: true }));
			// Swift: `unknown_command`; both Rust helpers: `unsupported_command`. Same message text.
			return fail(
				`Unknown command '${request.cmd}'`,
				profile === "envelope" ? "unsupported_command" : "unknown_command",
			);
		}
		if (Array.isArray(handler)) {
			const index = queues.get(request.cmd) ?? 0;
			queues.set(request.cmd, index + 1);
			handler = handler[Math.min(index, handler.length - 1)];
		}
		return typeof handler === "function" ? await handler(request, engine) : handler;
	}

	/**
	 * @param {HelperAction} action Reply action.
	 * @param {string} id Reply id.
	 * @param {number} version Protocol version.
	 * @returns {string} The wire line.
	 */
	function encode(action, id, version) {
		const base = { id, ...("body" in action ? action.body : {}) };
		return `${JSON.stringify(profile === "envelope" ? { protocolVersion: version, ...base } : base)}\n`;
	}

	/**
	 * @param {HelperAction} action Action.
	 * @param {HelperIo} io Transport.
	 * @param {string} id Reply id.
	 * @param {number} [version] Protocol version.
	 * @returns {Promise<void>} Settles when played.
	 */
	async function play(action, io, id, version = protocolVersion) {
		switch (action.kind) {
			case "reply":
				io.write(encode(action, id, version));
				return;
			case "raw":
				io.write(action.text);
				return;
			case "split": {
				const inner =
					action.action.kind === "reply"
						? encode(action.action, id, version)
						: action.action.kind === "raw"
							? action.action.text
							: "";
				const size = Math.ceil(inner.length / action.parts);
				for (let offset = 0; offset < inner.length; offset += size) {
					io.write(inner.slice(offset, offset + size));
					if (offset + size < inner.length) await io.sleep(action.gapMs);
				}
				return;
			}
			case "slow":
				await io.sleep(action.ms);
				await play(action.action, io, id, version);
				return;
			case "drop":
				io.end();
				return;
			case "silent":
				return;
			case "protocol":
				await play(action.action, io, id, action.protocolVersion);
				return;
			case "exit":
				setTimeout(() => engine.onExit?.(), action.ms);
				await play(action.action, io, id, version);
				return;
			case "effect":
				await action.fn(engine);
				await play(action.action, io, id, version);
				return;
			default:
				throw new Error(`fake-helper: unknown action kind ${/** @type {{ kind: string }} */ (action).kind}`);
		}
	}

	return engine;
}

/**
 * @param {Record<string, unknown>} value Source.
 * @param {string[]} keys Keys to drop.
 * @returns {Record<string, unknown>} The copy.
 */
function omit(value, keys) {
	return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
}

/**
 * @param {number} ms Delay.
 * @returns {Promise<void>} Settles after `ms`.
 */
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Attach the engine to a duplex-ish `{on("data"), write, end}` byte stream, framing by newline.
 * @param {HelperEngine} engine Engine.
 * @param {import("node:stream").Readable} input Request stream.
 * @param {Omit<HelperIo, "sleep">} io Reply transport.
 * @returns {void}
 */
function serveStream(engine, input, io) {
	let buffer = "";
	// Swift `processClient` handles one connection's lines in order; Rust helpers run requests concurrently.
	let tail = Promise.resolve();
	input.setEncoding("utf8");
	input.on("data", (chunk) => {
		buffer += chunk;
		for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
			const line = buffer.slice(0, newline).trim();
			buffer = buffer.slice(newline + 1);
			if (!line) continue;
			const run = () => engine.handleLine(line, { ...io, sleep: delay });
			if (engine.profile === "flat") tail = tail.then(run, run);
			else void run();
		}
	});
}

/**
 * @returns {string} Short, unique Unix socket path (macOS `sun_path` is 104 bytes). The owning
 * test must stop the listener before its finish hook removes the directory.
 */
export function shortSocketPath(name = "h.sock") {
	return path.join(makeTestTempDir("fh-", onTestFinished), name);
}

/**
 * @typedef {object} FakeHelper
 * @property {HelperEngine} engine Protocol engine.
 * @property {string} socketPath Listening path.
 * @property {{ delayMs: number; diagnostics: Record<string, unknown> } | undefined} relaunch Relaunch policy.
 * @property {number} connections Accepted connection count.
 * @property {HelperRequest[]} requests Parsed requests.
 * @property {HelperEngine["script"]} script Replace a script.
 * @property {Record<string, unknown>} diagnostics Diagnostics fields.
 * @property {(options?: false | { delayMs?: number; diagnostics?: Record<string, unknown> }) => void} relaunchAfterExit Configure relaunch.
 * @property {() => void} disconnectAll Destroy open connections.
 * @property {() => Promise<void>} start Listen.
 * @property {() => Promise<void>} stop Close the listener and connections, and cancel a pending relaunch.
 */

/**
 * Unix-socket fake. `stop()` closes the listener and every connection (daemon down); `start()` brings
 * it back up on the same path (daemon relaunched). Options are those of `createHelperEngine`.
 * @param {HelperEngineOptions & { socketPath: string }} options Engine options plus the socket path.
 * @returns {Promise<FakeHelper>} The running fake.
 */
export async function startFakeHelper({ socketPath, ...engineOptions }) {
	const engine = createHelperEngine(engineOptions);
	/** @type {Set<import("node:net").Socket>} */
	const sockets = new Set();
	/** @type {import("node:net").Server | undefined} */
	let server;
	let connections = 0;
	let stops = 0;
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let relaunchTimer;

	/** @type {FakeHelper} */
	const fake = {
		engine,
		socketPath,
		relaunch: undefined,
		get connections() {
			return connections;
		},
		get requests() {
			return engine.requests;
		},
		script: engine.script,
		get diagnostics() {
			return engine.diagnostics;
		},
		/**
		 * After the helper exits (shutdown), bring the server back `delayMs` later with `diagnostics` patched in:
		 * the launcher relaunching the app. Off by default (`relaunchAfterExit(false)` turns it off), like an external socket with nobody to relaunch it.
		 */
		relaunchAfterExit(options = {}) {
			fake.relaunch = options === false ? undefined : { delayMs: 100, diagnostics: {}, ...options };
		},
		/** Destroy open connections but keep listening: the helper crashed and a client reconnects. */
		disconnectAll() {
			for (const socket of sockets) socket.destroy();
		},
		async start() {
			const listening = net.createServer((socket) => {
				connections += 1;
				sockets.add(socket);
				socket.on("close", () => sockets.delete(socket));
				socket.on("error", () => socket.destroy());
				serveStream(engine, socket, {
					write: (text) => {
						if (!socket.destroyed) socket.write(text);
					},
					end: () => socket.destroy(),
				});
			});
			server = listening;
			await new Promise((resolve, reject) => {
				listening.once("error", reject);
				listening.listen(socketPath, () => resolve(undefined));
			});
		},
		async stop() {
			stops += 1;
			clearTimeout(relaunchTimer);
			fake.disconnectAll();
			const closing = server;
			server = undefined;
			if (closing) await new Promise((resolve) => closing.close(() => resolve(undefined)));
		},
	};
	engine.onExit = () => {
		// A stopped helper has no process left to exit. A later `stop()` also cancels the relaunch, which would
		// otherwise listen in a directory the test has already removed.
		if (!server) return;
		const closed = fake.stop();
		const stopsAtExit = stops;
		void closed.then(() => {
			const relaunch = fake.relaunch;
			if (relaunch && stops === stopsAtExit)
				relaunchTimer = setTimeout(() => {
					Object.assign(engine.diagnostics, relaunch.diagnostics);
					void fake.start();
				}, relaunch.delayMs);
		});
	};
	await fake.start();
	return fake;
}

/**
 * @typedef {import("node:events").EventEmitter & {
 *   stdin: PassThrough;
 *   stdout: PassThrough;
 *   stderr: PassThrough;
 *   signals: string[];
 *   killed: boolean;
 *   exitCode: number | null;
 *   unref: () => void;
 *   exit: (code?: number) => void;
 *   fail: (error: Error) => void;
 *   kill: (signal?: string) => boolean;
 * }} FakeChild
 */
/**
 * @typedef {object} FakeChildOptions
 * @property {HelperEngine} [engine] Engine answering on `stdout`.
 * @property {string} [stdout] Initial stdout text.
 * @property {string} [stderr] Initial stderr text.
 * @property {number} [exitCode] Exit code emitted after spawn.
 * @property {Error} [spawnError] Error emitted instead of `spawn`.
 * @property {boolean} [hang] Suppress the automatic exit.
 */

/**
 * ChildProcess-like for `spawn` doubles. `stdout`/`stderr` emit what you push; `stdin` is a sink that
 * the optional `engine` answers on `stdout` (the Windows/Linux stdio helpers). Emits `spawn` on the next
 * tick. Control: `child.exit(code)`, `child.fail(error)`, `child.killed`/`child.signals`.
 * @param {FakeChildOptions} [options] Child options.
 * @returns {FakeChild} The child.
 */
export function createFakeChild({ engine, stdout = "", stderr = "", exitCode, spawnError, hang = false } = {}) {
	const child = /** @type {FakeChild} */ (new EventEmitter());
	child.stdin = new PassThrough();
	child.stdout = new PassThrough();
	child.stderr = new PassThrough();
	child.signals = [];
	child.killed = false;
	child.exitCode = null;
	child.unref = () => undefined;
	child.exit = (code = 0) => {
		child.exitCode = code;
		child.stdout.end();
		child.stderr.end();
		child.emit("close", code, null);
	};
	child.fail = (/** @type {Error} */ error) => child.emit("error", error);
	child.kill = (signal = "SIGTERM") => {
		child.killed = true;
		child.signals.push(signal);
		return true;
	};
	if (engine) {
		engine.onExit = () => child.exit(0);
		serveStream(engine, child.stdin, {
			write: (text) => child.stdout.write(text),
			end: () => child.exit(1),
		});
	}
	queueMicrotask(() => {
		if (spawnError) {
			child.fail(spawnError);
			return;
		}
		child.emit("spawn");
		if (stdout) child.stdout.write(stdout);
		if (stderr) child.stderr.write(stderr);
		if (!hang && exitCode !== undefined) setImmediate(() => child.exit(exitCode));
	});
	return child;
}

/** @typedef {{ command: string; args: string[]; options: Record<string, unknown> }} FakeSpawnCall */
/**
 * @typedef {FakeChildOptions | FakeChild
 *   | ((command: string, args: string[], options: Record<string, unknown>) => FakeChildOptions | FakeChild)} FakeSpawnRoute
 */
/** @typedef {((command: string, args?: string[], options?: Record<string, unknown>) => FakeChild) & { calls: FakeSpawnCall[] }} FakeSpawn */

/**
 * `spawn` double. `routes` maps a command basename (or `"*"`) to a child options object or a function
 * `(command, args, options) => child options | ChildProcess-like`. Records calls in `spawn.calls`.
 * @param {Record<string, FakeSpawnRoute>} [routes] Routes by command basename.
 * @returns {FakeSpawn} The spawn double.
 */
export function createFakeSpawn(routes = {}) {
	/** @type {FakeSpawnCall[]} */
	const calls = [];
	/**
	 * @param {string} command Command.
	 * @param {string[]} [args] Arguments.
	 * @param {Record<string, unknown>} [options] Spawn options.
	 * @returns {FakeChild} The child.
	 */
	const spawn = (command, args = [], options = {}) => {
		calls.push({ command, args, options });
		const route = routes[path.basename(command)] ?? routes["*"];
		if (route === undefined) throw new Error(`fake-helper: unrouted spawn ${command}`);
		const made = typeof route === "function" ? route(command, args, options) : route;
		return "on" in made && typeof made.on === "function"
			? /** @type {FakeChild} */ (made)
			: createFakeChild(/** @type {FakeChildOptions} */ (made));
	};
	return Object.assign(spawn, { calls });
}
