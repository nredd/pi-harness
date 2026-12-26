/** Stock Pi in RPC mode with the shipped preset, driven through `/orchestrator` by a loopback model server. */
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate as nextTurn, setTimeout as sleep } from "node:timers/promises";
import { zstdDecompressSync } from "node:zlib";
import { git } from "@nredd/pi-test-lib/git";
import { isolatedHomeEnv } from "@nredd/pi-test-lib/isolated-home";
import { decodeStockRpcLine } from "@nredd/pi-test-lib/stock-rpc";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { FINALIZE_PLAN_PROMPT } from "../../packages/plan-mode/src/finalization-request.ts";
import { formatHistoryImplementationPrompt } from "../../packages/plan-mode/src/fresh-implementation.ts";
import { formatImplementationHandoff } from "../../packages/plan-mode/src/message-transform.ts";
import { LIMIT_SHARE } from "../../packages/session-kit/src/compaction/limit.ts";
import type { ContextReport } from "../../packages/session-kit/src/context/report.ts";
import { BLOCKED_RECHECK_MS, WAKE_MS } from "../../packages/session-kit/src/watchdog/index.ts";
import { type Answer, type Message, type ModelRequest, WIRES, type WireName } from "./context-wires.ts";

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

/** One finished simulation. */
export interface Run {
	root: string;
	workers: number;
	/** The provider format the fleet ran on. */
	wire: WireName;
	/** Whether each worker started an agent of its own, `nested-<n>`. */
	nested: boolean;
	/** Whether the root was in Plan mode while its workers reported. */
	blocked: boolean;
	/** Whether the root went through `planCycle`. */
	planned: boolean;
	/** Whether the run planted `STANDING`, which every compaction has to send again. */
	standing: boolean;
	/** Context tokens above which the root must compact by itself, when the scenario sets a trigger. */
	trigger?: number;
	/**
	 * Every model request in arrival order, attributed to `root`, `worker-<n>`, `nested-<n>` or one of `SUMMARIES`, with the
	 * context tokens it costs at four bytes a token. `answered` is the number of requests that had arrived when the
	 * reply went out.
	 */
	requests: { actor: string; body: ModelRequest; tokens: number; answered?: number }[];
	/**
	 * What `/context --json` said while request `at` was held, with `inspect`: one of the root's, or of a worker's when
	 * asked for that agent.
	 */
	contexts: { at: number; report: ContextReport }[];
	/** Types of the custom entries the root session recorded, which the model may never see. */
	entries: string[];
	/**
	 * Each compaction of the root: Pi's size of the context then, the number of requests that had arrived, and
	 * whether an extension put it in from `turn_end` while the task went on.
	 */
	compactions: { summary: string; tokens: number; before: number; boundary?: boolean }[];
}
/** The parts of an RPC output line that the driver reads. */
interface RpcFrame {
	type?: string;
	id?: string;
	method?: string;
	message?: string;
	title?: string;
	options?: string[];
	success?: boolean;
	entry?: {
		type?: string;
		summary?: string;
		tokensBefore?: number;
		customType?: string;
		data?: { status: string; description: string };
	};
	result?: { summary?: string; tokensBefore?: number };
}
/** What a run may vary. The defaults are the clean two-worker fleet. */
export interface SimulationOptions {
	workers?: number;
	/** The agent type the root starts its workers as, `general-purpose` unless set. */
	workerType?: string;
	/** Have each worker start a `general-purpose` agent of its own, in the background, and report after it. */
	nested?: boolean;
	/** Temp directory prefix, to show that path length doesn't reach the measurements. */
	prefix?: string;
	timezone?: string;
	/** Leave the root idle while the workers run and again after the last report, to catch timer wakes. */
	quiet?: boolean;
	/**
	 * Block the root: put it in Plan mode while the workers report, leave that only after the watchdog's wake timer
	 * has found it there, and wait for the slower re-check to nudge it.
	 */
	blocked?: boolean;
	/** Take the root through Plan mode after its idle turns, while the workers wait. See `planCycle`. */
	planned?: boolean;
	/** Give the root a `/goal` before its idle turns, which it completes at once. */
	goal?: boolean;
	/** Compact the root, as `/compact` does, after its idle turns and while the workers still wait. */
	compact?: boolean;
	/** Characters added to the file that each idle turn reads, by turn. A turn without an entry reads a few. */
	payload?: number[];
	/** Make the root compact by itself. See `AutoCompaction`. */
	auto?: AutoCompaction;
	/** Make the root compact at its model's own limit. See `ModelLimit`. */
	limit?: ModelLimit;
	/**
	 * Plant `STANDING`: the path rule before the run, the memory fact after the first idle turn. On with `auto`
	 * and `limit`.
	 */
	standing?: boolean;
	/** Hold each request of the root and of its workers until `/context --json` has answered for it. */
	inspect?: boolean;
	/** Select this provider model for the root instead of `router/default`. Workers stay routed. */
	direct?: string;
	/** The provider format the fleet runs on, Anthropic's unless set. Only its provider gets credentials. */
	wire?: WireName;
	/** More environment variables for Pi. Its children run in its process and see them too. */
	env?: Record<string, string>;
	/** Change the rendered agent directory before Pi starts. */
	seed?: (agentDir: string) => void;
}
/** A trigger for automatic compaction, set the way an installation would: as a per-model reserve. */
export interface AutoCompaction {
	/** Context tokens above which Pi must compact. */
	trigger: number;
	/** The provider model that serves the root, whose window the reserve is subtracted from. */
	model: string;
	/** The `provider/id` the reserve is filed under. Pi looks it up under the selected model, not the routed one. */
	under: string;
}
/**
 * The limit `session-kit` compacts at, set by the window of the model that serves the root: the limit is 90% of
 * it. Pi's own trigger comes later.
 */
