import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import { onlyFeatures, runPrintCapture } from "../../../../test-lib/tests/transcript-audit-k4-more-support.ts";
import { createSessionKit } from "../../../src/index.ts";

test("titles/logic.ts and titles/aliases.ts sanitize generated title in TUI and skip headless print/JSON modes", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k4-more-titles-", onTestFinished);
	// Write a synthetic aliases.json to exercise loadModelAliases + modelCandidates
	writeFileSync(join(root, "model-aliases.json"), JSON.stringify({ fast: "faux/faux-1" }));
	const config = onlyFeatures("titles");
	config.titleModel = "faux/faux-1";

	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createSessionKit({ config, agentDir: root })],
	});
	try {
		host.harness.setResponses([
			fauxAssistantMessage("synthetic-answer-for-title"),
			// Title model response with quotes, punctuation, and extra lines to exercise sanitizeTitle
			fauxAssistantMessage('  "Synthetic Clean Title." \nignored second line'),
		]);
		await host.submit("synthetic-question-for-title");
		// Wait briefly for async agent_end title call to settle
		await vi.waitFor(() => {
			expect(host.harness.session.sessionName).toBe("Synthetic Clean Title");
		});
		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).toContain("Synthetic Clean Title");
		let nextReq = "";
		host.harness.setResponses([
			(ctx) => {
				nextReq = JSON.stringify(ctx);
				return fauxAssistantMessage("second-turn-answer");
			},
		]);
		await host.submit("second-turn-question");
		expect(nextReq).not.toContain("Synthetic Clean Title");
		await host.harness.session.reload();
		expect(host.harness.session.sessionName).toBe("Synthetic Clean Title");
		expect(JSON.stringify(host.harness.session.messages)).not.toContain("Synthetic Clean Title");
	} finally {
		await host.dispose();
	}

	// Print mode skips title generation (ctx.mode !== "tui")
	const printRoot = makeTestTempDir("transcript-k4-more-titles-print-", onTestFinished);
	const printManager = SessionManager.create(printRoot, join(printRoot, "sessions"));
	const printHarness = await createHarness({
		cwd: printRoot,
		sessionManager: printManager,
		extensionFactories: [createSessionKit({ config, agentDir: printRoot })],
	});
	try {
		printHarness.setResponses([fauxAssistantMessage("print-answer")]);
		const res = await runPrintCapture(printHarness, "text", "print-question");
		expect(res.exitCode).toBe(0);
		expect(printHarness.session.sessionName).toBeUndefined();
	} finally {
		printHarness.cleanup();
	}
});

test("rules/logic.ts matches project and user globs, skips non-matching and error tool results", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k4-more-rules-", onTestFinished);
	mkdirSync(join(root, ".pi", "rules"), { recursive: true });
	mkdirSync(join(root, "rules"), { recursive: true });
	mkdirSync(join(root, "src"), { recursive: true });
	writeFileSync(join(root, ".pi", "rules", "ts.md"), "---\npaths:\n  - src/**/*.ts\n---\nPROJECT_TS_RULE_BODY\n");
	writeFileSync(join(root, "rules", "user-md.md"), "---\npaths:\n  - README.md\n---\nUSER_README_RULE_BODY\n");
	writeFileSync(join(root, "src", "app.ts"), "export const x = 1;\n");
	writeFileSync(join(root, "README.md"), "# demo\n");
	writeFileSync(join(root, "other.txt"), "plain\n");

	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		initialActiveToolNames: ["read"],
		sessionManager: manager,
		extensionFactories: [createSessionKit({ config: onlyFeatures("rules"), agentDir: root })],
	});
	try {
		const seenContexts: string[] = [];
		host.harness.setResponses([
			// Non-matching path -> no rule injected
			() => toolCall("read", { path: "other.txt" }),
			(ctx) => {
				seenContexts.push(JSON.stringify(ctx));
				// Error read -> no rule injected
				return toolCall("read", { path: "src/missing.ts" });
			},
			(ctx) => {
				seenContexts.push(JSON.stringify(ctx));
				// Matching project rule
				return toolCall("read", { path: "src/app.ts" });
			},
			(ctx) => {
				seenContexts.push(JSON.stringify(ctx));
				// Matching user rule
				return toolCall("read", { path: "README.md" });
			},
			(ctx) => {
				seenContexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage("rules-done");
			},
		]);
		await host.submit("check-rules");
		expect(seenContexts[0]).not.toContain("PROJECT_TS_RULE_BODY");
		expect(seenContexts[1]).not.toContain("PROJECT_TS_RULE_BODY");
		expect(seenContexts[2]).toContain("PROJECT_TS_RULE_BODY");
		expect(seenContexts[3]).toContain("USER_README_RULE_BODY");
		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).toContain("project:ts.md");
		expect(persisted).toContain("user:user-md.md");
	} finally {
		await host.dispose();
	}
});

