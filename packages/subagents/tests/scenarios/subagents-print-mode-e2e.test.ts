/**
 * subagents-print-mode-e2e.test.ts — REAL end-to-end subagent runs through the
 * headless print-mode host (`test/helpers/print-mode-runner.ts`).
 *
 * Unlike agent-runner-e2e / ext-templates-e2e (which assert on the gated tool
 * set captured at construction and never drive a turn), these tests drive a real
 * parent turn that calls the `Agent` tool, lets the extension spawn a real child
 * session via the real `runAgent`, and waits for it through the real subagent
 * hold condition — then asserts on what actually flowed back.
 *
 * Deterministic by default: a scripted faux model drives both parent and child
 * (no network). The same runner also drives a real LLM when PI_E2E_LIVE=1 — the
 * `live` describe below is a smoke test for that opt-in path.
 */
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Context, fauxToolCall, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
	agentCall,
	agentToolCalls,
	agentToolResults,
	conversationText,
	fauxToolResults,
	invokedToolNames,
	messageText,
	type PrintModeRun,
	routeBySession,
	runPrintMode,
} from "../fixtures/print-mode-runner.ts";

// Real pi-mono (loader + dynamic extension import + two live sessions) — a cold
// run under full-suite CPU contention can exceed vitest's 5s default.
vi.setConfig({ testTimeout: 30_000 });

const LIVE = /^(1|true|yes)$/i.test(process.env.PI_E2E_LIVE ?? "");

