/** The watchdog composed with real child sessions and their completion notices, on one fake clock. */
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DefaultResourceLoader, type ExtensionAPI, SettingsManager } from "@earendil-works/pi-coding-agent";
import { toolCalls } from "@nredd/pi-test-lib/faux";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	getMessageText,
	type Harness,
} from "@nredd/pi-test-lib/harness";
import { afterEach, describe, expect, it } from "vitest";
import type { NotificationDetails } from "../../../subagents/src/types.ts";
import { renderNotification } from "../../../subagents/src/ui/notification-view.ts";
import type { Feature } from "../../src/config.ts";
import { advanceQuietly, goalStates, spoken, tick } from "../fixtures/session.ts";
import { advance, reconcileTurn } from "../fixtures/watchdog.ts";
import { deferred, GoalStack } from "./goal-support.ts";

const HOUR = 3_600_000;
const NOTICE = "subagent-notification";
const NUDGE = "session-kit:orchestrator-watchdog";

/** One assistant message of real background Agent requests; each name is also the child's prompt, which picks its gate. */
function spawn(...names: string[]) {
	return toolCalls(
		...names.map((name) => ({
			name: "Agent",
			args: {
				subagent_type: "general-purpose",
				description: name,
				prompt: name,
				model: "kid/child",
				run_in_background: true,
			},
		})),
	);
}