test("watchdog arms via /orchestrator skill, nudges via agent_before_settle (display:false), exposes checkpoint tool, stalls, and handles stop/resume", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k4-more-watchdog-", onTestFinished);
	mkdirSync(join(root, "prompts"), { recursive: true });
	writeFileSync(join(root, "prompts", "orchestrator.md"), "Drive the synthetic queue: $ARGUMENTS\n");
	const clock = new FakeClock();
	const manager = SessionManager.create(root, join(root, "sessions"));
	const resourceLoader = new DefaultResourceLoader({
		cwd: root,
		agentDir: root,
		settingsManager: SettingsManager.inMemory(),
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: false,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [createSessionKit({ config: onlyFeatures("watchdog"), agentDir: root, clock })],
	});
	await resourceLoader.reload();
	const host = await createInteractiveHarness({
		cwd: root,
		initialActiveToolNames: ["orchestrator_checkpoint"],
		sessionManager: manager,
		resourceLoader,
	});
	try {
		const contexts: string[] = [];
		let capturedAssignment = "";
		let capturedEpoch = 0;

		host.harness.setResponses([
			// Turn 1: /orchestrator arms watchdog at epoch 0 (quiet on epoch 0)
			(ctx) => {
				contexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage("initial-orchestrator-reply");
			},
			// Turn 2: human follow-up bumps epoch to 1 -> agent_before_settle emits display:false nudge!
			(ctx) => {
				contexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage("epoch-1-reply-without-reconcile");
			},
			// Turn 2b (auto-continued by agent_before_settle nudge): call orchestrator_checkpoint status
			(ctx) => {
				contexts.push(JSON.stringify(ctx));
				return toolCall("orchestrator_checkpoint", { action: "status" });
			},
			// Turn 2c: parse assignment/epoch from tool result and reconcile as "owner_wait"
			(ctx) => {
				const raw = JSON.stringify(ctx);
				contexts.push(raw);
				const last = ctx.messages[ctx.messages.length - 1] as { content?: Array<{ text?: string }> };
				const body = last?.content?.[0]?.text ?? "";
				const parsed = JSON.parse(body) as { reconcile?: { assignment?: string; epoch?: number } };
				capturedAssignment = parsed.reconcile?.assignment ?? "";
				capturedEpoch = parsed.reconcile?.epoch ?? 0;
				return toolCall("orchestrator_checkpoint", {
					action: "reconcile",
					assignment: capturedAssignment,
					epoch: capturedEpoch,
					result: "owner_wait",
				});
			},
			() => fauxAssistantMessage("reconciled-owner-wait"),
			// Turn 3: another human input bumps epoch to 2; ignore the nudge -> triggers stall notification!
			() => fauxAssistantMessage("epoch-2-reply"),
			() => fauxAssistantMessage("ignored-nudge-reply"),
		]);
		await host.submit("/orchestrator synthetic-wave");
		await host.submit("human-followup-epoch-1");

		// Nudge entered Turn 2b model context
		expect(contexts[2]).toContain("Orchestrator watchdog: reconcile the current assignment");
		// Nudge has display:false -> absent from TUI viewport, present in JSONL
		expect(host.viewport().join("\n")).not.toContain("Orchestrator watchdog: reconcile the current assignment");
		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).toContain("session-kit:orchestrator-watchdog");
		expect(persisted).toContain('"display":false');
		expect(capturedAssignment).not.toBe("");

		// Trigger stall by ignoring nudge on epoch 2, then resume, check status, stop, and verify post-stop refusal
		await host.submit("human-followup-epoch-2");
		expect(host.viewport().join("\n")).toContain("orchestrator watchdog stalled:");

		await host.submit("/orchestrator-watchdog resume");
		expect(host.viewport().join("\n")).toContain("orchestrator watchdog resumed");

		await host.submit("/orchestrator-watchdog");
		expect(host.viewport().join("\n")).toContain("orchestrator watchdog: active, epoch 2");

		await host.submit("/orchestrator-watchdog stop");
		expect(host.viewport().join("\n")).toContain("orchestrator watchdog stopped");

		await host.submit("/orchestrator-watchdog resume");
		expect(host.viewport().join("\n")).toContain("cannot resume watchdog: the assignment was stopped");

		// Reload preserves the hidden custom_message in session messages
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).toContain("session-kit:orchestrator-watchdog");
	} finally {
		await host.dispose();
	}
});

