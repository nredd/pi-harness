/**
 * #1943: a background child outlives its parent's reload or replacement. The `pi` it was launched with
 * is dead from then on, so what it launches must reach the activation that took over.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { outcomes, text, toolCalls } from "@nredd/pi-test-lib/faux";
import { git as runGit } from "@nredd/pi-test-lib/git";
import { createHarness, type Harness } from "@nredd/pi-test-lib/harness";
import { afterEach, expect, it } from "vitest";
import { createSubagentsExtension } from "../src/index.ts";
import { PLAN_MODE_GATE_QUERY, PLAN_MODE_STATE_QUERY } from "../src/plan-mode-children.ts";
import type { AgentRecord } from "../src/types.ts";
import { answer, ScenarioSession, spawn } from "./fixtures/scenario-session.ts";

let fixture: ScenarioSession;
let successor: Harness | undefined;
afterEach(async () => {
	await fixture?.dispose();
	await successor?.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	successor?.cleanup();
	successor = undefined;
	Reflect.deleteProperty(globalThis, Symbol.for("pi-subagents:manager"));
});

const agent = (args: Record<string, unknown>) =>
	toolCalls({
		name: "Agent",
		args: { subagent_type: "reviewer", description: "review", prompt: "review", model: "leaf/leaf", ...args },
	});

type Steps = Parameters<ScenarioSession["physical"]>[2];

function latestAgentId(h: Harness): string {
	const receipt = outcomes(h, "Agent").at(-1);
	const id = receipt?.text.match(/Agent ID: (\S+)/)?.[1];
	if (!id) throw new Error(`No Agent ID in launch receipt: ${receipt?.text}`);
	return id;
}

/** A background `worker` stopped inside its `hold` tool, about to take `steps` once it is released. */
async function heldWorker(options: {
	before?: Steps;
	steps: Steps;
	leaf?: Steps;
	factories?: ExtensionFactory[];
	extra?: Record<string, unknown>;
	restart?: "resume" | "reopen";
}) {
	fixture = new ScenarioSession({ rememberAgents: options.restart === "reopen" });
	const agents = join(fixture.cwd, ".pi", "agents");
	mkdirSync(agents, { recursive: true });
	writeFileSync(
		join(agents, "worker.md"),
		"---\ndescription: Worker\nmodel: kid/child\nallowed_subagents: reviewer\n---\nWork.\n",
	);
	writeFileSync(
		join(agents, "reviewer.md"),
		"---\ndescription: Reviewer\ntools: read, write\nextensions: false\n---\nReview.\n",
	);
	const hold = fixture.heldTool();
	const git = (...args: string[]) => runGit(fixture.cwd, ...args);
	git("init", "-q", "-b", "trunk");
	git("config", "user.name", "h");
	git("config", "user.email", "h@h");
	git("config", "commit.gpgsign", "false");
	git("add", "-A");
	git("commit", "-q", "-m", "base");
	fixture.physical("kid", "child", [
		...(options.restart ? [answer("FIRST RUN")] : []),
		...(options.before ?? []),
		toolCalls({ name: "hold", args: {} }),
		...(options.steps ?? []),
	]);
	fixture.physical("leaf", "leaf", options.leaf ?? [answer("REVIEWED")]);
	const h = await fixture.start({
		factories: options.factories,
		harness: { sessionManager: SessionManager.create(fixture.cwd, join(fixture.root, "sessions")) },
	});
	h.setResponses([
		toolCalls(spawn("worker", { subagent_type: "worker", ...options.extra })),
		...(options.restart
			? [() => toolCalls({ name: "get_subagent_result", args: { agent_id: latestAgentId(h), wait: true } })]
			: []),
		answer("SPAWNED"),
	]);
	await h.session.prompt("go");
	const id = latestAgentId(h);
	const original = fixture.record(id);
	if (options.restart) {
		expect(outcomes(h, "get_subagent_result").at(-1)?.text).toContain("FIRST RUN");
		expect(original.status).toBe("completed");
		if (options.restart === "reopen") {
			expect(original.sessionFile).toBeTruthy();
			fixture.clock.advance(11 * 60_000);
			expect(() => fixture.record(id)).toThrow(`No record ${id}`);
		}
		h.setResponses([
			toolCalls(spawn("continue worker", { resume: id, prompt: "Continue the review." })),
			answer("RESUMED"),
		]);
		await h.session.prompt("continue");
	}
	const record = fixture.record(latestAgentId(h));
	const held = await Promise.race([hold.entered.then(() => true), record.promise?.then(() => false)]);
	expect(held, record.error ?? "Worker finished before reaching hold").toBe(true);
	return { h, hold, record, original, git };
}