export interface ModelLimit {
	/** Context tokens above which the root must compact. */
	trigger: number;
	/** The provider model that serves the root. */
	model: string;
}
/** Room Pi's own trigger leaves below the window of a `ModelLimit` scenario, well past its limit. */
const LIMIT_RESERVE = 500;
/** The window that puts a model's own limit at `trigger`. */
export const windowFor = (trigger: number): number => Math.ceil(trigger / LIMIT_SHARE);
/** How long Pi gets to read a summary before the reply that follows it. */
const SUMMARY_READ_MS = 250;
/**
 * Context that has to survive every compaction: a path rule, which is sent again when its path is next read, and a
 * memory fact written to disk during the run, which the memory snapshot picks up. Neither is a marker, because a
 * marker may only be sent once.
 */
export const STANDING = { rule: "STANDING-PATH-RULE", memory: "LATER-MEMORY-FACT" };
/** The window every scenario with a trigger gives its model, so the catalog can't move the trigger. */
export const WINDOW = 200_000;
interface Decision extends Answer {
	actor: string;
	/**
	 * Hold the reply until every worker is waiting, until the driver releases this worker, or until the nested
	 * agent's caller has nothing left to do but wait for it.
	 */
	hold?: "fleet" | "release" | "caller";
}

/** Mark planted task content. Brackets survive both JSON and the XML escaping of completion notices. */
export const mark = (name: string): string => `[[${name}]]`;
const report = (worker: number): string => `${mark(`REPORT_${worker}`)} synthetic result`;
/** What the user types after `/orchestrator`. */
export const SCOPE_ARGS = `${mark("SCOPE")} synthetic fleet`;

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
export function decide(
	{ messages, tools = [], system = [] }: ModelRequest,
	workers: number,
	{ workerType = "general-purpose", nested = false }: Pick<SimulationOptions, "workerType" | "nested"> = {},
): Decision {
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
			const calls = Array.from({ length: workers }, (_, n) =>
				start("Worker", n, workerType, `${mark(`BRIEF_${n}`)} Read payload-${n}.txt and report.`),
			);
			return { actor, calls };
		}
		if (latest.includes(mark("GOAL")) && !latest.includes("Goal marked"))
			return { actor, calls: [{ name: "goal_update", input: { status: "complete", evidence: "synthetic" } }] };
		const planning = planReply(latest, read);
		if (planning) return { actor, ...planning };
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
	if (!worker) {
		const inner = /\[\[NEST_(\d+)\]\]/.exec(all)?.[1];
		if (!inner) throw new Error(`Request from an unknown actor: ${all.slice(0, 300)}`);
		const actor = `nested-${inner}`;
		if (!all.includes(mark(`DEEP_${inner}`))) return { actor, calls: [read(`nested-${inner}.txt`)] };
		return { actor, text: `${mark(`DONE_${inner}`)} synthetic result`, hold: "caller" };
	}
	const actor = `worker-${worker}`;
	// Its own call holds the nested agent's brief.
	if (nested && !all.includes(mark(`NEST_${worker}`))) {
		const prompt = `${mark(`NEST_${worker}`)} Read nested-${worker}.txt and report.`;
		return { actor, calls: [start("Nested", Number(worker), "general-purpose", prompt)] };
	}
	if (!all.includes(mark(`PAYLOAD_${worker}`))) return { actor, calls: [read(`payload-${worker}.txt`)] };
	if (nested && !all.includes(mark(`DONE_${worker}`))) return { actor, text: "Waiting." };
	return { actor, text: report(Number(worker)), hold: "release" };
}

