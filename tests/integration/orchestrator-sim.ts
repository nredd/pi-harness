/** Stock Pi in RPC mode with the shipped preset, driven through `/orchestrator` by a loopback model server. */
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { git } from "@nredd/pi-test-lib/git";
import { isolatedHomeEnv } from "@nredd/pi-test-lib/isolated-home";
import { decodeStockRpcLine } from "@nredd/pi-test-lib/stock-rpc";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { WAKE_MS } from "../../packages/session-kit/src/watchdog/index.ts";

const CLI = resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
const WAIT_MS = 45_000;
const KILL_MS = 5_000;
/** Tokens a compaction keeps. It has to cut between the first two idle turns, 500 to 700 do. */
const KEEP_RECENT = 600;
/** Outlasts the watchdog's wake timer, but not its slower re-check of a blocked root. */
const QUIET_MS = WAKE_MS + 2_000;
/** Idle turns while the workers run, compared with each other for growth. */
export const TICKS = 3;
/** How stock Pi's summarization system prompt starts. Pi doesn't export it. */
const SUMMARIZER = "You are a context summarization assistant.";
/** The actors that answer a compaction's requests: the history's summary, and a cut turn's. */
export const SUMMARIES = { history: "history-summarizer", "split turn": "turn-summarizer" };
/** How a session-kit watchdog message starts. */
export const NUDGE = "Orchestrator watchdog:";

interface Block {
	type: string;
	text?: string;
	name?: string;
	input?: Record<string, unknown>;
	content?: string | Block[];
}
/** One entry of the request history. Anthropic sends tool results as `user` messages. */
export interface Message {
	role: string;
	content: string | Block[];
}
/** The parts of an Anthropic Messages request that the policy and the rules read. */
export interface ModelRequest {
	model: string;
	thinking?: unknown;
	output_config?: unknown;
	tool_choice?: unknown;
	tools?: { name: string; defer_loading?: boolean }[];
	system?: Block[];
	messages: Message[];
}
/** One finished simulation. */
export interface Run {
	root: string;
	workers: number;
	/** Every model request in arrival order, attributed to `root`, `worker-<n>` or one of `SUMMARIES`. */
	requests: { actor: string; body: ModelRequest }[];
	/** Types of the custom entries the root session recorded, which the model may never see. */
	entries: string[];
	/** Each compaction Pi reported for the root, with the number of requests that had arrived by then. */
	compactions: { summary: string; before: number }[];
}
/** The parts of an RPC output line that the driver reads. */
interface RpcFrame {
	type?: string;
	success?: boolean;
	entry?: { customType?: string; data?: { status: string; description: string } };
	result?: { summary?: string };
}
/** What a run may vary. The defaults are the clean two-worker fleet. */
export interface SimulationOptions {
	workers?: number;
	/** Temp directory prefix, to show that path length doesn't reach the measurements. */
	prefix?: string;
	timezone?: string;
	/** Leave the root idle while the workers run and again after the last report, to catch timer wakes. */
	quiet?: boolean;
	/** Compact the root, as `/compact` does, after its idle turns and while the workers still wait. */
	compact?: boolean;
	/** Change the rendered agent directory before Pi starts. */
	seed?: (agentDir: string) => void;
}
interface Decision {
	actor: string;
	calls?: { name: string; input: Record<string, unknown> }[];
	text?: string;
	/** Hold the reply until every worker is waiting, or until the driver releases this worker. */
	hold?: "fleet" | "release";
}

/** Mark planted task content. Brackets survive both JSON and the XML escaping of completion notices. */
export const mark = (name: string): string => `[[${name}]]`;
const report = (worker: number): string => `${mark(`REPORT_${worker}`)} synthetic result`;

/** All text a message shows the model, including tool arguments and results. */
export function textOf({ content }: Pick<Message, "content">): string {
	if (typeof content === "string") return content;
	return content
		.map((block) => {
			if (block.type === "tool_use") return JSON.stringify(block.input);
			if (block.type === "tool_result") return textOf({ content: block.content ?? "" });
			return block.text ?? "";
		})
		.join("\n");
}

/**
 * Choose the next reply from the request alone, as a model would. A scripted queue of replies would
 * lose its place on the first extra wake, which is one of the faults under test.
 */
