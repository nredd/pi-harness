/** Shared helpers for the orchestrator watchdog suites (runtime, pill and real-yield-boundary). */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DefaultResourceLoader, type ExtensionFactory, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { FakeClock } from "@nredd/pi-test-lib/clock";
import { fauxAssistantMessage, fauxToolCall, getMessageText, type Harness } from "@nredd/pi-test-lib/harness";
import { vi } from "vitest";
import type { Reconciliation } from "../../src/watchdog/state.ts";

export type Notify = ReturnType<typeof vi.fn<(message: string, type?: "error" | "info" | "warning") => void>>;

/**
 * A loaded resource loader over an isolated scratch agent directory under `root`, holding the `orchestrator`
 * prompt `template`, `skill`, both or neither. `factories` receives that directory.
 */
export async function loadOrchestrator(
	root: string,
	options: { template: boolean; skill: boolean; factories: (agentDir: string) => ExtensionFactory[] },
): Promise<DefaultResourceLoader> {
	const agentDir = join(root, "agent");
	mkdirSync(join(agentDir, "prompts"), { recursive: true });
	if (options.template) writeFileSync(join(agentDir, "prompts", "orchestrator.md"), "Drive the queue: $ARGUMENTS\n");
	const skillPaths: string[] = [];
	if (options.skill) {
		const skillDir = join(root, "skills", "orchestrator");
		mkdirSync(skillDir, { recursive: true });
		const skillFile = join(skillDir, "SKILL.md");
		writeFileSync(
			skillFile,
			"---\nname: orchestrator\ndescription: Drive the fleet\ndisable-model-invocation: true\n---\nSkill fleet loop.\n",
		);
		skillPaths.push(skillFile);
	}
	const loader = new DefaultResourceLoader({
		cwd: root,
		agentDir,
		settingsManager: SettingsManager.inMemory(),
		noExtensions: true,
		noSkills: true,
		additionalSkillPaths: skillPaths,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: options.factories(agentDir),
	});
	await loader.reload();
	return loader;
}

/** A recording `ctx.ui.notify` for the test UI context. */
export function notifyMock(): Notify {
	return vi.fn<(message: string, type?: "error" | "info" | "warning") => void>();
}

/** Advance the fake clock, let timer-started turns run, and wait for the session to settle. */
export async function advance(harness: Pick<Harness, "session"> | undefined, clock: FakeClock, ms = 4_000) {
	clock.advance(ms);
	for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
	await harness?.session.waitForIdle();
}

/** Two faux responses: read `status`, then send the `reconcile` arguments it returned plus a `result`. */
export function reconcileTurn(result: Reconciliation) {
	return [
		fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", { action: "status" })], { stopReason: "toolUse" }),
		(ctx: { messages: readonly { role: string; toolName?: string }[] }) => {
			const message = ctx.messages
				.filter((m) => m.role === "toolResult" && m.toolName === "orchestrator_checkpoint")
				.at(-1);
			const { reconcile } = JSON.parse(getMessageText(message as never)) as {
				reconcile: { action: "reconcile"; assignment: string; epoch: number };
			};
			return fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", { ...reconcile, result })], {
				stopReason: "toolUse",
			});
		},
	];
}

/** The `reconcile` arguments named by the latest watchdog nudge the model was shown. */
export function nudgeArguments(ctx: { messages: readonly { role: string }[] }) {
	const nudge = ctx.messages
		.filter((m) => m.role === "user")
		.map((m) => getMessageText(m as never))
		.filter((text) => text.startsWith("Orchestrator watchdog:"))
		.at(-1);
	const json = /\{"action":"reconcile"[^}]*\}/.exec(nudge ?? "")?.[0];
	if (!json) throw new Error(`No reconcile arguments in the watchdog nudge: ${nudge}`);
	return JSON.parse(json) as { action: "reconcile"; assignment: string; epoch: number };
}

/** One faux response: answer the latest nudge with its own `reconcile` arguments plus a `result`. */
export function reconcileNudge(result: Reconciliation) {
	return (ctx: { messages: readonly { role: string }[] }) =>
		fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", { ...nudgeArguments(ctx), result })], {
			stopReason: "toolUse",
		});
}