/** The plan the root submits, the second time after the first was not approved. */
export const planText = (revision: number): string => `${mark(`PROPOSAL_${revision}`)} synthetic plan`;

/**
 * The root's replies in Plan mode and to what comes out of it: it looks around before it plans, asks before it submits
 * a second plan, and reads a file to carry an approved one out. What was just asked decides, latest first.
 */
function planReply(latest: string, read: (path: string) => { name: string; input: Record<string, unknown> }) {
	const complete = (revision: number) => ({
		calls: [{ name: "plan_mode_complete", input: { plan: planText(revision) } }],
	});
	// The prompt that carries an approved plan out holds the plan, so it's told from the one that asks for it.
	if (latest.includes(mark("BUILT"))) return { text: "Implemented.", hold: "fleet" as const };
	// Both hand-offs: the one that carries the plan, and the one that points at it in the history.
	const handoffs = [formatImplementationHandoff(""), formatHistoryImplementationPrompt()];
	if (handoffs.some((handoff) => latest.includes(handoff))) return { calls: [read("build.txt")] };
	// `/plan finalize`, which lifts the decline gate, asks for the second plan.
	if (latest.includes(FINALIZE_PLAN_PROMPT)) return complete(2);
	if (latest.includes(mark("SURVEY"))) return complete(1);
	if (latest.includes(mark("PLAN"))) return { calls: [read("survey.txt")] };
	if (/\[\[(REVISE|FOLLOW|AGAIN|AFTER)\]\]/.test(latest)) return { text: "Noted.", hold: "fleet" as const };
	return undefined;
}