describe("orchestrator watchdog with real subagents", () => {
	let stack: GoalStack;
	let events: ExtensionAPI["events"];
	const gates = new Map<string, ReturnType<typeof deferred<void>>>();
	const entered = new Map<string, ReturnType<typeof deferred<void>>>();
	/** Agent ids by description, from the real `subagents:created` events. */
	const ids = new Map<string, string>();
	afterEach(async () => {
		for (const gate of gates.values()) gate.resolve();
		gates.clear();
		entered.clear();
		ids.clear();
		await stack?.cleanup();
	});

	/** One provider serves every child: each request is held on the gate its prompt names. */
	const child: FauxResponseFactory = async (ctx, options) => {
		const name = ctx.messages.map((message) => getMessageText(message)).find((text) => gates.has(text));
		if (!name) throw new Error("Unknown child prompt");
		entered.get(name)?.resolve();
		// A stopped child's request ends with its abort signal, as a real provider stream does.
		options?.signal?.addEventListener("abort", () => gates.get(name)?.resolve());
		await gates.get(name)?.promise;
		return fauxAssistantMessage(`${name} result`);
	};

	/** The real prompt template, subagents, router and kit; `children` are the gated child prompts. */
	async function start(children: string[] = [], features: Feature[] = ["watchdog"], mode: "rpc" | "print" = "rpc") {
		stack = await GoalStack.create();
		const agentDir = join(stack.home.root, "agent");
		mkdirSync(join(agentDir, "prompts"), { recursive: true });
		copyFileSync(
			new URL("../../../preset/prompts/orchestrator.md", import.meta.url),
			join(agentDir, "prompts", "orchestrator.md"),
		);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ enabledModels: ["kid/child"], packages: [] }));
		const [kid] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
		if (!kid) throw new Error("Missing physical child provider");
		for (const name of children) {
			gates.set(name, deferred<void>());
			entered.set(name, deferred<void>());
		}
		kid.setResponses(children.map(() => child));
		const loader = new DefaultResourceLoader({
			cwd: stack.home.root,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			noExtensions: true,
			noSkills: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [
				await stack.subagents(),
				stack.router([{ provider: "kid", id: "child" }]),
				stack.kit(...features),
				(pi) => {
					events = pi.events;
					pi.events.on("subagents:created", (event) => {
						const { id, description } = event as { id: string; description: string };
						ids.set(description, id);
					});
				},
			],
		});
		await loader.reload();
		return stack.start([], { useModelRuntimeStream: true, mode, resourceLoader: loader });
	}

	/** Start a user turn whose provider stream ends only when aborted; `after` is queued behind it. */
	function heldTurn(h: Harness, text: string, after: Parameters<Harness["setResponses"]>[0] = []) {
		const streaming = deferred<void>();
		h.setResponses([
			async (_ctx, options) => {
				streaming.resolve();
				await new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve()));
				return fauxAssistantMessage("interrupted answer");
			},
			...after,
		]);
		const run = h.session.prompt(text);
		return {
			streaming: streaming.promise,
			/** Abort as Escape does, and wait for the run to end. */
			abort: async () => {
				await h.session.abort();
				await run;
			},
		};
	}

	/** Abort a user turn mid-stream. */
	async function abortTurn(h: Harness, text: string): Promise<void> {
		const turn = heldTurn(h, text);
		await turn.streaming;
		await turn.abort();
	}

	/** The watchdog's own status line, read through its command. */
	async function status(h: Harness): Promise<string | undefined> {
		await h.session.prompt("/orchestrator-watchdog");
		return stack.notifications.at(-1);
	}

	/** Resolve when the child described `name` publishes its terminal event. */
	function settled(name: string): Promise<void> {
		const done = deferred<void>();
		for (const kind of ["subagents:completed", "subagents:failed"])
			events.on(kind, (event) => {
				if ((event as { description?: string }).description === name) done.resolve();
			});
		return done.promise;
	}

	/** Parent runs that settled: a nudge continuing a run at its own yield is not another one. */
	const runs = (h: Harness) => h.eventsOfType("agent_settled").length;
	/** The id the real `subagents:created` event gave the child described `name`. */
	function idOf(name: string): string {
		const id = ids.get(name);
		if (!id) throw new Error(`Child '${name}' was not created`);
		return id;
	}
	const kinds = (h: Harness) =>
		h.sessionManager.getBranch().flatMap((entry) => (entry.type === "custom_message" ? [entry.customType] : []));

	it("reports a child the user stopped as stopped, not failed, on the failed channel", async () => {
		const failed: { status?: string }[] = [];
		const h = await start(["one", "two"]);
		events.on("subagents:failed", (event) => failed.push(event as { status?: string }));
		h.setResponses([
			spawn("one", "two"),
			...reconcileTurn("external_wait"),
			fauxAssistantMessage("dispatched"),
			fauxAssistantMessage("read the wave"),
			...reconcileTurn("external_wait"),
			fauxAssistantMessage("reconciled"),
		]);
		await h.session.prompt("/orchestrator run the wave");
		await Promise.all([entered.get("one")?.promise, entered.get("two")?.promise]);
		const stopped = settled("two");
		// The stop a viewer's `x` makes: no `stop_subagent` call, so the record is a human stop.
		events.emit("subagents:rpc:stop", { requestId: "stop-two", agentId: idOf("two") });
		await stopped;
		expect(failed).toEqual([expect.objectContaining({ description: "two", status: "stopped" })]);
		const finished = settled("one");
		gates.get("one")?.resolve();
		await finished;
		await tick(h, stack.clock, 200);
		const notice = h.sessionManager
			.getBranch()
			.flatMap((entry) => (entry.type === "custom_message" && entry.customType === NOTICE ? [entry] : []))
			.at(-1);
		const details = notice?.details as NotificationDetails;
		expect([details, ...(details.others ?? [])].map((d) => [d.description, d.status]).sort()).toEqual([
			["one", "completed"],
			["two", "stopped"],
		]);
		// What the parent model reads: the stop is named, and nothing counts it as a failure.
		const content = String(notice?.content);
		expect(content).toContain("Background agent group completed: 2 agent(s) finished");
		expect(content).toContain('Agent "two" stopped (STOPPED BY THE USER before completion');
		expect(content).toContain("<status>Stopped</status>");
		expect(content).not.toMatch(/fail|error/i);
		// What the user sees: the notice row carries the stopped mark of the agent row, not the failure mark.
		const plain = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
		const [row] = renderNotification(details, false, plain, false).render(120);
		expect(row).toMatch(/^2 agents finished · /);
		expect(row).toContain("■ two");
		expect(row).toContain("✓ one");
		expect(row).not.toContain("✗");
	});

	describe("one wave", () => {
		/** Dispatch two grouped children under an armed watchdog and wait until both are running. */
		async function dispatch(after: Parameters<Harness["setResponses"]>[0], names = ["one", "two"]) {
			const h = await start(names);
			h.setResponses([
				spawn(...names),
				...reconcileTurn("external_wait"),
				fauxAssistantMessage("dispatched"),
				...after,
			]);
			await h.session.prompt("/orchestrator run the wave");
			await Promise.all(names.map((name) => entered.get(name)?.promise));
			expect(runs(h)).toBe(1);
			return h;
		}

		/** Let the child described `name` finish and publish its completion. */
		async function finish(name: string): Promise<void> {
			const done = settled(name);
			gates.get(name)?.resolve();
			await done;
		}

		const wake = [fauxAssistantMessage("read the wave"), ...reconcileTurn("owner_wait"), fauxAssistantMessage("done")];

		it("wakes the parent once when its completions arrive inside the group hold", async () => {
			const h = await dispatch([...wake, fauxAssistantMessage("unexpected extra turn")], ["one", "two", "three"]);
			await finish("one");
			// The first completion is material, but its notice is held for its siblings: no turn of its own.
			await advanceQuietly(h, stack.clock, 10_000);
			// Each later completion waits for the same notice afresh.
			await finish("two");
			await advanceQuietly(h, stack.clock, 10_000);
			await finish("three");
			await tick(h, stack.clock, 200);
			// One run: the grouped notice, then the reconcile nudge at that run's own yield.
			expect(runs(h)).toBe(2);
			expect(kinds(h)).toEqual([NOTICE, NUDGE]);
			expect(spoken(h)).toEqual(["dispatched", "read the wave", "done"]);
			await advanceQuietly(h, stack.clock, 33 * HOUR);
			expect(h.getPendingResponseCount()).toBe(1);
		});

		it("wakes once for the partial notice when a sibling outlasts the hold, then once for the straggler", async () => {
			const h = await dispatch([...wake, ...wake, fauxAssistantMessage("unexpected extra turn")]);
			await finish("one");
			await advanceQuietly(h, stack.clock, 29_999);
			// The 30-second group hold expires, then the outbox's idle hold: one partial notice.
			await advanceQuietly(h, stack.clock, 1);
			await tick(h, stack.clock, 200);
			expect(runs(h)).toBe(2);
			expect(kinds(h)).toEqual([NOTICE, NUDGE]);
			await advanceQuietly(h, stack.clock, HOUR);
			await finish("two");
			await tick(h, stack.clock, 200);
			expect(runs(h)).toBe(3);
			expect(kinds(h)).toEqual([NOTICE, NUDGE, NOTICE, NUDGE]);
			await advanceQuietly(h, stack.clock, 33 * HOUR);
			expect(h.getPendingResponseCount()).toBe(1);
		});
		it("keeps a held completion out of an unrelated turn, and nudges once the parent reads the result", async () => {
			const h = await dispatch([]);
			await finish("one");
			h.setResponses([fauxAssistantMessage("noted")]);
			await h.session.prompt("an unrelated question");
			expect(kinds(h)).toEqual([]);
			await advanceQuietly(h, stack.clock, 4_000);
			h.setResponses([
				toolCalls({ name: "get_subagent_result", args: { agent_id: idOf("one") } }),
				fauxAssistantMessage("read one"),
				...reconcileTurn("external_wait"),
				fauxAssistantMessage("reconciled"),
			]);
			await h.session.prompt("read the first result");
			expect(kinds(h)).toEqual([NUDGE]);
			expect(spoken(h).slice(-2)).toEqual(["read one", "reconciled"]);
			await advanceQuietly(h, stack.clock, 33 * HOUR);
		});
	});

	describe("a reload", () => {
		const DISARMED = /^orchestrator watchdog disarmed by reload/;

		it("says once that it disarmed the watchdog under running agents, and how to re-arm", async () => {
			const h = await start(["one", "two"]);
			h.setResponses([spawn("one", "two"), ...reconcileTurn("external_wait"), fauxAssistantMessage("dispatched")]);
			await h.session.prompt("/orchestrator run the wave");
			await Promise.all([entered.get("one")?.promise, entered.get("two")?.promise]);
			await h.session.reload();
			expect(stack.notifications.filter((text) => DISARMED.test(text))).toEqual([
				"orchestrator watchdog disarmed by reload; agents still running: 2. Start a new /orchestrator to re-arm it",
			]);
			expect(await status(h)).toBe("no orchestrator assignment");
		});

		it("is silent when no agent is running", async () => {
			const h = await start();
			h.setResponses([...reconcileTurn("owner_wait"), fauxAssistantMessage("armed")]);
			await h.session.prompt("/orchestrator run the wave");
			await h.session.reload();
			expect(stack.notifications.filter((text) => DISARMED.test(text))).toEqual([]);
			expect(await status(h)).toBe("no orchestrator assignment");
		});

		it("is the only teardown that speaks: quitting under running agents is silent", async () => {
			const h = await start(["one"]);
			h.setResponses([spawn("one"), fauxAssistantMessage("dispatched")]);
			await h.session.prompt("/orchestrator run the wave");
			await entered.get("one")?.promise;
			await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			expect(stack.notifications.filter((text) => DISARMED.test(text))).toEqual([]);
		});

		it.each([
			["was never started", "spawn one agent", []],
			["was already stopped", "/orchestrator run the wave", ["/orchestrator-watchdog stop"]],
		])("is silent when the assignment %s", async (_name, prompt, commands) => {
			const h = await start(["one"]);
			h.setResponses([spawn("one"), fauxAssistantMessage("dispatched")]);
			await h.session.prompt(prompt);
			await entered.get("one")?.promise;
			for (const command of commands) await h.session.prompt(command);
			await h.session.reload();
			expect(stack.notifications.filter((text) => DISARMED.test(text))).toEqual([]);
		});
	});

	describe("a user abort", () => {
		it("suspends the watchdog: no provider call starts until the user sends input", async () => {
			const h = await start(["one"]);
			h.setResponses([spawn("one"), ...reconcileTurn("external_wait"), fauxAssistantMessage("dispatched")]);
			await h.session.prompt("/orchestrator run the wave");
			await entered.get("one")?.promise;
			await abortTurn(h, "write a long status report");
			expect(h.eventsOfType("agent_settled").at(-1)?.aborted).toBe(true);
			// The aborted request was human input, so a wake was pending when Escape landed.
			h.setResponses([...reconcileTurn("external_wait"), fauxAssistantMessage("unprompted")]);
			const before = { runs: runs(h), calls: h.faux.state.callCount };
			await advance(h, stack.clock, 33 * HOUR);
			expect({ runs: runs(h), calls: h.faux.state.callCount }).toEqual(before);
			expect(kinds(h)).toEqual([]);
			expect(await status(h)).toBe("orchestrator watchdog: suspended, epoch 1");
			// Input runs its own turn and leaves the suspension to an explicit resume.
			h.setResponses([fauxAssistantMessage("answered")]);
			await h.session.prompt("carry on");
			expect(spoken(h).at(-1)).toBe("answered");
			expect(await status(h)).toBe("orchestrator watchdog: suspended, epoch 2");
			await advanceQuietly(h, stack.clock, 33 * HOUR);
			h.setResponses([...reconcileTurn("external_wait"), fauxAssistantMessage("reconciled after resume")]);
			await h.session.prompt("/orchestrator-watchdog resume");
			await tick(h, stack.clock, 4_000);
			expect(spoken(h).at(-1)).toBe("reconciled after resume");
			expect(kinds(h)).toEqual([NUDGE]);
		});

		it("still gets a completion held through it as a turn, with no nudge from the suspended watchdog", async () => {
			const h = await start(["one"]);
			h.setResponses([spawn("one"), ...reconcileTurn("external_wait"), fauxAssistantMessage("dispatched")]);
			await h.session.prompt("/orchestrator run the wave");
			await entered.get("one")?.promise;
			const finished = settled("one");
			const turn = heldTurn(h, "write a long status report", [
				fauxAssistantMessage("read the result"),
				fauxAssistantMessage("unprompted"),
			]);
			await turn.streaming;
			gates.get("one")?.resolve();
			await finished;
			await turn.abort();
			const before = runs(h);
			// The subagents outbox keeps a completion through Escape and delivers it once the run has ended.
			await tick(h, stack.clock, 200);
			expect(runs(h)).toBe(before + 1);
			expect(spoken(h).at(-1)).toBe("read the result");
			await advanceQuietly(h, stack.clock, 33 * HOUR);
			expect(kinds(h)).toEqual([NOTICE]);
			expect(await status(h)).toBe("orchestrator watchdog: suspended, epoch 2");
		});

		it("still nudges at a normal end of turn", async () => {
			const h = await start();
			h.setResponses([...reconcileTurn("owner_wait"), fauxAssistantMessage("armed")]);
			await h.session.prompt("/orchestrator run the wave");
			h.setResponses([
				fauxAssistantMessage("status report"),
				...reconcileTurn("owner_wait"),
				fauxAssistantMessage("reconciled"),
			]);
			await h.session.prompt("write a short status report");
			expect(h.eventsOfType("agent_settled").at(-1)?.aborted).toBe(false);
			expect(spoken(h).slice(-2)).toEqual(["status report", "reconciled"]);
			expect(kinds(h)).toEqual([NUDGE]);
			expect(await status(h)).toBe("orchestrator watchdog: active, epoch 1");
		});

		it("pauses an active goal", async () => {
			const h = await start([], ["goal", "loop"], "print");
			await h.session.prompt("/goal ship the fix");
			await abortTurn(h, "go");
			expect(goalStates(h).at(-1)).toMatchObject({ status: "paused", reason: "run aborted" });
			expect(stack.notifications.at(-1)).toBe("goal paused: run aborted. /goal resume to continue");
			h.setResponses([fauxAssistantMessage("unprompted")]);
			await advanceQuietly(h, stack.clock, 33 * HOUR);
			expect(h.getPendingResponseCount()).toBe(1);
		});

		it("leaves a loop running, as only a settled provider error pauses loops", async () => {
			const h = await start([], ["goal", "loop"], "print");
			await h.session.prompt("/loop 30s ping");
			await abortTurn(h, "go");
			h.setResponses([fauxAssistantMessage("pong")]);
			await tick(h, stack.clock, 30_000);
			expect(spoken(h).at(-1)).toBe("pong");
			await h.session.prompt("/loop list");
			expect(stack.notifications.at(-1)).not.toContain("paused");
			await h.session.prompt("/loop stop all");
		});
	});
});
