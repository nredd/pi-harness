/** #751: genuine subagent sessions compact on their own `reserveTokens`, not parent settings state. */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, fauxAssistantMessage, fauxToolCall, getMessageText } from "@nredd/pi-test-lib/harness";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { test } from "vitest";
import { loadFactory } from "../../inprocess/support.ts";

const subagents = await loadFactory(new URL("../../../packages/subagents/dist/index.ts", import.meta.url));

const PARENT_RESERVE = 3000;
const COMPACT_RESERVE = 19000;
const KEEP_RESERVE = 2000;

for (const routed of [false, true]) {
	test(`stock core compacts ${routed ? "routed" : "direct"} children with child-local settings`, async ({
		onTestFinished,
	}) => {
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		const root = makeTestTempDir("pi-policy-child-", onTestFinished);
		try {
			const agentDir = join(root, "agent");
			mkdirSync(join(agentDir, "agents"), { recursive: true });
			process.env.PI_CODING_AGENT_DIR = agentDir;
			const extension = join(root, "checkpoint.ts");
			writeFileSync(
				extension,
				`export default function(pi) {
			pi.on("session_before_compact", ({ preparation }) => ({ compaction: {
				summary: "CHILD CHECKPOINT", firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore
			} }));
		}`,
			);
			writeFileSync(
				join(agentDir, "agents/reader.md"),
				`---\nname: reader\ndescription: Policy fixture\ntools: read\nextensions: [${extension}]\nskills: false\n---\nRead the fixture and report.\n`,
			);
			writeFileSync(
				join(agentDir, "subagents.json"),
				JSON.stringify({ rememberAgents: false, outputTranscript: false, packageAgents: false }),
			);
			const fixture = join(root, "large.txt");
			writeFileSync(fixture, "fixture payload ".repeat(3000));
			const settingsPath = join(agentDir, "settings.json");
			const childSettings = (reserveTokens: number) =>
				writeFileSync(settingsPath, JSON.stringify({ compaction: { reserveTokens, keepRecentTokens: 1 } }));
			// The physical window is 20000 and the fixture is ~12000 tokens, so 19000 compacts and 2000 does not.
			childSettings(COMPACT_RESERVE);
			const h = await createHarness({
				cwd: root,
				models: [
					{ id: "parent", contextWindow: 1000000 },
					{ id: "physical", contextWindow: 20000 },
				],
				settings: { compaction: { reserveTokens: PARENT_RESERVE, keepRecentTokens: 20000 } },
				extensionFactories: [
					subagents,
					(pi) => {
						pi.registerVirtualModel({
							provider: "router",
							id: "policy",
							name: "Policy",
							route(_request, ctx) {
								const model = ctx.modelRegistry.find("faux", "physical");
								assert.ok(model);
								return { model, thinkingLevel: "off" };
							},
						});
					},
				],
			});
			try {
				await h.session.bindExtensions({ mode: "print" });
				assert.equal(h.settingsManager.getCompactionSettings().reserveTokens, PARENT_RESERVE);
				for (const compacted of [true, false]) {
					childSettings(compacted ? COMPACT_RESERVE : KEEP_RESERVE);
					const model = routed ? "router/policy" : "faux/physical";
					h.setResponses([
						fauxAssistantMessage(
							fauxToolCall("Agent", {
								subagent_type: "reader",
								description: "Verify policy",
								prompt: "Read the file",
								model,
								run_in_background: false,
							}),
							{ stopReason: "toolUse" },
						),
						fauxAssistantMessage(fauxToolCall("read", { path: fixture }), { stopReason: "toolUse" }),
						(context) => {
							const checkpoint = JSON.stringify(context.messages).includes("CHILD CHECKPOINT");
							assert.equal(checkpoint, compacted, "child must use its own reserve, even on a shared runtime");
							return fauxAssistantMessage(checkpoint ? "COMPACTED" : "UNCHANGED");
						},
						fauxAssistantMessage("PARENT DONE"),
					]);
					await h.session.prompt("Run the reader");
					const result = h
						.eventsOfType("tool_execution_end")
						.filter((event) => event.toolName === "Agent")
						.at(-1);
					assert.ok(result);
					assert.equal(result.isError, false, getMessageText(result.result));
					assert.match(getMessageText(result.result), compacted ? /COMPACTED/ : /UNCHANGED/);
					assert.equal(h.getPendingResponseCount(), 0);
					assert.equal(h.settingsManager.getCompactionSettings().reserveTokens, PARENT_RESERVE);
					assert.equal(h.eventsOfType("compaction_start").length, 0, "child policy must not mutate parent policy");
				}
			} finally {
				try {
					await h.session.abort();
					await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				} finally {
					h.cleanup();
				}
			}
		} finally {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
	});
}