/** A call that starts an agent in the background. */
const start = (kind: "Worker" | "Nested", n: number, type: string, prompt: string) => ({
	name: "Agent",
	input: {
		description: `${kind} ${n}`,
		name: `${kind.toLowerCase()}-${n}`,
		subagent_type: type,
		run_in_background: true,
		prompt,
	},
});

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
		workerType,
		nested = false,
		prefix = "context-sim-",
		timezone = "UTC",
		quiet = false,
		blocked = false,
		planned = false,
		goal = false,
		compact = false,
		payload = [],
		auto,
		limit,
		standing = auto !== undefined || limit !== undefined,
		inspect = false,
		direct,
		wire: wireName = "anthropic-messages",
		env,
		seed,
	}: SimulationOptions = {},
): Promise<Run> {
	const trigger = auto?.trigger ?? limit?.trigger;
	const window = auto
		? { model: auto.model, contextWindow: WINDOW }
		: limit && { model: limit.model, contextWindow: windowFor(limit.trigger) };
	const { dir, remove } = makeOwnedTempDir(prefix);
	/** Whether the run is set up to compact the root. */
	const compacts = compact || auto !== undefined || limit !== undefined;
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
		// Pi compiles its extensions into `$TMPDIR/jiti`. Each run has a `$TMPDIR` of its own, so without a shared
		// cache it would compile the whole harness again. That took most of the time on Node.
		const compiled = join(tmpdir(), "context-sim-jiti");
		mkdirSync(compiled, { recursive: true });
		symlinkSync(compiled, join(root, "jiti"));
		cpSync(preset, agentDir, { recursive: true });
		// Only git, so optional host tools can't change the active tool set.
		symlinkSync(execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), join(bin, "git"));
		git(cwd, "init", "-q");
		writeFileSync(join(cwd, "AGENTS.md"), `${mark("RULES")} Synthetic project rule.\n`);
		const fact = `${mark("MEMORY")} Synthetic durable fact.\n`;
		writeFileSync(join(memory, "MEMORY.md"), fact);
		for (let n = 0; n < workers; n++)
			for (const [file, name] of [
				["payload", "PAYLOAD"],
				["nested", "DEEP"],
			])
				writeFileSync(join(cwd, `${file}-${n}.txt`), `${mark(`${name}_${n}`)} ${"lorem ipsum ".repeat(40)}\n`);
		const filler = (chars = 0) =>
			Array.from({ length: Math.ceil(chars / 50) }, (_, n) =>
				`line ${String(n).padStart(4, "0")} ${"lorem ipsum ".repeat(4)}`.slice(0, 49),
			).join("\n");
		for (let n = 0; n < TICKS; n++)
			writeFileSync(join(cwd, `tick-${n}.txt`), `${mark(`NOTE_${n}`)} synthetic progress\n${filler(payload[n])}`);

		writeFileSync(join(cwd, "survey.txt"), `${mark("SURVEY")} synthetic finding\n`);
		writeFileSync(join(cwd, "build.txt"), `${mark("BUILT")} synthetic result\n`);
		if (standing) {
			mkdirSync(join(cwd, ".pi", "rules"), { recursive: true });
			writeFileSync(join(cwd, ".pi", "rules", "ticks.md"), `---\npaths: ["tick-*.txt"]\n---\n${STANDING.rule}\n`);
		}
		const run: Run = {
			root,
			workers,
			wire: wireName,
			nested,
			blocked,
			planned,
			standing,
			trigger,
			requests: [],
			contexts: [],
			entries: [],
			compactions: [],
		};
		const held = new Map<string, () => void>();
		/** When each of `run.requests` arrived. */
		const arrivals: number[] = [];
		/** The request that waits for `/context`, and the end of the last wait: an answer doesn't say whose it is. */
		let asking = -1;
		let answered = Promise.resolve();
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

		const wire = WIRES[wireName];
		const server = createServer((request, response) => {
			// Pi's summary request tries Codex's WebSocket whatever the transport setting, then posts.
			if (request.headers.upgrade === "websocket" && request.url?.startsWith(wire.path)) {
				response.writeHead(426).end();
				return;
			}
			const chunks: Buffer[] = [];
			request.on("data", (chunk: Buffer) => chunks.push(chunk));
			request.on("end", async () => {
				try {
					if (!request.url?.startsWith(wire.path)) throw new Error(`Unexpected request: ${request.url}`);
					const received = Buffer.concat(chunks);
					// The Codex format compresses its body.
					const json = request.headers["content-encoding"] === "zstd" ? zstdDecompressSync(received) : received;
					const body = wire.read(JSON.parse(json.toString("utf8")));
					const decision = decide(body, workers, { workerType, nested });
					const tokens = Math.ceil(json.length / 4);
					// Pi prints a compaction before it sends the next request. Take in what already waits on its output,
					// so that the request is counted after it.
					await nextTurn();
					const id = run.requests.push({ actor: decision.actor, body, tokens });
					arrivals.push(performance.now());
					wake();
					const { actor } = decision;
					if (inspect && (actor === "root" || actor.startsWith("worker"))) {
						const target = actor === "root" ? "" : `${actor} `;
						answered = answered.then(async () => {
							asking = id - 1;
							pi.stdin.write(`${JSON.stringify({ type: "prompt", message: `/context ${target}--json` })}\n`);
							await until("/context", () => run.contexts.at(-1)?.at === asking);
						});
						await answered;
					}
					// The summary for a limit is written while the root goes on. Hold the first reply above the limit until
					// that summary is out, so that the turn which this reply ends is the one that puts it in. The cut falls
					// inside a turn here, so Pi asks for two summaries, one after the other.
					if (limit && decision.actor === "root" && tokens > limit.trigger && run.compactions.length === 0) {
						await until("the summaries", () =>
							Object.values(SUMMARIES).every((actor) => run.requests.some((r) => r.actor === actor && r.answered)),
						);
						await sleep(SUMMARY_READ_MS);
					}
					// The watchdog also wakes an idle root on a timer. Settling only once the workers wait keeps it out.
					if (decision.hold === "fleet") await until("the workers to wait", () => held.size === workers);
					if (decision.hold === "caller") {
						const caller = decision.actor.replace("nested", "worker");
						const payloadMark = mark(decision.actor.replace("nested-", "PAYLOAD_"));
						await until(`${caller} to wait`, () =>
							run.requests.some(
								(r) => r.actor === caller && r.body.messages.some((m) => textOf(m).includes(payloadMark)),
							),
						);
					}
					// A worker that a fault wakes again after its report is answered at once.
					if (decision.hold === "release" && !held.has(decision.actor))
						await new Promise<void>((release) => {
							held.set(decision.actor, release);
							wake();
						});
					response.writeHead(200, { "content-type": "text/event-stream" });
					// Real usage follows the length of the run's paths and reaches the completion notice, so only a
					// scenario with a trigger reports it. The rest report the one token they always have.
					response.end(wire.events(body.model, id, trigger ? tokens : 1, decision));
					Object.assign(run.requests[id - 1] as object, { answered: run.requests.length });
					wake();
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
		const provider = {
			baseUrl,
			...wire.credentials,
			...(window && { modelOverrides: { [window.model]: { contextWindow: window.contextWindow } } }),
		};
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { [wire.provider]: provider } }));
		/** Write the marked open item, which stays, and `items` after it. */
		const scratchpad = (...items: string[]) =>
			writeFileSync(
				join(memory, "SCRATCHPAD.md"),
				[`- [ ] ${mark("OPEN")} synthetic open item`, ...items, ""].join("\n"),
			);
		if (compacts || direct || wire.settings) {
			const path = join(agentDir, "settings.json");
			const settings = JSON.parse(readFileSync(path, "utf8"));
			// The default keeps more recent history than this whole session has.
			if (compacts) settings.compaction.keepRecentTokens = KEEP_RECENT;
			if (limit) settings.compaction.reserveTokens = LIMIT_RESERVE;
			if (auto) settings.compaction.modelOverrides = { [auto.under]: { reserveTokens: WINDOW - auto.trigger } };
			if (direct) Object.assign(settings, { defaultProvider: wire.provider, defaultModel: direct });
			Object.assign(settings, wire.settings);
			writeFileSync(path, JSON.stringify(settings));
		}
		if (compacts) scratchpad("- [ ] synthetic second item");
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
				...env,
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
		/** What the user picks each time a plan is ready. */
		const choices = ["Stay in Plan mode", "Implement here"];
		const record = (line: string) => {
			const frame: RpcFrame = decodeStockRpcLine(line);
			const { type, success, entry, result } = frame;
			// Plan mode asks what to do with a plan, and holds the run's end until it's told.
			if (type === "extension_ui_request" && frame.method === "select") {
				const value = frame.title === "Proposed plan ready" ? choices.shift() : frame.options?.[0];
				pi.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: frame.id, value })}\n`);
			}
			if (type === "extension_ui_request" && frame.method === "notify" && frame.message?.startsWith('{"version":'))
				run.contexts.push({ at: asking, report: JSON.parse(frame.message) });
			if (type === "compaction_end" && !result?.summary) throw new Error(`Compaction failed: ${line}`);
			// Pi reports its own compaction with `compaction_end`, and one an extension returns from `turn_end` only
			// as its entry.
			const compacted = type === "compaction_end" ? result : entry?.type === "compaction" ? entry : undefined;
			if (compacted) {
				const { summary = "", tokensBefore = 0 } = compacted;
				const boundary = type !== "compaction_end";
				run.compactions.push({ summary, tokens: tokensBefore, before: run.requests.length, boundary });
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
		/** Run a `/plan` command, which starts no turn, and wait for Plan mode to record the change. */
		const plan = async (command: "start" | "exit") => {
			const changes = () => run.entries.filter((entry) => entry === "plan-mode-state").length;
			const before = changes();
			pi.stdin.write(`${JSON.stringify({ type: "prompt", message: `/plan ${command}` })}\n`);
			await until(`/plan ${command}`, () => changes() > before);
		};
		/**
		 * Plan, don't approve, ask for another look, approve that plan and have it implemented, follow up, then enter
		 * Plan mode once more and leave it again.
		 */
		const planCycle = async () => {
			await plan("start");
			await prompt(mark("PLAN"), mark("PLAN"));
			await prompt(mark("REVISE"), mark("REVISE"));
			await prompt("/plan finalize", mark("BUILT"));
			await prompt(mark("FOLLOW"), mark("FOLLOW"));
			await plan("start");
			await prompt(mark("AGAIN"), mark("AGAIN"));
			await plan("exit");
			await prompt(mark("AFTER"), mark("AFTER"));
		};
		const idle = async () => {
			if (quiet) await sleep(QUIET_MS);
			if (failure) throw failure;
		};
		await prompt(`/orchestrator ${SCOPE_ARGS}`, mark("SCOPE"));
		// As another session would, so that the block after the compaction differs from the one before.
		if (compacts) scratchpad("- [x] synthetic second item", "- [ ] synthetic later item");
		if (goal) await prompt(`/goal ${mark("GOAL")}`, mark("GOAL"));
		for (let n = 0; n < TICKS; n++) {
			await prompt(mark(`TICK_${n}`), mark(`TICK_${n}`));
			// Written behind the memory tools, so only a compaction refreshes the snapshot.
			if (standing && n === 0) writeFileSync(join(memory, "MEMORY.md"), `${fact}${STANDING.memory}\n`);
		}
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
		if (planned) await planCycle();
		if (blocked) await plan("start");
		// One at a time, so the notices keep their order. The harness batches them into one wake.
		for (let n = 0; n < workers; n++) {
			held.get(`worker-${n}`)?.();
			await until(`worker ${n} to finish`, () => reported.has(`Worker ${n}`));
		}
		// The wake timer starts no earlier than this, however long the root takes to read the reports.
		const finished = performance.now();
		await absorbed(mark(`REPORT_${workers - 1}`));
		if (blocked) {
			await sleep(QUIET_MS);
			const [sent, before] = [run.requests.length, settled];
			await plan("exit");
			await until("the watchdog's re-check", () => settled > before && run.requests.length > sent);
			// A nudge this soon would mean that the wake timer never found the root blocked.
			if ((arrivals[sent] as number) - finished < BLOCKED_RECHECK_MS)
				throw new Error("The nudge didn't come from the watchdog's slow re-check");
			await sleep(QUIET_MS);
		}
		await idle();
		// A copy, because stopping Pi races with any request it still sends.
		return {
			...run,
			requests: [...run.requests],
			contexts: [...run.contexts],
			entries: [...run.entries],
			compactions: [...run.compactions],
		};
	} finally {
		for (const cleanup of cleanups.reverse()) await cleanup();
	}
}