async function reload(h: Harness) {
	await h.session.reload();
	fixture.restoreProviders();
}

/** What stock does to the old session on `/new`, before it binds the next one. */
async function replace(h: Harness) {
	await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "new" });
	h.session.extensionRunner.invalidate();
}

const transcript = (record: AgentRecord) => record.session?.messages.map(text).join("\n") ?? "";

it.each([
	["no reload, foreground", false, false],
	["foreground after a reload", true, false],
	["background after a reload", true, true],
])("a background child launches its own subagent: %s", { timeout: 30_000 }, async (_name, reloads, background) => {
	const prompts: string[] = [];
	const { h, hold, record } = await heldWorker({
		steps: [agent({ run_in_background: background }), answer("CHILD DONE"), answer("CHILD DONE")],
		leaf: [
			(context) => {
				prompts.push(JSON.stringify(context));
				return answer("REVIEWED");
			},
		],
	});
	if (reloads) await reload(h);
	hold.release();
	await record.promise;
	expect(transcript(record)).not.toContain("extension ctx is stale");
	expect(transcript(record)).toContain("REVIEWED");
	expect(record).toMatchObject({ status: "completed", result: "CHILD DONE" });
	// `detectEnv` swallows a dead `pi.exec`: the reviewer would be told this is no repository.
	expect(prompts[0]).toContain("trunk");
});

it.each(["resume", "reopen"] as const)(
	"a background child launches its own subagent after %s and parent reload",
	{ timeout: 30_000 },
	async (restart) => {
		const { h, hold, record, original } = await heldWorker({ restart, steps: [agent({}), answer("CHILD DONE")] });
		expect(record).toMatchObject({ status: "running", isBackground: true });
		if (restart === "reopen") {
			expect(record.id).not.toBe(original.id);
			expect(record.sessionFile).toBe(original.sessionFile);
		} else {
			expect(record).toBe(original);
		}
		await reload(h);
		hold.release();
		await record.promise;
		const messages = transcript(record);
		expect(messages).toContain("FIRST RUN");
		expect(messages).toContain("Continue the review.");
		expect(messages).not.toContain("extension ctx is stale");
		expect(messages).toContain("REVIEWED");
		expect(record).toMatchObject({ status: "completed", result: "CHILD DONE" });
	},
);

it("a background child resumes its own subagent after a reload", { timeout: 30_000 }, async () => {
	let reviewer = "";
	const { h, hold, record } = await heldWorker({
		before: [
			agent({ run_in_background: true }),
			(context) => {
				reviewer = JSON.stringify(context.messages).match(/Agent ID: ([\w-]+)/)?.[1] ?? "";
				return answer("WAITING");
			},
		],
		steps: [() => agent({ resume: reviewer }), answer("CHILD DONE")],
		leaf: [answer("REVIEWED"), answer("REVIEWED AGAIN")],
	});
	await reload(h);
	hold.release();
	await record.promise;
	expect(transcript(record)).not.toContain("extension ctx is stale");
	expect(transcript(record)).toContain("REVIEWED AGAIN");
});

