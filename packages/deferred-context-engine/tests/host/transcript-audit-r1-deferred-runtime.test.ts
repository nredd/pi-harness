import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { Type } from "@sinclair/typebox";
import { expect, test, vi } from "vitest";

// Load via runtime URL so test-lib's stricter tsconfig does not typecheck deferred-context-engine/src
const deferredEntry = new URL("../../src/index.ts", import.meta.url).href;
const { default: registerDeferred } = (await import(deferredEntry)) as { default: ExtensionFactory };

function makeSyntheticToolsExtension() {
	return (pi: Parameters<typeof registerDeferred>[0]) => {
		pi.registerTool({
			name: "synth_blocked",
			label: "SynthBlocked",
			description: "Blocked synthetic tool for audit probe",
			parameters: Type.Object({}),
			async execute() {
				return { content: [{ type: "text", text: "blocked-should-not-run" }], details: {} };
			},
		});
		pi.registerTool({
			name: "synth_deferred",
			label: "SynthDeferred",
			description: "Deferred synthetic widget calculator tool",
			parameters: Type.Object({}),
			async execute() {
				return { content: [{ type: "text", text: "deferred-ran-ok" }], details: {} };
			},
		});
	};
}

test("deferred-context-engine hooks, blocked tool_call, all 4 deferred tools and renderers work in stock TUI host", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-r1-def-runtime-", onTestFinished);
	const configPath = join(root, "deferred-tools.json");
	writeFileSync(
		configPath,
		JSON.stringify({
			enabled: true,
			promotionLifetime: "run",
			blockedTools: ["synth_blocked"],
			alwaysActive: ["search_tools", "list_capabilities", "promote_tools", "demote_tools"],
		}),
	);
	vi.stubEnv("PI_DEFERRED_TOOLS_CONFIG", configPath);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		initialActiveToolNames: [
			"synth_blocked",
			"synth_deferred",
			"search_tools",
			"list_capabilities",
			"promote_tools",
			"demote_tools",
		],
		extensionFactories: [
			makeSyntheticToolsExtension(),
			registerDeferred,
			// Simulate a later extension re-activating a blocked tool after DCE's before_agent_start
			// so the real host exercises DCE's tool_call defense-in-depth block hook.
			(pi) => {
				pi.on("before_agent_start", () => {
					const active = pi.getActiveTools();
					if (!active.includes("synth_blocked")) pi.setActiveTools([...active, "synth_blocked"]);
				});
			},
		],
	});
	const stderr: string[] = [];
	const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((
		chunk: string | Uint8Array,
		encodingOrCallback?: unknown,
		callback?: unknown,
	) => {
		stderr.push(String(chunk));
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		if (typeof done === "function") done();
		return true;
	}) as typeof process.stderr.write);
	const outgoing: Array<{ toolNames: string[]; raw: string }> = [];
	const capture = (context: unknown) => {
		const rec = context as { tools?: Array<{ name: string }> };
		outgoing.push({
			toolNames: (rec.tools ?? []).map((t) => t.name),
			raw: JSON.stringify(context),
		});
	};
	host.harness.setResponses([
		(context) => {
			capture(context);
			return fauxAssistantMessage([
				fauxToolCall("synth_blocked", {}),
				fauxToolCall("list_capabilities", { kind: "tool" }),
				fauxToolCall("list_capabilities", { filter: "zzz-empty-match-zzz" }),
				fauxToolCall("search_tools", { query: "widget calculator" }),
				fauxToolCall("search_tools", { query: "zzz-no-match-zzz" }),
			]);
		},
		(context) => {
			capture(context);
			return fauxAssistantMessage([
				fauxToolCall("promote_tools", { names: ["synth_deferred", "synth_blocked"] }),
				fauxToolCall("demote_tools", { names: ["synth_deferred", "search_tools"] }),
			]);
		},
		(context) => {
			capture(context);
			return fauxAssistantMessage([fauxText("synthetic-deferred-runtime-done")]);
		},
		// Turn 2: verify run-lifetime promotion reset
		(context) => {
			capture(context);
			return fauxAssistantMessage([fauxText("synthetic-turn2-reset-done")]);
		},
	]);
	try {
		await host.submit("synthetic-exercise-deferred");
		const view = host.viewport().join("\n");
		expect(view).toContain("synthetic-deferred-runtime-done");

		// 1. before_agent_start injected deferred_tools guidance; synth_deferred was excluded on turn 1
		expect(outgoing[0]?.raw).toContain("deferred_tools");
		expect(outgoing[0]?.raw).not.toContain('"name":"synth_deferred"');
		expect(outgoing[0]?.raw).not.toContain('"name":"synth_blocked"');

		// 2. Blocked tool_call reason + list_capabilities + search_tools results reached follow-up request
		expect(outgoing[1]?.raw).toContain("DCE blocks this tool: synth_blocked");
		expect(outgoing[1]?.raw).toContain("synth_deferred");
		expect(outgoing[1]?.raw).not.toContain("blocked-should-not-run");

		// 3. promote_tools / demote_tools results reached next request
		expect(outgoing[2]?.raw).toContain("synth_deferred");

		// 4. Persisted session JSONL records tool calls/results cleanly
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		const persisted = readFileSync(file, "utf8");
		expect(persisted).toContain("DCE blocks this tool: synth_blocked");
		expect(persisted).toContain("synthetic-deferred-runtime-done");

		// 5. Turn 2 after agent_end: run lifetime reset cleared promoted synth_deferred
		await host.submit("synthetic-turn2");
		expect(outgoing[3]?.toolNames).not.toContain("synth_deferred");

		// 6. Resize and reload re-render all 4 deferred tool renderers cleanly
		host.resize(80, 30);
		await host.settle();
		await host.harness.session.reload();
		await host.settle();
		expect(stderr.join("")).toBe("");
	} finally {
		stderrSpy.mockRestore();
		await host.dispose();
		vi.unstubAllEnvs();
	}
}, 30_000);

