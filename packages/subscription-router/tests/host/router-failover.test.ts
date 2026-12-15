/** Same-agent failover through the real Agent tool, routed tier and disk-loaded child router. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { toolCalls } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { afterEach, expect, it } from "vitest";
import { answer, ScenarioSession, spawn } from "../../../../packages/subagents/tests/fixtures/scenario-session.ts";
import { ProviderDenialLatch } from "../../../../packages/subscription-router/src/exhaustion.ts";
import {
	createSubscriptionRouter,
	type SubscriptionRouterOptions,
} from "../../../../packages/subscription-router/src/index.ts";
import { CachedUsage, Clock } from "../../../../packages/subscription-router/tests/fixtures/router.ts";

let fixture: ScenarioSession | undefined;
afterEach(async () => {
	await fixture?.dispose();
	Reflect.deleteProperty(globalThis, Symbol.for("pi-harness:tier-router"));
	Reflect.deleteProperty(globalThis, Symbol.for("pi-subagents:manager"));
	Reflect.deleteProperty(globalThis, "__routerMutation");
});

it("a routed @deep child retains its mutation and identity when the failed member retries", async () => {
	fixture = new ScenarioSession({
		modelTiers: { deep: ["router/deep"] },
		modelResolution: { onUnmapped: "error", onUnavailable: "error" },
	});
	const clock = new Clock();
	const usage = new CachedUsage(clock);
	usage.set("child-a", 0);
	usage.set("child-b", 0);
	const tracker = new ProviderDenialLatch();
	const options: SubscriptionRouterOptions = {
		config: {
			ok: true,
			profiles: [
				{
					id: "deep",
					name: "Deep",
					chain: [
						{ provider: "child-a", id: "first" },
						{ provider: "child-b", id: "second", thinking: "high" },
					],
				},
			],
		},
		usage,
		tracker,
		now: clock.now,
	};
	Reflect.set(globalThis, Symbol.for("pi-harness:tier-router"), options);
	writeFileSync(
		join(fixture.agentDir, "settings.json"),
		JSON.stringify({
			extensions: [fileURLToPath(new URL("./fixtures/tier-router.ts", import.meta.url))],
			// Retry remains on the failed member (cuts R2-R6, #1715).
			retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 },
		}),
	);
	const target = join(fixture.root, "mutation.txt");
	let effects = 0;
	Reflect.set(globalThis, "__routerMutation", async () => {
		effects++;
		writeFileSync(target, `effect-${effects}`);
		return { content: [{ type: "text", text: "retained-mutation-result" }], details: undefined };
	});
	const extensions = join(fixture.cwd, ".pi", "extensions");
	mkdirSync(extensions, { recursive: true });
	writeFileSync(
		join(extensions, "mutate.ts"),
		'export default pi => pi.registerTool({ name: "mutate", label: "mutate", description: "Mutate a disposable file", parameters: { type: "object", properties: {} }, execute: globalThis.__routerMutation });\n',
	);
	const a = fixture.physical("child-a", "first", [
		fauxAssistantMessage(fauxToolCall("mutate", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "429 Too Many Requests: rate_limit_error",
			timestamp: clock.now(),
		}),
		(context) => {
			expect(context.messages).toContainEqual(expect.objectContaining({ role: "toolResult", toolName: "mutate" }));
			return answer("A retained the result");
		},
	]);
	const b = fixture.physical(
		"child-b",
		"second",
		[
			(context) => {
				expect(context.messages).toContainEqual(
					expect.objectContaining({
						role: "toolResult",
						toolName: "mutate",
						content: [{ type: "text", text: "retained-mutation-result" }],
					}),
				);
				return answer("B retained the result");
			},
		],
		true,
	);
	const h = await fixture.start({ noRouter: true, factories: [createSubscriptionRouter(options)] });
	h.setResponses([toolCalls(spawn("routed child", { model: "@deep" })), answer("SPAWNED"), answer("NOTED")]);
	await h.session.prompt("start one routed child");
	const result = h.session.messages.find((message) => message.role === "toolResult" && message.toolName === "Agent");
	const id =
		result?.role === "toolResult"
			? result.content.find((part) => part.type === "text")?.text.match(/Agent ID: (\S+)/)?.[1]
			: undefined;
	if (!id) throw new Error("Missing real child ID");
	const record = fixture.record(id);
	await record.promise;
	const session = record.session;
	if (!session) throw new Error("Missing active child session");
	const sessionId = session.sessionId;
	const active = session.getActiveToolNames();
	expect(active).toContain("mutate");
	await record.promise;
	expect(fixture.record(id)).toBe(record);
	expect(record.session).toBe(session);
	expect(session.sessionId).toBe(sessionId);
	expect(session.model).toMatchObject({ provider: "router", id: "deep" });
	expect(session.getActiveToolNames()).toEqual(active);
	expect(record).toMatchObject({
		status: "completed",
		result: "A retained the result",
		invocation: { modelId: "child-a/first" },
	});
	expect(effects).toBe(1);
	expect(readFileSync(target, "utf8")).toBe("effect-1");
	expect([a.state.callCount, b.state.callCount]).toEqual([3, 0]);
	expect(session.messages.at(-1)).toMatchObject({
		role: "assistant",
		provider: "child-a",
		model: "first",
	});
	expect(session.sessionManager.getBranch().filter((entry) => entry.type === "model_change")).toHaveLength(1);
});