it("a subagent launched after a reload works in its own worktree", { timeout: 30_000 }, async () => {
	const { h, hold, record, git } = await heldWorker({
		steps: [agent({ isolation: "worktree" }), answer("CHILD DONE")],
		leaf: [toolCalls({ name: "write", args: { path: "review.txt", content: "found" } }), answer("REVIEWED")],
	});
	await reload(h);
	hold.release();
	await record.promise;
	const branch = transcript(record).match(/Changes saved to branch `([^`]+)`/)?.[1];
	expect(git("show", `${branch}:review.txt`)).toBe("found");
});

it("a child's own worktree is saved when it finishes after a reload", { timeout: 30_000 }, async () => {
	const { h, hold, record, git } = await heldWorker({
		steps: [toolCalls({ name: "write", args: { path: "work.txt", content: "done" } }), answer("CHILD DONE")],
		extra: { isolation: "worktree" },
	});
	await reload(h);
	hold.release();
	await record.promise;
	const branch = record.result?.match(/Changes saved to branch `([^`]+)`/)?.[1];
	expect(git("show", `${branch}:work.txt`)).toBe("done");
});

it.each(["reload", "new"] as const)(
	"the Plan mode that took over (%s) restricts what a child launches",
	{
		timeout: 30_000,
	},
	async (reason) => {
		const plan = { active: false };
		const factory: ExtensionFactory = (pi) => {
			pi.events.on(PLAN_MODE_STATE_QUERY, (query) =>
				(query as { reply(state: unknown): void }).reply({
					version: 1,
					active: plan.active,
					evaluate: ({ toolName }: { toolName: string }) => `PLAN BLOCKS ${toolName}`,
				}),
			);
			pi.on("session_start", () => pi.events.emit(PLAN_MODE_GATE_QUERY, { version: 1, reply: () => {} }));
		};
		const { h, hold, record } = await heldWorker({
			steps: [agent({}), answer("CHILD DONE")],
			leaf: [
				toolCalls({ name: "write", args: { path: "review.txt", content: "found" } }),
				(context) => answer(`SAW ${JSON.stringify(context.messages.at(-1))}`),
			],
			factories: [factory],
		});
		expect(record.planGate?.policy).toBeUndefined();
		if (reason === "reload") await reload(h);
		else {
			await replace(h);
			// Another session, on another event bus.
			successor = await createHarness({
				cwd: fixture.cwd,
				extensionFactories: [createSubagentsExtension({ clock: fixture.clock, homeDir: homedir() }), factory],
			});
			await successor.session.bindExtensions({ mode: "print" });
			fixture.restoreProviders();
		}
		plan.active = true;
		hold.release();
		await record.promise;
		expect(transcript(record)).toContain("PLAN BLOCKS write");
	},
);

it("a launch while the new session's Plan mode restores its state is refused", { timeout: 30_000 }, async () => {
	const [restoring, restored] = [deferred(), deferred()];
	let reloads = false;
	const { h, hold, record } = await heldWorker({
		steps: [agent({}), answer("CHILD DONE")],
		factories: [
			(pi) => {
				// Like pi-plan-mode, which says it is off until the saved state is back.
				pi.events.on(PLAN_MODE_STATE_QUERY, (query) =>
					(query as { reply(state: unknown): void }).reply({ version: 1, active: false }),
				);
				pi.on("session_start", async () => {
					if (!reloads) return;
					restoring.resolve();
					await restored.promise;
				});
			},
		],
	});
	reloads = true;
	const reloaded = reload(h);
	await restoring.promise;
	fixture.restoreProviders();
	hold.release();
	await record.promise;
	restored.resolve();
	await reloaded;
	expect(transcript(record)).toContain("extension ctx is stale");
	expect(transcript(record)).not.toContain("REVIEWED");
	expect(record).toMatchObject({ status: "completed", result: "CHILD DONE" });
});

it("a launch while no session is open fails inline and leaves the child running", { timeout: 30_000 }, async () => {
	const { h, hold, record } = await heldWorker({ steps: [agent({}), answer("CHILD DONE")] });
	await replace(h);
	hold.release();
	await record.promise;
	expect(transcript(record)).toContain("extension ctx is stale");
	expect(transcript(record)).not.toContain("REVIEWED");
	expect(record).toMatchObject({ status: "completed", result: "CHILD DONE" });
});