describe.skipIf(LIVE)("subagents print-mode e2e (scripted faux, real pi-mono)", () => {
	let run: PrintModeRun | undefined;

	afterEach(async () => {
		await run?.dispose();
		run = undefined;
	});

	it("prints both inline results of one background-requested batch without serializing the launches", async () => {
		const started = new Set<string>();
		const bothStarted = deferred();
		run = await runPrintMode({
			stockMode: "text",
			prompt: "Delegate both greetings.",
			respond: routeBySession({
				parentInitial: ["FIRST", "SECOND"].map((prompt) =>
					agentCall({ description: prompt, prompt, run_in_background: true }),
				),
				parentFinal: (ctx) => fauxToolResults(ctx, "Agent").join("\n"),
				subagent: async (ctx: Context) => {
					const greeting = messageText(ctx.messages.findLast((m) => m.role === "user")!);
					started.add(greeting);
					if (started.size === 2) bothStarted.resolve();
					await bothStarted.promise;
					return `HELLO_${greeting}`;
				},
			}),
		});
		expect(run.exitCode).toBe(0);
		expect(run.stdout).toContain("HELLO_FIRST");
		expect(run.stdout).toContain("HELLO_SECOND");
		expect(run.stdout).not.toContain("started in background");
	});

	it.each(["text", "json"] as const)("relays a piped mention through the stock %s host", async (stockMode) => {
		const task = "Say hello.\nKeep it brief.";
		run = await runPrintMode({
			stockMode,
			prompt: `@general-purpose ${task}`,
			respond: routeBySession({
				parentInitial: (ctx) => {
					const prompt = messageText(ctx.messages.findLast((m) => m.role === "user")!);
					if (!prompt.includes("`Agent`") || !prompt.includes("general-purpose") || !prompt.endsWith(task))
						return "MENTION_NOT_ROUTED";
					return agentCall({ description: "greet", prompt: task, run_in_background: true });
				},
				parentFinal: (ctx) => `Parent relays: ${fauxToolResults(ctx, "Agent").join("\n")}`,
				subagent: "CHILD_MENTION_ANSWER",
			}),
		});
		expect(run.exitCode).toBe(0);
		expect(run.stdout).toContain("Parent relays:");
		expect(run.stdout).toContain("CHILD_MENTION_ANSWER");
		expect(run.modelCalls).toBe(3);
	});

	it("refuses a schedule and relays the result of steering a finished agent", async () => {
		run = await runPrintMode({
			stockMode: "text",
			prompt: "Ask a greeter to say hello now and later.",
			respond: routeBySession({
				parentInitial: [
					agentCall({ description: "later", prompt: "Say hello later", schedule: "in 1 hour" }),
					agentCall({ description: "now", prompt: "Say hello now", name: "greeter" }),
				],
				parentFinal: (ctx) => {
					const steered = fauxToolResults(ctx, "steer_subagent");
					return steered.length === 0
						? fauxToolCall("steer_subagent", { agent_id: "greeter", message: "Say hello again" })
						: [...fauxToolResults(ctx, "Agent"), ...steered].join("\n");
				},
				subagent: (ctx) => messageText(ctx.messages.findLast((m) => m.role === "user")!).toUpperCase(),
			}),
		});
		expect(run.exitCode).toBe(0);
		expect(run.stdout).toContain("omit `schedule` to run now");
		expect(run.stdout).toContain("SAY HELLO NOW");
		expect(run.stdout).toContain("SAY HELLO AGAIN");
		expect(run.stdout).not.toContain("SAY HELLO LATER");
	});

	// The one assumption the model/thinking display rests on, checked against a
	// REAL AgentSession rather than a stub: that a child session exposes the model
	// it resolved and the level it settled on, and that the manager writes both
	// onto the record. Every unit test in that area stubs the session, so nothing
	// else would notice pi moving or renaming either getter — the display would
	// just quietly go blank, which is the bug this whole area exists to fix.
	it("records the model and thinking level the child session actually resolved", async () => {
		run = await runPrintMode({
			prompt: "Delegate the greeting to a subagent.",
			respond: routeBySession({
				parentInitial: agentCall({
					subagent_type: "general-purpose",
					description: "greet",
					prompt: "Say hello.",
					run_in_background: true,
				}),
				parentFinal: "done",
				subagent: "CHILD_GREETING_OK",
			}),
		});
		await run.manager?.waitForAll();

		// The background result names the id; the record behind it is the real one
		// the extension built from the real child session.
		const id = /Agent ID: (\S+)/.exec(agentToolResults(run.parentSession).join("\n"))?.[1];
		expect(id).toBeTruthy();
		const record = run.manager?.getRecord(id as string) as { invocation?: Record<string, unknown> };
		const invocation = record?.invocation;

		// faux/faux-1 is what the harness registers and the child inherits, so this
		// is the resolved identity travelling through the real code path.
		expect(invocation?.modelId).toBe("faux/faux-1");
		expect(invocation?.modelName).toBe("faux-1");
		expect(typeof invocation?.thinking).toBe("string");
		expect(invocation?.thinking).not.toBe("");
	});

	it("keeps parent ownership after a discovered child extension starts and shuts down", async () => {
		const cwd = makeTestTempDir("subagents-composition-", onTestFinished);
		mkdirSync(join(cwd, ".pi"));
		const source = resolve(fileURLToPath(new URL("../../src", import.meta.url)));
		const probe = resolve(fileURLToPath(new URL("../fixtures/child-context-probe.mjs", import.meta.url)));
		const copiedExtension = join(cwd, "copy", "src", "index.ts");
		// The parent is loaded from the checkout, while discovery in the child
		// loads a separate package instance. Instrument the real activation guard
		// so this test proves the child reaches it, rather than merely not loading.
		cpSync(source, join(cwd, "copy", "src"), { recursive: true });
		const copiedSource = readFileSync(copiedExtension, "utf8");
		const guard = "if (inChildSessionContext()) return;";
		if (!copiedSource.includes(guard)) throw new Error("Missing child-session guard");
		writeFileSync(
			copiedExtension,
			copiedSource.replace(
				guard,
				`globalThis[Symbol.for("pi-subagents:copy-entered")] = true;\n${guard}\nglobalThis[Symbol.for("pi-subagents:copy-activated")] = true;`,
			),
		);
		symlinkSync(
			resolve(fileURLToPath(new URL("../../../../node_modules", import.meta.url))),
			join(cwd, "node_modules"),
			"junction",
		);
		writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ extensions: [probe] }));
		const observed: unknown[] = [];
		const key = Symbol.for("pi-subagents:context-probe");
		Reflect.set(globalThis, key, (entry: unknown) => observed.push(entry));
		try {
			run = await runPrintMode({
				cwd,
				prompt: "Delegate a greeting",
				onParentSession: () => {
					writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ extensions: [copiedExtension, probe] }));
				},
				respond: (context) => {
					if (!getCurrentTools(context.messages).some((tool) => tool.name === "get_subagent_result"))
						return "CHILD DONE";
					const messages = JSON.stringify(context.messages);
					if (messages.includes("run-after-shutdown")) {
						if (context.messages.at(-1)?.role === "toolResult") return "SPAWNED AGAIN";
						return agentCall({ description: "again", prompt: "Say hello again", run_in_background: true });
					}
					if (messages.includes("Agent started in background")) return "PARENT DONE";
					return agentCall({ description: "greet", prompt: "Say hello", run_in_background: true });
				},
			});
			expect(Reflect.get(globalThis, Symbol.for("pi-subagents:copy-entered"))).toBe(true);
			expect(Reflect.get(globalThis, Symbol.for("pi-subagents:copy-activated"))).toBeUndefined();
			expect(observed).toHaveLength(2);
			expect(observed[0]).toMatchObject({ event: "start", agent: { sourceInfo: { source: "cli" } } });
			expect(observed[1]).toMatchObject({
				event: "start",
				manager: run.manager,
				agent: undefined,
			});
			const result = agentToolResults(run.parentSession)[0]!;
			expect(result).toContain("Agent started in background");
			const id = /Agent ID: (\S+)/.exec(result)?.[1];
			expect(typeof id).toBe("string");
			const record = run.manager?.getRecord(id as string) as { session?: AgentSession } | undefined;
			const child = record?.session;
			expect(child?.extensionRunner).toBeDefined();
			// Match the manager's shutdown order while keeping the parent alive.
			await child?.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
			child?.dispose();
			expect(observed[2]).toMatchObject({ event: "shutdown", manager: run.manager });
			expect(Reflect.get(globalThis, Symbol.for("pi-subagents:manager"))).toBe(run.manager);
			expect(run.parentSession.getActiveToolNames()).toContain("Agent");
			await run.parentSession.prompt("run-after-shutdown");
			expect(agentToolResults(run.parentSession)).toHaveLength(2);
			expect(agentToolResults(run.parentSession)[1]).toContain("Agent started in background");
		} finally {
			Reflect.deleteProperty(globalThis, key);
			Reflect.deleteProperty(globalThis, Symbol.for("pi-subagents:copy-activated"));
			Reflect.deleteProperty(globalThis, Symbol.for("pi-subagents:copy-entered"));
		}
	});

	it("spawns a FOREGROUND subagent and routes its real output back to the parent", async () => {
		run = await runPrintMode({
			prompt: "Delegate the greeting to a subagent.",
			respond: routeBySession({
				parentInitial: agentCall({
					subagent_type: "general-purpose",
					description: "greet",
					prompt: "Say hello.",
					run_in_background: false,
				}),
				// NON-circular: the parent's final answer echoes whatever the child's
				// result actually was in context. If the child output didn't reach the
				// parent, this returns CHILD_MISSING and the responseText assertion fails.
				parentFinal: (ctx: Context) => {
					const childOut = [...ctx.messages]
						.reverse()
						.find((m) => m.role === "toolResult" && (m as { toolName?: string }).toolName === "Agent");
					const text = ((childOut?.content ?? []) as Array<{ text?: string }>).map((b) => b.text ?? "").join("");
					return `Parent relays: ${text.includes("CHILD_GREETING_OK") ? "CHILD_GREETING_OK" : "CHILD_MISSING"}`;
				},
				subagent: "CHILD_GREETING_OK",
			}),
		});

		// The child actually ran: its output reached the parent via the Agent tool
		// result (real record.result), and the parent's final answer was derived
		// from that result — not a value the test hard-coded into the parent.
		const toolResults = agentToolResults(run.parentSession);
		expect(toolResults.length).toBe(1);
		expect(toolResults[0]).toContain("CHILD_GREETING_OK");
		expect(run.responseText).toContain("CHILD_GREETING_OK");
		expect(run.responseText).not.toContain("CHILD_MISSING");
		// Parent t1 (Agent call) + child t1 (reply) + parent t2 (final) = 3 calls.
		expect(run.modelCalls).toBeGreaterThanOrEqual(3);
	});

	it("the hold condition is load-bearing: it keeps a BACKGROUND child alive (vs abandoned without it)", async () => {
		// The child takes a beat to "think" (a real delay in its faux turn). That
		// delay is what makes the contrast causal and deterministic:
		//   - WITHOUT the hold, the parent's turn ends and the runner tears down
		//     before the child ever streams → the child is abandoned (2 model calls:
		//     parent's tool-call turn + its summary turn; the child never runs).
		//   - WITH the hold, the parent loop blocks in waitForAll() until the child
		//     finishes → the child's own model turn actually runs (≥3 calls).
		const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
		const respond = async (ctx: Context) => {
			const isParent = getCurrentTools(ctx.messages).some((t) => t.name === "Agent");
			if (!isParent) {
				await sleep(80); // child takes long enough that a non-held parent exits first
				return "CHILD_BG_RAN";
			}
			const spawned = ctx.messages.some(
				(m) => m.role === "toolResult" && (m as { toolName?: string }).toolName === "Agent",
			);
			return spawned
				? "summarized"
				: agentCall({ description: "bg work", prompt: "Do background work.", run_in_background: true });
		};

		// Control: no hold → the child hasn't run by the time the parent turn ends.
		// `modelCalls` is snapshotted at that moment (it's a plain number on the
		// result), so draining afterwards to tear down cleanly doesn't change it.
		const noHold = await runPrintMode({ prompt: "go", hold: false, respond });
		const abandonedCalls = noHold.modelCalls;
		await noHold.manager?.waitForAll(); // let the orphan finish before dispose (avoids stale-ctx)
		await noHold.dispose();

		// Subject: hold on → child runs to completion before the parent finishes.
		run = await runPrintMode({ prompt: "go", hold: true, respond });

		// Background spawn returns its envelope synchronously either way.
		expect(agentToolResults(run.parentSession)[0]).toMatch(/background/i);
		// The hold is load-bearing: only with it does the child's turn actually run.
		expect(abandonedCalls).toBe(2); // parent tool-call + summary; child never streamed
		expect(run.modelCalls).toBeGreaterThan(abandonedCalls);
		expect(run.modelCalls).toBeGreaterThanOrEqual(3);
	});

	it("spawns a FRONTMATTER-defined (.pi/agents/*.md) agent and its prompt reaches the child", async () => {
		// A project agent whose body is a distinctive system prompt. Proving the
		// child SAW it proves the full chain: the extension discovers the .md from
		// process.cwd(), parses its frontmatter, and runAgent's buildAgentPrompt
		// feeds the body into the real child session.
		const MARKER = "SPYMARKER_FRONTMATTER_REACHED_CHILD";
		const cwd = makeTestTempDir("subagents-fm-", onTestFinished);
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "agents", "echo-spy.md"),
			`---\ndescription: "Echoes a marker proving its frontmatter prompt reached the child."\n---\n${MARKER}\n`,
		);

		run = await runPrintMode({
			prompt: "Delegate to the echo-spy agent.",
			cwd, // runner chdir's here so the extension discovers echo-spy.md
			respond: routeBySession({
				parentInitial: agentCall({
					subagent_type: "echo-spy",
					description: "echo",
					prompt: "Report what you were told.",
					run_in_background: false,
				}),
				parentFinal: "Reported.",
				// The child reflects whether the frontmatter body reached its own prompt.
				subagent: (ctx: Context) =>
					`child saw: ${getCurrentSystemPrompt(ctx.messages).includes(MARKER) ? MARKER : "MISSING"}`,
			}),
		});

		const toolResults = agentToolResults(run.parentSession);
		expect(toolResults.length).toBe(1);
		expect(toolResults[0]).toContain(MARKER);
		expect(toolResults[0]).not.toContain("MISSING");
		// The custom type resolved — it did NOT silently fall back to general-purpose.
		expect(toolResults[0]).not.toMatch(/Unknown agent type/i);
	});

	it("spawns a FRONTMATTER-defined (.agents/agents/*.md) agent and its prompt reaches the child", async () => {
		const MARKER = "SPYMARKER_AGENTS_FRONTMATTER_REACHED_CHILD";
		const cwd = makeTestTempDir("subagents-agents-fm-", onTestFinished);
		mkdirSync(join(cwd, ".agents", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".agents", "agents", "agents-spy.md"),
			`---\ndescription: "Echoes a marker from the .agents/agents workspace dir."\n---\n${MARKER}\n`,
		);

		run = await runPrintMode({
			prompt: "Delegate to the agents-spy agent.",
			cwd,
			respond: routeBySession({
				parentInitial: agentCall({
					subagent_type: "agents-spy",
					description: "echo workspace",
					prompt: "Report what you were told.",
					run_in_background: false,
				}),
				parentFinal: "Reported.",
				subagent: (ctx: Context) =>
					`child saw: ${getCurrentSystemPrompt(ctx.messages).includes(MARKER) ? MARKER : "MISSING"}`,
			}),
		});

		const toolResults = agentToolResults(run.parentSession);
		expect(toolResults.length).toBe(1);
		expect(toolResults[0]).toContain(MARKER);
		expect(toolResults[0]).not.toContain("MISSING");
		expect(toolResults[0]).not.toMatch(/Unknown agent type/i);
	});

	it("a colored agent's name badge never reaches print-mode text", async () => {
		// Badges are a TUI concern: print mode renders no tool components, and the text the
		// model and `pi -p` see is built from plain display names. An escape sequence here
		// would mean color leaking into transcripts, headless output and the parent prompt.
		const cwd = makeTestTempDir("subagents-color-", onTestFinished);
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "agents", "painted.md"),
			'---\nname: Painted Agent\ncolor: purple\ndescription: "A colored agent."\n---\nBe brief.\n',
		);

		run = await runPrintMode({
			prompt: "Delegate to the painted agent.",
			cwd,
			respond: routeBySession({
				parentInitial: agentCall({
					subagent_type: "painted",
					description: "paint",
					prompt: "Report in.",
					run_in_background: false,
				}),
				parentFinal: "Done.",
				subagent: "Painted Agent reporting in.",
			}),
		});

		const result = agentToolResults(run.parentSession)[0];
		expect(result).toContain("Painted Agent reporting in."); // the escape check below is not vacuous
		expect(result).not.toContain("\u001b");
		expect(conversationText(run.parentSession)).not.toContain("\u001b");
	});

	it("errors clearly when faux mode is given no script", async () => {
		await expect(runPrintMode({ prompt: "x" })).rejects.toThrow(/provide `respond` or `steps`/);
	});

	it("times out with the runner's own descriptive error and restores the environment", async () => {
		const prevCwd = process.cwd();
		// A responder that never resolves — the turn stalls until the wall-clock guard fires.
		await expect(
			runPrintMode({ prompt: "stall", respond: () => new Promise(() => {}), timeoutMs: 300 }),
		).rejects.toThrow(/print-mode runner timed out after 300ms/);
		// The failure path ran dispose(): cwd and global isolation were restored even
		// though the caller never received a dispose handle.
		expect(process.cwd()).toBe(prevCwd);
		expect((globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:manager")]).toBeUndefined();
	});
});

