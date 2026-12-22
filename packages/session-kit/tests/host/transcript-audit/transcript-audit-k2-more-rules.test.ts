import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { defaultConfig } from "../../../src/config.ts";
import { register as registerRules } from "../../../src/rules/index.ts";
import { readSession, runHeadless, spyStreams } from "./transcript-audit-support.ts";

const DEFAULT_CONFIG = defaultConfig();

function setupRule(root: string, name: string, glob: string, body: string): void {
	const dir = join(root, ".pi", "rules");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, name), `---\npaths:\n  - "${glob}"\n---\n${body}\n`);
}

test("rules skips unreadable/invalid files, failed/outside/unmatched/non-path tools, enforces per-turn cap, and dedupes across reload", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k2-rules-edge-", onTestFinished);
	const outside = makeTestTempDir("transcript-k2-rules-outside-", onTestFinished);
	writeFileSync(join(outside, "ext.ts"), "outside-content");
	mkdirSync(join(root, "src"), { recursive: true });
	writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
	writeFileSync(join(root, "readme.txt"), "unmatched-content\n");

	// Unreadable rule (directory named unreadable.md) and invalid rule (no paths frontmatter)
	mkdirSync(join(root, ".pi", "rules", "unreadable.md"), { recursive: true });
	writeFileSync(join(root, ".pi", "rules", "invalid.md"), "no frontmatter here\n");
	// 9 matching rules to exercise MAX_RULES_PER_TURN = 8
	for (let i = 1; i <= 9; i++) {
		setupRule(root, `r0${i}.md`, "src/**", `SYNTHETIC-RULE-${i}`);
	}

	const manager = SessionManager.create(root, join(root, "sessions"));
	const streams = spyStreams();
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		initialActiveToolNames: ["read", "bash"],
		extensionFactories: [(pi) => registerRules(pi, DEFAULT_CONFIG, { agentDir: join(root, "agent") })],
	});
	try {
		// 1. Failed read, outside-cwd read, unmatched read, non-path bash -> zero rule injections
		let skippedCtx = "";
		host.harness.setResponses([
			toolCall("read", { path: "src/does-not-exist.ts" }),
			toolCall("read", { path: join(outside, "ext.ts") }),
			toolCall("read", { path: "readme.txt" }),
			toolCall("bash", { command: "printf synthetic-bash" }),
			(context) => {
				skippedCtx = JSON.stringify(context);
				return fauxAssistantMessage("skipped-done");
			},
		]);
		await host.submit("exercise skipped rule branches");
		expect(skippedCtx).not.toContain("SYNTHETIC-RULE-");
		expect(readSession(manager)).not.toContain("session-kit:rule-injected");

		// 2. First matching read hits per-turn cap (8 of 9 rules injected, r9 deferred to next turn)
		let cappedCtx = "";
		host.harness.setResponses([
			toolCall("read", { path: "src/a.ts" }),
			(context) => {
				cappedCtx = JSON.stringify(context);
				return fauxAssistantMessage("capped-done");
			},
		]);
		await host.submit("first matching read");
		for (let i = 1; i <= 8; i++) expect(cappedCtx).toContain(`SYNTHETIC-RULE-${i}`);
		expect(cappedCtx).not.toContain("SYNTHETIC-RULE-9");

		// 3. Second turn (including multi-tool-call streaming turn) resets turn cap and injects r9 once
		let nextTurnCtx = "";
		host.harness.setResponses([
			toolCall("read", { path: "src/a.ts" }),
			toolCall("read", { path: "src/a.ts" }),
			(context) => {
				nextTurnCtx = JSON.stringify(context);
				return fauxAssistantMessage("ninth-done");
			},
		]);
		await host.submit("second matching read");
		expect(nextTurnCtx.split("SYNTHETIC-RULE-9").length - 1).toBe(1);

		// 4. Reload rebuilds injected set from JSONL; third read does not re-inject any rule
		await host.harness.session.reload();
		let afterReloadCtx = "";
		host.harness.setResponses([
			toolCall("read", { path: "src/a.ts" }),
			(context) => {
				afterReloadCtx = JSON.stringify(context);
				return fauxAssistantMessage("reload-done");
			},
		]);
		await host.submit("third matching read after reload");
		expect(afterReloadCtx.split("SYNTHETIC-RULE-1").length - 1).toBe(1);
		expect(afterReloadCtx.split("SYNTHETIC-RULE-9").length - 1).toBe(1);
		expect(streams.stderr).toBe("");
	} finally {
		streams.restore();
		await host.dispose();
	}
});

