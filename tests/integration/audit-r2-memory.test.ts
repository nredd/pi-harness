/** r2 transcript audit: memory + plan-mode + todo per-turn trigger-order composition in the stock TUI host. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { openProbe } from "@nredd/pi-test-lib/probe";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import registerMemory, {
	_clearEmbedInFlight,
	_clearQmdStatusCaches,
	_clearUpdateTimer,
	_resetBaseDir,
	_resetExecFileForTest,
	_resetMemorySnapshot,
	_setBaseDir,
	_setExecFileForTest,
	_setQmdAvailable,
} from "../../packages/memory/src/index.ts";
import planMode from "../../packages/plan-mode/src/plan-mode.ts";
import todo from "../../packages/todo/src/index.ts";

vi.setConfig({ testTimeout: 60_000 });

function useMemoryDir(): { dir: string; teardown: () => void } {
	const { dir, remove } = makeOwnedTempDir("pi-memory-r2-");
	_setBaseDir(dir);
	_setQmdAvailable(false);
	_clearQmdStatusCaches();
	_clearEmbedInFlight();
	_resetMemorySnapshot();
	return {
		dir,
		teardown() {
			_clearUpdateTimer();
			_resetExecFileForTest();
			_setQmdAvailable(false);
			_clearQmdStatusCaches();
			_clearEmbedInFlight();
			_resetBaseDir();
			remove();
		},
	};
}

function stubQmd(handler: (args: readonly string[]) => { error?: Error; stdout?: string } = () => ({})) {
	_setExecFileForTest(((_file: string, args: readonly string[], _options: unknown, callback: never) => {
		const reply = handler(args);
		(callback as (e: Error | null, o: string, s: string) => void)(reply.error ?? null, reply.stdout ?? "", "");
	}) as never);
}

const NO_QMD = () => stubQmd(() => ({ error: new Error("missing qmd") }));

let memory: ReturnType<typeof useMemoryDir>;
beforeEach(() => {
	memory = useMemoryDir();
	vi.stubEnv("PI_MEMORY_NO_SEARCH", "1");
});
afterEach(() => {
	memory.teardown();
	vi.unstubAllEnvs();
});

test("per-turn block keeps the real trigger last: plan-mode stale handoff and todo settle reminder still fire", async ({
	onTestFinished,
}) => {
	NO_QMD();
	vi.stubEnv("PI_MEMORY_SNAPSHOT", "per-turn");
	writeFileSync(join(memory.dir, "MEMORY.md"), "per-turn-combo-r2\n");
	const probe = await openProbe(onTestFinished, [registerMemory, planMode, todo], {
		toolNames: ["update_steps"],
	});
	await probe.host.settle();
	const { session } = probe.host.harness;
	// todo: a step left in_progress -> settle reminder continues the turn and must be expanded in the last position
	probe.host.harness.setResponses([
		(c) => {
			probe.record(c);
			return toolCall("update_steps", { steps: [{ title: "combo-step", status: "in_progress" }] } as never);
		},
		(c) => {
			probe.record(c);
			return fauxAssistantMessage("first-stop");
		},
		(c) => {
			probe.record(c);
			return fauxAssistantMessage("second-stop");
		},
	]);
	await probe.host.submit("combo");
	expect(probe.requests).toHaveLength(3);
	// inside the tool loop (before agent_end), the per-turn block appears once and tool call/result stay adjacent
	const second = JSON.parse(probe.requests[1] ?? "{}").messages as Array<{ role: string; content: unknown }>;
	expect(JSON.stringify(second)).toContain("per-turn-combo-r2");
	expect(JSON.stringify(second).split("per-turn-combo-r2").length - 1).toBe(1);
	const secondCallAt = second.findIndex((m) => m.role === "assistant" && JSON.stringify(m).includes("update_steps"));
	expect(second[secondCallAt + 1]?.role).toBe("toolResult");
	// settle continuation runs after agent_end cleared the previous request's per-turn block; reminder stays last
	const third = JSON.parse(probe.requests[2] ?? "{}").messages as Array<{ role: string; content: unknown }>;
	const last = JSON.stringify(third.at(-1));
	expect(last).toContain("These steps are still marked");
	expect(JSON.stringify(third)).not.toContain("per-turn-combo-r2");
	// tool call and its result stay adjacent
	const callAt = third.findIndex((m) => m.role === "assistant" && JSON.stringify(m).includes("update_steps"));
	expect(third[callAt + 1]?.role).toBe("toolResult");
	// plan-mode: a stale auto-handoff trigger is neutralized in the last position, memory sits before it
	probe.answer("handoff-seen");
	await session.sendCustomMessage(
		{ customType: "plan-mode-auto-handoff", content: "STALE-HANDOFF-r2", display: false, details: { generation: 1 } },
		{ triggerTurn: true },
	);
	await probe.host.settle();
	const handoff = JSON.parse(probe.requests.at(-1) ?? "{}").messages as Array<{ role: string; content: unknown }>;
	expect(JSON.stringify(handoff.at(-1))).toContain("transition superseded");
	expect(JSON.stringify(handoff)).not.toContain("STALE-HANDOFF-r2");
	expect(JSON.stringify(handoff.at(-2))).toContain("per-turn-combo-r2");
});
