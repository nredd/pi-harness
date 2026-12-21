import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, it } from "vitest";
import { streamToOutputFile, writeInitialEntry } from "../../src/output-file.ts";
import { fauxModelBackend } from "../fixtures/faux-model-backend.ts";
import { registerFauxProvider } from "../fixtures/pi-ai.ts";

async function runScenario(tmp: string, recover: boolean, resume = false) {
	const faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
	const model = faux.getModel();
	const input = join(tmp, "input.txt");
	writeFileSync(input, "synthetic input\n");
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("read", { path: input }, { id: "read-fixed" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("partial report", { stopReason: "error", errorMessage: "overloaded_error" }),
		...(recover ? [fauxAssistantMessage("complete report")] : []),
		...(resume ? [fauxAssistantMessage("resumed report")] : []),
	]);
	const loader = new DefaultResourceLoader({
		cwd: tmp,
		agentDir: tmp,
		systemPromptOverride: () => "Test.",
		appendSystemPromptOverride: () => [],
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await loader.reload();
	const manager = SessionManager.inMemory(tmp);
	const { session } = await createAgentSession({
		cwd: tmp,
		agentDir: tmp,
		model,
		modelRuntime: fauxModelBackend(model).modelRuntime,
		resourceLoader: loader,
		sessionManager: manager,
		settingsManager: SettingsManager.inMemory({
			compaction: { enabled: false },
			retry: { enabled: recover, maxRetries: 1, baseDelayMs: 1 },
		}),
	});
	const path = join(tmp, "agent.output");
	writeInitialEntry(path, "agent", "test", tmp);
	const cleanup = streamToOutputFile(session, path, "agent", tmp);
	try {
		await session.prompt("test");
		cleanup();
		if (resume) {
			const resumeCleanup = streamToOutputFile(session, path, "agent", tmp, session.messages.length);
			try {
				await session.prompt("continue");
			} finally {
				resumeCleanup();
			}
		}
		return {
			history: manager.getEntries(),
			output: readFileSync(path, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line)),
		};
	} finally {
		session.dispose();
		faux.unregister();
	}
}

it("keeps the successful retry after core omits the failed turn", async ({ onTestFinished }) => {
	const { history, output } = await runScenario(makeTestTempDir("retry-output-", onTestFinished), true);
	const messages = history.filter((entry) => entry.type === "message");
	const error = messages.find((entry) => entry.message.role === "assistant" && entry.message.stopReason === "error");
	expect(error).toBeDefined();
	expect(
		history.find(
			(entry) => entry.type === "context_edit" && entry.targetId === error?.id && entry.replacement === null,
		),
	).toBeDefined();
	const native = messages.filter((entry) => ["user", "assistant", "toolResult"].includes(entry.message.role));
	expect(output.map((entry: any) => entry.type)).toEqual(["user", "assistant", "toolResult", "assistant", "assistant"]);
	expect(output.slice(1).map((entry: any) => entry.message)).toEqual(native.slice(1).map((entry) => entry.message));
	expect(output[1].message.content[0].id).toBe("read-fixed");
	expect(output[2].message.toolCallId).toBe("read-fixed");
	expect(output.at(-1).message.stopReason).toBe("stop");
}, 30_000);

it("resumes after a retry without skipping or duplicating recorded turns", async ({ onTestFinished }) => {
	const { history, output } = await runScenario(makeTestTempDir("retry-resume-output-", onTestFinished), true, true);
	const native = history.filter(
		(entry) => entry.type === "message" && ["user", "assistant", "toolResult"].includes(entry.message.role),
	);
	expect(output.map((entry: any) => entry.type)).toEqual([
		"user",
		"assistant",
		"toolResult",
		"assistant",
		"assistant",
		"user",
		"assistant",
	]);
	expect(output.slice(1).map((entry: any) => entry.message)).toEqual(native.slice(1).map((entry) => entry.message));
	expect(output.at(-1).message.content[0].text).toBe("resumed report");
}, 30_000);

it("keeps a terminal error as the last message", async ({ onTestFinished }) => {
	const { output } = await runScenario(makeTestTempDir("terminal-output-", onTestFinished), false);
	expect(output.at(-1).message.stopReason).toBe("error");
	expect(output.at(-1).message.content[0].text).toBe("partial report");
}, 30_000);