test("rules injects matching rule into tool_result across print, JSON, and RPC modes", async ({ onTestFinished }) => {
	// Print text & JSON modes
	for (const mode of ["text", "json"] as const) {
		const root = makeTestTempDir(`transcript-k2-rules-${mode}-`, onTestFinished);
		mkdirSync(join(root, "src"), { recursive: true });
		writeFileSync(join(root, "src", "file.ts"), "export const x = 1;\n");
		setupRule(root, "r.md", "src/**", `SYNTHETIC-MODE-RULE-${mode}`);
		const outgoing: string[] = [];
		const obsResult = await runHeadless(mode, {
			root,
			initialActiveToolNames: ["read"],
			factories: [(pi) => registerRules(pi, DEFAULT_CONFIG, { agentDir: join(root, "agent") })],
			commands: ["read src/file.ts"],
			setup: (h) => {
				h.setResponses([
					toolCall("read", { path: "src/file.ts" }),
					(context) => {
						outgoing.push(JSON.stringify(context));
						return fauxAssistantMessage(`synthetic-answer-${mode}`);
					},
				]);
			},
		});
		expect(obsResult.code).toBe(0);
		const obs = { ...obsResult, outgoing: obsResult.requests };
		expect(outgoing.join("\n")).toContain(`SYNTHETIC-MODE-RULE-${mode}`);
		expect(obs.persisted).toContain(`SYNTHETIC-MODE-RULE-${mode}`);
		expect(obs.persisted).toContain("session-kit:rule-injected");
		expect(obs.stderr).toBe("");
		if (mode === "text") {
			expect(obs.stdout).toContain("synthetic-answer-text");
			expect(obs.stdout).not.toContain("SYNTHETIC-MODE-RULE-text");
		} else {
			expect(obs.stdout).toContain("SYNTHETIC-MODE-RULE-json");
		}
	}

	// RPC mode
	const rpcRoot = makeTestTempDir("transcript-k2-rules-rpc-", onTestFinished);
	mkdirSync(join(rpcRoot, "src"), { recursive: true });
	writeFileSync(join(rpcRoot, "src", "file.ts"), "export const x = 1;\n");
	setupRule(rpcRoot, "r.md", "src/**", "SYNTHETIC-MODE-RULE-rpc");
	const rpcManager = SessionManager.create(rpcRoot, join(rpcRoot, "sessions"));
	let rpcOutgoing = "";
	const rpcHarness = await createHarness({
		cwd: rpcRoot,
		sessionManager: rpcManager,
		initialActiveToolNames: ["read"],
		extensionFactories: [(pi) => registerRules(pi, DEFAULT_CONFIG, { agentDir: join(rpcRoot, "agent") })],
	});
	rpcHarness.setResponses([
		toolCall("read", { path: "src/file.ts" }),
		(context) => {
			rpcOutgoing = JSON.stringify(context);
			return fauxAssistantMessage("synthetic-answer-rpc");
		},
	]);
	try {
		const out = await runStockRpc(rpcHarness, [
			{
				message: "read src/file.ts",
				settled: (o) => o.lines.some((line) => line.type === "agent_end"),
			},
		]);
		expect(rpcOutgoing).toContain("SYNTHETIC-MODE-RULE-rpc");
		expect(out.stdout).toContain("SYNTHETIC-MODE-RULE-rpc");
		expect(out.stderr).toBe("");
		expect(readSession(rpcManager)).toContain("session-kit:rule-injected");
	} finally {
		rpcHarness.cleanup();
	}
});