test("deferred-context-engine persist lifetime auto-pins promoted tools and disabled mode leaves tools untouched", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-r1-def-persist-", onTestFinished);
	const configPath = join(root, "deferred-tools.json");
	writeFileSync(
		configPath,
		JSON.stringify({
			enabled: true,
			promotionLifetime: "persist",
			alwaysActive: ["search_tools", "promote_tools"],
		}),
	);
	vi.stubEnv("PI_DEFERRED_TOOLS_CONFIG", configPath);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		initialActiveToolNames: ["synth_deferred", "search_tools", "promote_tools"],
		extensionFactories: [makeSyntheticToolsExtension(), registerDeferred],
	});
	host.harness.setResponses([
		() => fauxAssistantMessage([fauxToolCall("promote_tools", { names: ["synth_deferred"] })]),
		() => fauxAssistantMessage([fauxText("synthetic-persist-done")]),
	]);
	try {
		await host.submit("synthetic-promote-and-persist");
		await vi.waitFor(
			async () => {
				await host.settle();
				expect(readFileSync(configPath, "utf8")).toContain("synth_deferred");
			},
			{ timeout: 5_000, interval: 20 },
		);
		expect(host.viewport().join("\n")).toContain("pinned alwaysActive: synth_deferred");
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		expect(readFileSync(file, "utf8")).not.toContain("pinned alwaysActive:");
	} finally {
		await host.dispose();
	}

	// Disabled mode: before_agent_start / context_with_system / before_provider_request are no-ops
	writeFileSync(configPath, JSON.stringify({ enabled: false }));
	const manager2 = SessionManager.create(root, join(root, "sessions-disabled"));
	const disabledHost = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager2,
		initialActiveToolNames: ["synth_deferred"],
		extensionFactories: [makeSyntheticToolsExtension(), registerDeferred],
	});
	let disabledRaw = "";
	disabledHost.harness.setResponses([
		(context) => {
			disabledRaw = JSON.stringify(context);
			return fauxAssistantMessage("synthetic-disabled-answer");
		},
	]);
	try {
		await disabledHost.submit("synthetic-disabled-turn");
		expect(disabledRaw).not.toContain("<deferred_tools>");
		expect(disabledHost.harness.session.getActiveToolNames()).toContain("synth_deferred");
	} finally {
		await disabledHost.dispose();
		vi.unstubAllEnvs();
	}
}, 30_000);
