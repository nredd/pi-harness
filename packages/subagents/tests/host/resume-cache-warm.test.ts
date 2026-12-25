/** A finished child stays resumable after Pi refreshes its prompt cache (#2011). */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { nextEvent, toolCall } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage, getMessageText, type Harness } from "@nredd/pi-test-lib/harness";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agentStack, ask, closeAgentStack, jsonFile } from "../../../preset/tests/host/agents-support.ts";
import { WRITER_CLAIM_SUFFIX } from "../../src/transcript-claim.ts";
import { isolateStackHome } from "./support.ts";

/** A short cache lifetime: Pi refreshes at 90% of it, for up to 30 minutes after the last request. */
const TTL_SECONDS = 300;
const REFRESH_MS = TTL_SECONDS * 900;

let home: ReturnType<typeof isolateStackHome>;
let h: Harness | undefined;
beforeEach(() => {
	home = isolateStackHome();
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
});
afterEach(async () => {
	if (h) await closeAgentStack(h);
	h = undefined;
	vi.useRealTimers();
	home.cleanup();
});

/** A stack whose child model has a cache lifetime and prices that make a refresh worth it to Pi. */
async function warmingStack(settings: Record<string, unknown>): Promise<Harness> {
	const stack = await agentStack(home.root, { subagents: { rememberAgents: true } });
	const agentDir = join(home.root, "agent");
	const read = (name: string) => JSON.parse(readFileSync(join(agentDir, name), "utf8"));
	jsonFile(join(agentDir, "settings.json"), { ...read("settings.json"), ...settings });
	const models = read("models.json");
	for (const provider of Object.values(models.providers) as { models: Record<string, unknown>[] }[]) {
		for (const model of provider.models) {
			model.promptCache = { short: TTL_SECONDS };
			model.cost = { input: 1e6, output: 1e6, cacheRead: 1e5, cacheWrite: 1.25e6 };
		}
	}
	jsonFile(join(agentDir, "models.json"), models);
	return stack;
}

/** The finished child's transcript. */
function childTranscript(): string {
	const files = readdirSync(home.root, { recursive: true, encoding: "utf8" })
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => join(home.root, name))
		.filter((path) => readFileSync(path, "utf8").includes("CHILD ANSWER"));
	expect(files).toHaveLength(1);
	return files[0] as string;
}

const refreshes = (file: string) => readFileSync(file, "utf8").split('"kind":"cache_warm"').length - 1;

async function finishChild(stack: Harness): Promise<{ id: string; file: string }> {
	await ask(stack, "general-purpose", [fauxAssistantMessage("CHILD ANSWER")]);
	const end = stack.eventsOfType("tool_execution_end").at(-1);
	const id = /Agent ID: (\S+)/.exec(getMessageText(end?.result))?.[1];
	const result = end?.result as { details?: { agentId?: string } } | undefined;
	return { id: (id ?? result?.details?.agentId) as string, file: childTranscript() };
}

/** Let Pi's own refresh timer come due `count` times. */
async function refresh(stack: Harness, count: number, script = true): Promise<number> {
	const before = stack.faux.state.callCount;
	for (let i = 0; i < count; i++) {
		// During a run the child's own script answers the refresh.
		if (script) stack.setResponses([fauxAssistantMessage("warm")]);
		await vi.advanceTimersByTimeAsync(REFRESH_MS);
	}
	return stack.faux.state.callCount - before;
}

/** Steer the finished child and return the notice of the resume it starts. */
async function steer(stack: Harness, id: string): Promise<string> {
	let notice = "";
	const settled = nextEvent(stack, (event) => {
		if (
			event.type === "message_end" &&
			event.message.role === "custom" &&
			event.message.customType === "subagent-notification"
		) {
			notice = getMessageText(event.message);
		}
		return notice !== "" && event.type === "agent_settled";
	});
	const reply = (ctx: { messages: unknown[] }) =>
		fauxAssistantMessage(ctx.messages.some((m) => getMessageText(m) === "and then?") ? "SECOND ANSWER" : "OK");
	stack.setResponses([toolCall("steer_subagent", { agent_id: id, message: "and then?" }), reply, reply, reply]);
	await stack.session.prompt("steer it");
	await settled;
	return notice;
}

