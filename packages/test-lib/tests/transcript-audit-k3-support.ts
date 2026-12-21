import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentSessionRuntime, runPrintMode, SessionManager } from "@earendil-works/pi-coding-agent";
import { runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { vi } from "vitest";
import { defaultConfig, FEATURES } from "../../session-kit/src/config.ts";
import { createSessionKit } from "../../session-kit/src/index.ts";
import { assistantLine, at, sessionFile } from "../../session-kit/tests/fixtures/stats/fixtures.ts";
import { createHarness, fauxAssistantMessage } from "../src/harness.ts";
import { createInteractiveHarness } from "../src/interactive.ts";

export const QUESTION = "synthetic-question";

/** Real session-kit with exactly the audited features on. */
export function kit(root: string, ...on: (typeof FEATURES)[number][]) {
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = on.includes(feature);
	return createSessionKit({ config, agentDir: root });
}

export function git(root: string, ...args: string[]): void {
	execFileSync(
		"git",
		["-c", "user.name=synthetic", "-c", "user.email=synthetic@example.invalid", "-c", "commit.gpgsign=false", ...args],
		{ cwd: root, stdio: "ignore" },
	);
}

/** A committed repo; `dirty` leaves a modified tracked file and one untracked file. */
export function repo(root: string, dirty: boolean): void {
	git(root, "init", "-q");
	writeFileSync(join(root, "synthetic.txt"), "old\n");
	// The host's own session and usage directories live in the repo root and must not look like changes.
	writeFileSync(join(root, ".gitignore"), "sessions/\nown/\n");
	git(root, "add", "synthetic.txt", ".gitignore");
	git(root, "commit", "-qm", "synthetic");
	if (dirty) {
		writeFileSync(join(root, "synthetic.txt"), "unique-synthetic-diff-content\n");
		writeFileSync(join(root, "untracked-synthetic.txt"), "fresh\n");
	}
}

/** One synthetic usage session under `<root>/sessions`, yesterday so it is never in the future. */
export function seedUsage(root: string, extra: string[] = []): void {
	const day = new Date(Date.now() - 86_400_000);
	const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
	sessionFile(join(root, "sessions", "--proj--", "a.jsonl"), {
		startMs: at(key, 1),
		lines: [
			assistantLine({
				ms: at(key, 2),
				provider: "synthetic-provider",
				model: "synthetic-model",
				input: 1234,
				output: 567,
				cost: 0.25,
			}),
			...extra,
		],
	});
}

export interface Observed {
	stdout: string;
	stderr: string;
	/** Session JSONL after the run. */
	persisted: string;
	/** Serialized provider context of the request that follows the command. */
	outgoing: string;
	/** RPC only: parsed stdout lines. */
	lines: Record<string, unknown>[];
}

function capture(append: (text: string) => void) {
	return ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
		append(String(chunk));
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		if (typeof done === "function") done();
		return true;
	}) as typeof process.stdout.write;
}

function spies() {
	const seen = { stdout: "", stderr: "" };
	const out = vi.spyOn(process.stdout, "write").mockImplementation(
		capture((text) => {
			seen.stdout += text;
		}),
	);
	const err = vi.spyOn(process.stderr, "write").mockImplementation(
		capture((text) => {
			seen.stderr += text;
		}),
	);
	return {
		seen,
		restore() {
			out.mockRestore();
			err.mockRestore();
		},
	};
}

function read(manager: SessionManager): string {
	const file = manager.getSessionFile();
	if (!file) throw new Error("session file missing");
	return readFileSync(file, "utf8");
}

export interface RunOptions {
	root: string;
	features: (typeof FEATURES)[number][];
	/** Commands, one prompt each, then the synthetic question. */
	commands: string[];
}

/** Stock print / JSON host with the real extension; the question after the commands exposes the next request. */
export async function runHeadless(mode: "text" | "json", { root, features, commands }: RunOptions): Promise<Observed> {
	const manager = SessionManager.create(root, join(root, "own"));
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [kit(root, ...features)],
	});
	let outgoing = "";
	harness.setResponses([
		(context) => {
			outgoing = JSON.stringify(context);
			return fauxAssistantMessage("synthetic-answer");
		},
	]);
	const spy = spies();
	const runtime = {
		session: harness.session,
		setRebindSession() {},
		takeUnreportedDiagnostics: () => [],
		dispose: async () => {},
	} as unknown as AgentSessionRuntime;
	try {
		const [first = "", ...rest] = commands;
		const code = await runPrintMode(runtime, { mode, initialMessage: first, messages: [...rest, QUESTION] });
		if (code !== 0) throw new Error(`print mode exited ${code}`);
		return { ...spy.seen, persisted: read(manager), outgoing, lines: [] };
	} finally {
		spy.restore();
		harness.cleanup();
	}
}

/** Run stock RPC commands followed by a model request, retaining all three evidence channels. */
export async function runRpc(
	{ root, features, commands }: RunOptions,
	settled: Array<(o: { stdout: string; stderr: string }) => boolean>,
): Promise<Observed> {
	const manager = SessionManager.create(root, join(root, "own"));
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [kit(root, ...features)],
	});
	let outgoing = "";
	harness.setResponses([
		(context) => {
			outgoing = JSON.stringify(context);
			return fauxAssistantMessage("synthetic-answer");
		},
	]);
	try {
		const output = await runStockRpc(harness, [
			...commands.map((message, index) => ({ message, settled: settled[index] ?? (() => true) })),
			{ message: QUESTION, settled: (o) => o.lines.some((line) => line.type === "agent_end") },
		]);
		return { ...output, persisted: read(manager), outgoing };
	} finally {
		harness.cleanup();
	}
}

export function emptyDir(root: string, name: string): string {
	const path = join(root, name);
	mkdirSync(path, { recursive: true });
	return path;
}

/** Stock TUI host with the real extension; `mounted()` resolves when a `ui.custom` overlay is built. */
export async function tui(root: string, features: (typeof FEATURES)[number][]) {
	const manager = SessionManager.create(root, join(root, "own"));
	let mounts = 0;
	let waiter: (() => void) | undefined;
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			kit(root, ...features),
			(pi) => {
				pi.on("session_start", (_event, ctx) => {
					const custom = ctx.ui.custom.bind(ctx.ui);
					ctx.ui.custom = (factory, options) =>
						custom((...args) => {
							const component = factory(...args);
							mounts++;
							waiter?.();
							return component;
						}, options);
				});
			},
		],
	});
	return {
		host,
		manager,
		get mounts() {
			return mounts;
		},
		/** Resolve once the next overlay mounts (or at once if one mounted since `before`). */
		mounted(before: number) {
			return new Promise<void>((resolve) => {
				if (mounts > before) resolve();
				else waiter = resolve;
			});
		},
		/** Ask the model something and report what the provider saw and what the file holds. */
		async next() {
			let outgoing = "";
			host.harness.setResponses([
				(context) => {
					outgoing = JSON.stringify(context);
					return fauxAssistantMessage("synthetic-answer");
				},
			]);
			await host.submit(QUESTION);
			return { outgoing, persisted: read(manager) };
		},
		persisted: () => read(manager),
	};
}