test("compaction session_before_compact enriches summary with Orchestration Spine, persists, reloads, and enters next request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k4-more-compaction-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		withConfiguredAuth: true,
		settings: { compaction: { keepRecentTokens: 20 } },
		extensionFactories: [
			createSessionKit({ config: onlyFeatures("compaction"), agentDir: root }),
			(pi) => {
				pi.events.on("pi-harness:steps:v1:query", (payload: unknown) => {
					const q = payload as { reply?: (snap: unknown) => void };
					q.reply?.({ version: 1, steps: [{ title: "Synthetic spine step", status: "in_progress" }] });
				});
			},
		],
	});
	try {
		const filler = "synthetic-history-content ".repeat(40).trim();
		host.harness.setResponses([
			fauxAssistantMessage(`turn-1-answer ${filler}`),
			fauxAssistantMessage(`turn-2-answer ${filler}`),
			// Compaction summarizer responses (runner + fallback if needed)
			fauxAssistantMessage("SYNTHETIC_COMPACTION_SUMMARY_BODY"),
			fauxAssistantMessage("SYNTHETIC_COMPACTION_SUMMARY_BODY"),
		]);
		await host.submit(`turn-1-question ${filler}`);
		await host.submit(`turn-2-question ${filler}`);

		const result = await host.harness.session.compact();
		expect(result.summary).toContain("<orchestration_state>");
		expect(result.summary).toContain("Synthetic spine step");
		expect(result.summary).toContain("SYNTHETIC_COMPACTION_SUMMARY_BODY");

		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).toContain('"type":"compaction"');
		expect(persisted).toContain("Synthetic spine step");
		expect(persisted).toContain("SYNTHETIC_COMPACTION_SUMMARY_BODY");

		let nextReq = "";
		host.harness.setResponses([
			(ctx) => {
				nextReq = JSON.stringify(ctx);
				return fauxAssistantMessage("post-compact-answer");
			},
		]);
		await host.submit("post-compact-question");
		expect(nextReq).toContain("Synthetic spine step");
		expect(nextReq).toContain("SYNTHETIC_COMPACTION_SUMMARY_BODY");

		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).toContain("SYNTHETIC_COMPACTION_SUMMARY_BODY");
	} finally {
		await host.dispose();
	}
});

test("loop/state.ts command parser, cache warning, list/stop/resume, and timer tick execution", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k4-more-loop-", onTestFinished);
	const clock = new FakeClock();
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createSessionKit({ config: onlyFeatures("loop"), agentDir: root, clock })],
	});
	try {
		// Invalid args -> error notify
		await host.submit("/loop invalid-args");
		expect(host.viewport().join("\n")).toContain("usage: /loop");

		// Start a loop above 5m -> info notify + cold-cache warning notify
		await host.submit("/loop 10m cold-tick-prompt --max 1");
		expect(host.viewport().join("\n")).toContain("cold prompt cache");

		// List active loop (without inspector enabled -> notify)
		await host.submit("/loop list");
		expect(host.viewport().join("\n")).toContain("cold-tick-prompt");

		// Stop loop 1
		await host.submit("/loop stop 1");
		expect(host.viewport().join("\n")).toContain("stopped 1");

		// Start a 30s loop with max 1 and fire timer via FakeClock
		let tickReq = "";
		host.harness.setResponses([
			(ctx) => {
				tickReq = JSON.stringify(ctx);
				return fauxAssistantMessage("loop-tick-reply");
			},
		]);
		await host.submit("/loop 30s synthetic-loop-tick --max 1");
		clock.advance(30_000);
		await vi.waitFor(() => {
			expect(tickReq).toContain("synthetic-loop-tick");
		});
		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).toContain("synthetic-loop-tick");
		// Command notices themselves are absent from JSONL and model request
		expect(persisted).not.toContain("cold prompt cache");
		expect(tickReq).not.toContain("cold prompt cache");
	} finally {
		await host.dispose();
	}
});