it("resumes a child after any number of refreshes", async () => {
	h = await warmingStack({ cacheWarming: "idle" });
	const { id, file } = await finishChild(h);
	expect(await refresh(h, 3)).toBe(3);
	expect(refreshes(file)).toBe(3);
	expect(await steer(h, id)).toContain("SECOND ANSWER");
	// The resumed run is watched again, and so is what it is refreshed with afterwards.
	expect(await refresh(h, 1)).toBe(1);
	expect(await steer(h, id)).toContain("SECOND ANSWER");
});

it("still refuses a foreign write between two refreshes, and stops refreshing", async () => {
	h = await warmingStack({ cacheWarming: "idle" });
	const { id, file } = await finishChild(h);
	await refresh(h, 1);
	appendFileSync(file, '{"type":"custom","id":"foreign","parentId":null,"customType":"other"}\n');
	expect(await refresh(h, 2)).toBe(0);
	expect(refreshes(file)).toBe(1);
	const notice = await steer(h, id);
	expect(notice).toContain("modified by another process since it last settled");
	expect(notice).not.toContain("SECOND ANSWER");
});

it("sends no refresh for a finished child when cache warming is not configured", async () => {
	h = await warmingStack({});
	const { id, file } = await finishChild(h);
	expect(await refresh(h, 2)).toBe(0);
	expect(refreshes(file)).toBe(0);
	expect(await steer(h, id)).toContain("SECOND ANSWER");
});

const holder = () => JSON.stringify({ pid: process.ppid, host: hostname() });

it("sends no refresh while another process holds the finished child's transcript", async () => {
	h = await warmingStack({ cacheWarming: "idle" });
	const { id, file } = await finishChild(h);
	const claim = `${file}${WRITER_CLAIM_SUFFIX}`;
	writeFileSync(claim, holder());
	expect(await refresh(h, 2)).toBe(0);
	unlinkSync(claim);
	expect(await steer(h, id)).toContain("SECOND ANSWER");
});

it("still refreshes a child whose run is under way", async () => {
	h = await warmingStack({});
	let during = 0;
	await ask(h, "general-purpose", [
		// The first request has no prompt size yet, so Pi only warms from the second one on.
		toolCall("bash", { command: "true" }),
		async () => {
			during = await refresh(h as Harness, 1, false);
			return fauxAssistantMessage("CHILD ANSWER");
		},
		fauxAssistantMessage("warm"),
	]);
	expect(during).toBe(1);
});

it.each([
	["another process takes the claim", (file: string) => writeFileSync(`${file}${WRITER_CLAIM_SUFFIX}`, holder())],
	["another process writes", (file: string) => appendFileSync(file, "foreign\n")],
])("appends no refresh when %s while the request is out", async (_case, interfere) => {
	h = await warmingStack({ cacheWarming: "idle" });
	const { file } = await finishChild(h);
	const before = h.faux.state.callCount;
	h.setResponses([
		() => {
			interfere(file);
			return fauxAssistantMessage("warm");
		},
	]);
	await vi.advanceTimersByTimeAsync(REFRESH_MS);
	expect(h.faux.state.callCount - before).toBe(1);
	expect(refreshes(file)).toBe(0);
});

it("records usage a child extension reports before its first run settles", async () => {
	h = await warmingStack({});
	const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 };
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	const record = { kind: "from-session-start", provider: "faux", model: "faux-1", usage: { ...usage, cost } };
	const dir = join(home.root, "agent", "extensions");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "usage.ts"),
		`export default (pi) => { pi.on("session_start", () => pi.appendUsage(${JSON.stringify(record)})); };\n`,
	);
	const { file } = await finishChild(h);
	expect(readFileSync(file, "utf8")).toContain('"kind":"from-session-start"');
});