export function decide({ messages, tools = [], system = [] }: ModelRequest, workers: number): Decision {
	const all = messages.map(textOf).join("\n");
	// Only Pi's compaction request has no tools. It has no actor, so only its exact shape is answered.
	if (tools.length === 0) {
		// Pi asks for the history's summary, and apart from it for the start of a turn the cut falls inside.
		// Pi's branch summary shares the system prompt and opening, so the instruction tells them apart.
		const history =
			all.startsWith("<conversation>\n") &&
			/\nThe messages above are (a conversation to summarize|NEW conversation messages)/.test(all);
		const turn = all.startsWith("# Conversation\n") && all.includes("\nThe messages above are earlier context from");
		// Trailing system messages only carry output settings.
		const known =
			textOf({ content: system }).startsWith(SUMMARIZER) &&
			messages.filter(({ role }) => role !== "system").length === 1 &&
			(history || turn);
		if (!known) throw new Error(`Unknown request without tools: ${all.slice(0, 300)}`);
		// Pi joins the two into one summary, so only one of them may carry the mark.
		return history
			? { actor: SUMMARIES.history, text: `${mark("SUMMARY")} Synthetic summary.` }
			: { actor: SUMMARIES["split turn"], text: "Synthetic turn." };
	}
	const last = messages.map((m) => m.role).lastIndexOf("assistant");
	const latest = messages
		.slice(last + 1)
		.map(textOf)
		.join("\n");
	const read = (path: string) => ({
		name: tools.find((tool) => tool.name.toLowerCase() === "read")?.name ?? "read",
		input: { path },
	});
	// A compaction leaves the root only its summary to be known by.
	const compacted = all.includes(mark("SUMMARY"));
	if (all.includes(mark("SCOPE")) || compacted) {
		const actor = "root";
		if (last < 0 && !compacted) {
			const calls = Array.from({ length: workers }, (_, n) => ({
				name: "Agent",
				input: {
					description: `Worker ${n}`,
					name: `worker-${n}`,
					subagent_type: "general-purpose",
					run_in_background: true,
					prompt: `${mark(`BRIEF_${n}`)} Read payload-${n}.txt and report.`,
				},
			}));
			return { actor, calls };
		}
		const tick = /\[\[TICK_(\d+)\]\]/.exec(latest)?.[1];
		if (tick) return { actor, calls: [read(`tick-${tick}.txt`)] };
		const nudge = latest.indexOf(NUDGE);
		if (nudge >= 0) {
			const args = /\{"action":"reconcile"[^}]*\}/.exec(latest.slice(nudge))?.[0];
			if (!args) throw new Error(`No reconcile arguments in the watchdog nudge: ${latest.slice(nudge, nudge + 300)}`);
			const input = { ...JSON.parse(args), result: "external_wait" };
			return { actor, calls: [{ name: "orchestrator_checkpoint", input }] };
		}
		return { actor, text: "Acknowledged.", hold: "fleet" };
	}
	const worker = /\[\[BRIEF_(\d+)\]\]/.exec(all)?.[1];
	if (!worker) throw new Error(`Request from an unknown actor: ${all.slice(0, 300)}`);
	const actor = `worker-${worker}`;
	if (!all.includes(mark(`PAYLOAD_${worker}`))) return { actor, calls: [read(`payload-${worker}.txt`)] };
	return { actor, text: report(Number(worker)), hold: "release" };
}

/** Stream one decision as Anthropic server-sent events. */
function reply(response: ServerResponse, model: string, id: number, { calls, text }: Decision): void {
	const events: { type: string; [key: string]: unknown }[] = [
		{
			type: "message_start",
			message: {
				id: `msg_${id}`,
				type: "message",
				role: "assistant",
				model,
				content: [],
				usage: { input_tokens: 1, output_tokens: 1 },
			},
		},
	];
	const blocks = calls
		? calls.map(({ name, input }, n) => ({
				start: { type: "tool_use", id: `toolu_${id}_${n}`, name, input: {} },
				delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
			}))
		: [{ start: { type: "text", text: "" }, delta: { type: "text_delta", text } }];
	for (const [index, { start, delta }] of blocks.entries())
		events.push(
			{ type: "content_block_start", index, content_block: start },
			{ type: "content_block_delta", index, delta },
			{ type: "content_block_stop", index },
		);
	events.push(
		{
			type: "message_delta",
			delta: { stop_reason: calls ? "tool_use" : "end_turn" },
			usage: { input_tokens: 1, output_tokens: 3 },
		},
		{ type: "message_stop" },
	);
	response.writeHead(200, { "content-type": "text/event-stream" });
	response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
}

/** Render the shipped preset the way an installation does. Runs copy it, so they never share state. */
export function renderPreset(agentDir: string, home: string): void {
	execFileSync("make", ["harness-config", `AGENT_DIR=${agentDir}`], {
		env: { ...isolatedHomeEnv(home), PATH: process.env.PATH },
		stdio: "pipe",
	});
}

/**
 * Run one fleet: launch the workers, take idle turns while they wait, then let each one report.
 *
 * @param preset - Agent directory from `renderPreset`.
 * @returns The requests the harness sent. Rejects when Pi stalls, refuses a prompt or calls anything else.
 */
