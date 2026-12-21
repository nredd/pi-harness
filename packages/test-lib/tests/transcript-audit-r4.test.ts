import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentSessionRuntime, runPrintMode, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import type { ConfigResult, Profile } from "../../subscription-router/src/config.ts";
import { registerCollector } from "../../subscription-router/src/collectors.ts";
import { createSubscriptionRouter } from "../../subscription-router/src/index.ts";
import { type UsageGetOptions, UsageService, type UsageSnapshot } from "../../subscription-router/src/usage.ts";
import { FakeClock } from "../src/clock.ts";
import {
	createHarness,
	createTestUiContext,
	fauxAssistantMessage,
	fauxToolCall,
	registerFauxProvider,
} from "../src/harness.ts";
import { createInteractiveHarness } from "../src/interactive.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";

class Clock extends FakeClock {
	constructor() {
		super(Date.parse("2030-01-01T00:00:00Z"));
	}
}

/** Cached snapshots through production formatting; never fetches or reads credentials. */
class CachedUsage extends UsageService {
	readonly snapshots = new Map<string, UsageSnapshot>();
	constructor(readonly clock: Clock) {
		super({
			now: clock.now,
			fetch: async () => {
				throw new Error("r4 audit must not fetch usage");
			},
			getAccessToken: async () => {
				throw new Error("r4 audit must not read credentials");
			},
		});
	}
	set(provider: string, usedPercent: number, status: UsageSnapshot["status"] = "available"): void {
		this.snapshots.set(provider, {
			provider,
			status,
			windows: [
				{ name: "weekly", usedPercent, scope: "provider", resetAt: this.clock.now() + 3_600_000, durationMs: 3_600_000 },
			],
			retrievedAt: this.clock.now(),
			expiresAt: this.clock.now() + 60_000,
		});
	}
	override peek(provider: string): UsageSnapshot | undefined {
		return this.snapshots.get(provider);
	}
	override async get(_ctx: unknown, provider: string, _options: UsageGetOptions = {}): Promise<UsageSnapshot> {
		return (
			this.peek(provider) ?? {
				provider,
				status: "unavailable",
				windows: [],
				retrievedAt: this.clock.now(),
				expiresAt: this.clock.now(),
			}
		);
	}
}

/** Synthetic chain on a synthetic faux provider; `CachedUsage` never fetches or reads credentials. */
const PROFILE: Profile = { id: "spike", name: "Spike", chain: [{ provider: "spike-a", id: "sonnet-a" }] };

function setup(config?: ConfigResult, extra: Partial<Parameters<typeof createSubscriptionRouter>[0]> = {}) {
	const clock = new Clock();
	const usage = new CachedUsage(clock);
	usage.set("spike-a", 30);
	const faux = registerFauxProvider({ provider: "spike-a", models: [{ id: "sonnet-a" }] });
	const factory = createSubscriptionRouter({
		config: config ?? { ok: true, profiles: [PROFILE] },
		usage,
		now: clock.now,
		...extra,
	});
	return { usage, faux, factory };
}

async function interactive(onTestFinished: (fn: () => void) => void, config?: ConfigResult, collect = true) {
	const root = makeTestTempDir("transcript-r4-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	if (collect) onTestFinished(registerCollector({ provider: "spike-a", kind: "custom", read: async () => ({ windows: [] }) }));
	const { usage, faux, factory } = setup(config);
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		fauxProvider: faux,
		extensionFactories: [factory],
	});
	const requests: { prompt: string; all: string }[] = [];
	const answer = (text: string) => (context: unknown) => {
		requests.push({ prompt: host.harness.session.agent.state.systemPrompt, all: JSON.stringify(context) });
		return fauxAssistantMessage(text);
	};
	const file = () => {
		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		return readFileSync(path, "utf8");
	};
	return { host, manager, usage, faux, requests, answer, file, screen: () => host.viewport().join("\n") };
}

test("/router status: notify row is transient, survives resize, never persisted, never requested", async ({
	onTestFinished,
}) => {
	const t = await interactive(onTestFinished);
	try {
		await t.host.submit("/router status");
		expect(t.screen()).toContain("spike-a");
		expect(t.screen()).toContain("router/spike");
		t.host.resize(90, 30);
		await t.host.settle();
		expect(t.screen()).toContain("spike-a");
		await t.host.submit("/router status");
		t.host.harness.setResponses([t.answer("synthetic-r4-answer")]);
		await t.host.submit("synthetic-r4-question");
		expect(t.screen()).toContain("synthetic-r4-answer");
		const persisted = t.file();
		expect(persisted).not.toContain("router/spike");
		expect(persisted).not.toContain("Cached fresh-dispatch");
		const request = t.requests[0];
		expect(request?.all).not.toContain("router/spike");
		await t.host.harness.session.reload();
		await t.host.settle();
		expect(t.screen()).toContain("synthetic-r4-answer");
		// Observed: stock reload keeps live notification rows (they are not session-derived).
		expect(t.screen()).toContain("router/spike");
	} finally {
		await t.host.dispose();
	}
});

const systemEntries = (raw: string) =>
	raw
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line))
		.filter((entry) => entry.message?.role === "system");

test("before_agent_start usage section: request + stock system-message session entry, never a transcript row", async ({
	onTestFinished,
}) => {
	const t = await interactive(onTestFinished);
	try {
		t.host.harness.setResponses([t.answer("synthetic-r4-answer"), t.answer("synthetic-r4-answer-2")]);
		await t.host.submit("synthetic-r4-question");
		expect(t.requests[0]?.prompt).toContain("Treat usage as decision support");
		expect(t.requests[0]?.prompt).toContain("spike-a");
		expect(t.screen()).not.toContain("Treat usage as decision support");
		// Stock 1.10 persists the whole sectioned system prompt, including `subscription_usage`, as a session entry.
		const first = systemEntries(t.file());
		expect(first.length).toBe(1);
		expect(Object.keys(first[0].message.sections)).toContain("subscription_usage");
		expect(JSON.stringify(first[0].message.sections.subscription_usage)).toContain("Treat usage as decision support");
		// Repeat: rebuilt per turn, never accumulated inside one request.
		await t.host.submit("synthetic-r4-question-2");
		expect(t.requests[1]?.prompt.split("Treat usage as decision support").length).toBe(2);
		expect(t.screen()).not.toContain("Treat usage as decision support");
		// One system message per request: earlier persisted system entries are not replayed.
		expect(t.requests[1]?.all.split('"role":"system"').length).toBe(2);
		expect(t.requests[1]?.all.split("Treat usage as decision support").length).toBe(2);
	} finally {
		await t.host.dispose();
	}
});