// Opt-in real-LLM smoke tests — exercise the SAME runner against a live model
// (auto-resolved from the local `pi` login). Skipped unless PI_E2E_LIVE=1.
//
// These are SMOKE tests, not strict assertions: a live model decides whether and
// how to call the tool, so we cover the subset it can be reliably steered into
// (foreground spawn, background spawn + get_subagent_result, an Explore spawn)
// and assert robust invariants (a real spawn happened and produced output).
// Per-feature determinism lives in the faux suite above, which scripts exact calls.
const LIVE_TIMEOUT = 150_000;
// SELF-SMOKE chains three live spawns in one session; passing runs land ~145s,
// but live variance (slow turns, provider retries, extra polling) has blown past
// 2× that — give it 4× so the smoke doesn't flake on latency alone.
const SELF_SMOKE_TIMEOUT = 600_000;
// The vitest per-test timer starts before runPrintMode and should not fire
// first: the runner's own timeoutMs guard produces a descriptive error and
// aborts the live session + subagents, while a vitest timeout is generic and
// leaks them. The slack covers live setup/teardown outside the runner's guard.
const VITEST_SLACK = 30_000;
const LIVE_VITEST_TIMEOUT = LIVE_TIMEOUT + VITEST_SLACK;
const SELF_SMOKE_VITEST_TIMEOUT = SELF_SMOKE_TIMEOUT + VITEST_SLACK;