export async function simulate(
	preset: string,
	{
		workers = 2,
		prefix = "context-sim-",
		timezone = "UTC",
		quiet = false,
		compact = false,
		seed,
	}: SimulationOptions = {},
): Promise<Run> {
	const { dir, remove } = makeOwnedTempDir(prefix);
	const cleanups: (() => unknown)[] = [remove];
	try {
		const root = realpathSync(dir);
		const [agentDir, cwd, home, memory, bin] = ["agent", "work", "home", "memory", "bin"].map((n) => join(root, n)) as [
			string,
			string,
			string,
			string,
			string,
		];
		for (const path of [cwd, home, memory, bin]) mkdirSync(path);
		cpSync(preset, agentDir, { recursive: true });
		// Only git, so optional host tools can't change the active tool set.
		symlinkSync(execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), join(bin, "git"));
		git(cwd, "init", "-q");
		writeFileSync(join(cwd, "AGENTS.md"), `${mark("RULES")} Synthetic project rule.\n`);
		writeFileSync(join(memory, "MEMORY.md"), `${mark("MEMORY")} Synthetic durable fact.\n`);
		for (let n = 0; n < workers; n++)
			writeFileSync(join(cwd, `payload-${n}.txt`), `${mark(`PAYLOAD_${n}`)} ${"lorem ipsum ".repeat(40)}\n`);
		for (let n = 0; n < TICKS; n++)
			writeFileSync(join(cwd, `tick-${n}.txt`), `${mark(`NOTE_${n}`)} synthetic progress\n`);

		const run: Run = { root, workers, requests: [], entries: [], compactions: [] };
		const held = new Map<string, () => void>();
		const reported = new Set<string>();
		const waiters = new Set<() => void>();
		let settled = 0;
		let stderr = "";
		let failure: Error | undefined;
		const wake = () => {
			for (const check of [...waiters]) check();
		};
		const fail = (error: unknown) => {
			failure ??= error instanceof Error ? error : new Error(String(error));
			wake();
		};
		const until = (what: string, ready: () => boolean) =>
			new Promise<void>((done, reject) => {
				const finish = (error?: Error) => {
					clearTimeout(timer);
					waiters.delete(check);
					if (error) reject(new Error(`${error.message}\n${stderr.slice(-2000)}`, { cause: error }));
					else done();
				};
				const check = () => {
					if (failure) finish(failure);
					else if (ready()) finish();
				};
				const timer = setTimeout(() => finish(new Error(`Timed out waiting for ${what}`)), WAIT_MS);
				waiters.add(check);
				check();
			});

		const server = createServer((request, response) => {
			const chunks: Buffer[] = [];
			request.on("data", (chunk: Buffer) => chunks.push(chunk));
			request.on("end", async () => {
				try {
					if (!request.url?.startsWith("/v1/messages")) throw new Error(`Unexpected request: ${request.url}`);
					const body: ModelRequest = JSON.parse(Buffer.concat(chunks).toString("utf8"));
					const decision = decide(body, workers);
					const id = run.requests.push({ actor: decision.actor, body });
					wake();
					// The watchdog also wakes an idle root on a timer. Settling only once the workers wait keeps it out.
					if (decision.hold === "fleet") await until("the workers to wait", () => held.size === workers);
					// A worker that a fault wakes again after its report is answered at once.
					if (decision.hold === "release" && !held.has(decision.actor))
						await new Promise<void>((release) => {
							held.set(decision.actor, release);
							wake();
						});
					reply(response, body.model, id, decision);
				} catch (error) {
					response.writeHead(400).end();
					fail(error);
				}
			});
		});
		cleanups.push(() => {
			server.closeAllConnections();
			server.close();
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({ providers: { anthropic: { baseUrl, apiKey: "synthetic" } } }),
		);
		/** Write the marked open item, which stays, and `items` after it. */
		const scratchpad = (...items: string[]) =>
			writeFileSync(
				join(memory, "SCRATCHPAD.md"),
				[`- [ ] ${mark("OPEN")} synthetic open item`, ...items, ""].join("\n"),
			);
		if (compact) {
			// The default keeps more recent history than this whole session has.
			const path = join(agentDir, "settings.json");
			const settings = JSON.parse(readFileSync(path, "utf8"));
			settings.compaction.keepRecentTokens = KEEP_RECENT;
			writeFileSync(path, JSON.stringify(settings));
			scratchpad("- [ ] synthetic second item");
		}
		seed?.(agentDir);

		const pi = spawn(process.execPath, [CLI, "--mode", "rpc", "--offline", "--approve", "--agent-dir", agentDir], {
			cwd,
			env: {
				...isolatedHomeEnv(home),
				PATH: bin,
				TMPDIR: root,
				TZ: timezone,
				PI_CODING_AGENT_DIR: agentDir,
				PI_SUBAGENTS_CONFIG_DIR: agentDir,
				PI_MEMORY_DIR: memory,
				// The quit summary is a separate one-shot request after the scenario ends.
				PI_MEMORY_EXIT_SUMMARY: "0",
				PI_OFFLINE: "1",
				PI_NO_LOCAL_LLM: "1",
			},
		});
		const exited = once(pi, "exit");
		const exitedEarly = (code: number | null) => fail(new Error(`Pi exited early with ${code}`));
		cleanups.push(async () => {
			pi.off("exit", exitedEarly);
			pi.kill("SIGTERM");
			const force = setTimeout(() => pi.kill("SIGKILL"), KILL_MS);
			if (pi.exitCode === null && pi.signalCode === null) await exited;
			clearTimeout(force);
		});
		pi.on("error", fail);
		pi.on("exit", exitedEarly);
		pi.stderr.setEncoding("utf8").on("data", (text: string) => {
			stderr += text;
		});
		const record = (line: string) => {
			const { type, success, entry, result }: RpcFrame = decodeStockRpcLine(line);
			if (type === "compaction_end") {
				if (!result?.summary) throw new Error(`Compaction failed: ${line}`);
				run.compactions.push({ summary: result.summary, before: run.requests.length });
			}
			if (type === "agent_settled") settled++;
			if (type === "response" && !success) throw new Error(`Pi refused a command: ${line}`);
			if (type !== "entry_appended" || !entry?.customType) return;
			run.entries.push(entry.customType);
			if (entry.customType === "subagents:record" && entry.data?.status === "completed")
				reported.add(entry.data.description);
		};
		let pending = "";
		pi.stdout.setEncoding("utf8").on("data", (text: string) => {
			const lines = (pending + text).split("\n");
			pending = lines.pop() ?? "";
			try {
				for (const line of lines.filter(Boolean)) record(line);
			} catch (error) {
				fail(error);
			}
			wake();
		});
		/** Wait for the root to read `marker`, then for the turn that read it to settle. */
		const absorbed = async (marker: string) => {
			await until(`the root to read ${marker}`, () =>
				run.requests.some(
					({ actor, body }) => actor === "root" && body.messages.some((m) => textOf(m).includes(marker)),
				),
			);
			const before = settled;
			await until(`the root to settle after ${marker}`, () => settled > before);
		};
		const prompt = async (message: string, marker: string) => {
			// Queue behind a turn the harness started by itself instead of failing on it.
			pi.stdin.write(`${JSON.stringify({ type: "prompt", message, streamingBehavior: "followUp" })}\n`);
			await absorbed(marker);
		};
		const idle = async () => {
			if (quiet) await sleep(QUIET_MS);
			if (failure) throw failure;
		};
		await prompt(`/orchestrator ${mark("SCOPE")} synthetic fleet`, mark("SCOPE"));
		// As another session would, so that the block after the compaction differs from the one before.
		if (compact) scratchpad("- [x] synthetic second item", "- [ ] synthetic later item");
		for (let n = 0; n < TICKS; n++) await prompt(mark(`TICK_${n}`), mark(`TICK_${n}`));
		if (compact) {
			pi.stdin.write(`${JSON.stringify({ type: "compact" })}\n`);
			await until("the compaction", () => run.compactions.length > 0);
			const summarized = (actor: string, tick: number) =>
				run.requests.some(
					(r) => r.actor === actor && r.body.messages.some((m) => textOf(m).includes(mark(`TICK_${tick}`))),
				);
			const tooMuch = Object.values(SUMMARIES).some((actor) => summarized(actor, 1));
			if (tooMuch || !summarized(SUMMARIES.history, 0))
				throw new Error(
					`The compaction must summarize TICK_0 and keep TICK_1. ${tooMuch ? "Raise" : "Lower"} KEEP_RECENT, now ${KEEP_RECENT}, because prompt sizes changed.`,
				);
		}
		await idle();
		// One at a time, so the notices keep their order. The harness batches them into one wake.
		for (let n = 0; n < workers; n++) {
			held.get(`worker-${n}`)?.();
			await until(`worker ${n} to finish`, () => reported.has(`Worker ${n}`));
		}
		await absorbed(mark(`REPORT_${workers - 1}`));
		await idle();
		// A copy, because stopping Pi races with any request it still sends.
		return { ...run, requests: [...run.requests], entries: [...run.entries], compactions: [...run.compactions] };
	} finally {
		for (const cleanup of cleanups.reverse()) await cleanup();
	}
}