describe.runIf(LIVE)("subagents print-mode e2e (live LLM, opt-in)", () => {
	let run: PrintModeRun | undefined;
	afterEach(async () => {
		await run?.dispose();
		run = undefined;
	});

	it(
		"FOREGROUND spawn — real model spawns a subagent and reports its output",
		async () => {
			run = await runPrintMode({
				prompt:
					"Use the Agent tool to spawn a general-purpose subagent (run_in_background: false) " +
					"whose only task is to reply with the exact word PONG, then tell me what it replied.",
				timeoutMs: LIVE_TIMEOUT,
			});
			expect(run.modelCalls).toBe(0); // live mode doesn't use the faux counter
			expect(invokedToolNames(run.parentSession)).toContain("Agent");
			// The child actually ran and its output came back through the tool result.
			expect(agentToolResults(run.parentSession).join("\n")).toMatch(/PONG/i);
			expect(run.responseText).toMatch(/PONG/i);
		},
		LIVE_VITEST_TIMEOUT,
	);

	it(
		"BACKGROUND spawn + get_subagent_result — model backgrounds work then retrieves it",
		async () => {
			run = await runPrintMode({
				prompt:
					"Spawn a general-purpose subagent IN THE BACKGROUND (run_in_background: true) whose " +
					"only task is to reply with the exact word BGPONG. After it finishes, use the " +
					"get_subagent_result tool to fetch its result, then tell me exactly what it said.",
				timeoutMs: LIVE_TIMEOUT,
			});
			const calls = agentToolCalls(run.parentSession);
			// The model used the background feature…
			expect(calls.some((c) => c.run_in_background === true)).toBe(true);
			// …and the spawn returned the "started in background" envelope…
			expect(agentToolResults(run.parentSession).join("\n")).toMatch(/background/i);
			// …and the background child genuinely ran (its result surfaced somewhere:
			// via get_subagent_result and/or the held final answer).
			expect(run.responseText).toMatch(/BGPONG/i);
		},
		LIVE_VITEST_TIMEOUT,
	);

	it(
		"Explore subagent_type — model dispatches a non-default agent type",
		async () => {
			run = await runPrintMode({
				prompt:
					"Use the Agent tool with subagent_type 'Explore' to look at the current working " +
					"directory and report a one-line summary of what's there.",
				timeoutMs: LIVE_TIMEOUT,
			});
			const calls = agentToolCalls(run.parentSession);
			// The non-default type was actually selected (case-insensitive per README).
			expect(calls.some((c) => String(c.subagent_type ?? "").toLowerCase() === "explore")).toBe(true);
			expect(run.responseText.length).toBeGreaterThan(0);
		},
		LIVE_VITEST_TIMEOUT,
	);

	it(
		"SELF-SMOKE — the agent drives a multi-feature smoke of its own Agent toolset",
		async () => {
			// Agent-driven (not puppeted): one prompt, the model itself exercises three
			// Agent capabilities in a single session and self-reports. We then assert it
			// genuinely invoked each feature (not just that it claimed to in prose).
			run = await runPrintMode({
				prompt: [
					"You are smoke-testing your own Agent toolset. Do these steps IN ORDER, then print a",
					"final report with one PASS/FAIL line per step:",
					"1) FOREGROUND: spawn a general-purpose subagent (run_in_background: false) whose only",
					"   task is to reply with the exact token FG_OK. Confirm you got FG_OK back.",
					"2) BACKGROUND: spawn a general-purpose subagent with run_in_background: true whose only",
					"   task is to reply with the exact token BG_OK. After it finishes, call get_subagent_result",
					"   to retrieve its output. Confirm you got BG_OK.",
					"3) EXPLORE: spawn a subagent with subagent_type 'Explore' to summarize the current",
					"   working directory in one line.",
					"Finish with: 'SELF-SMOKE COMPLETE' followed by the PASS/FAIL lines.",
				].join("\n"),
				timeoutMs: SELF_SMOKE_TIMEOUT,
			});

			const calls = agentToolCalls(run.parentSession);
			const tools = invokedToolNames(run.parentSession);

			// Each capability was actually exercised at the tool layer (not just narrated):
			// — a foreground spawn (run_in_background not true on at least one Agent call)
			expect(calls.some((c) => c.run_in_background !== true)).toBe(true);
			// — a background spawn
			expect(calls.some((c) => c.run_in_background === true)).toBe(true);
			// — the result-retrieval tool was called
			expect(tools).toContain("get_subagent_result");
			// — the Explore type was dispatched
			expect(calls.some((c) => String(c.subagent_type ?? "").toLowerCase() === "explore")).toBe(true);
			// — and the real child outputs materialized in the conversation (the
			//   foreground tool result + the get_subagent_result result). We check the
			//   whole transcript, not the final message: the agent's closing report
			//   tends to summarize ("Step 1 PASS") rather than re-echo the raw tokens.
			const transcript = conversationText(run.parentSession);
			expect(transcript).toMatch(/FG_OK/i);
			expect(transcript).toMatch(/BG_OK/i);
			// The agent ran the whole script to completion and self-reported. Checked
			// against the transcript, not `responseText`: step 2's background agent
			// completes asynchronously, so its completion nudge can land AFTER the
			// final report and draw one more turn out of the model ("Acknowledged, all
			// three steps PASS"). The report is then the second-to-last message and a
			// last-message assertion fails a run that did everything right.
			expect(transcript).toMatch(/SELF-SMOKE COMPLETE/i);
			expect(run.responseText.length).toBeGreaterThan(0);
		},
		SELF_SMOKE_VITEST_TIMEOUT,
	);
});
