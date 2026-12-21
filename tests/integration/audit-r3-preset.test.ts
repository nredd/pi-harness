import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { fauxAssistantMessage, registerFauxProvider } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import { createExpandedFooter } from "../../packages/preset/src/index.ts";
import { createSubscriptionRouter } from "../../packages/subscription-router/src/index.ts";
import {
	type UsageGetOptions,
	UsageService,
	type UsageSnapshot,
} from "../../packages/subscription-router/src/usage.ts";

const marker = "preset:footer-request";

test("real subscription-router answers preset footer router:rpc:usage without transcript or request leak", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-r3-real-router-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const clock = new FakeClock(Date.parse("2030-01-01T00:00:00Z"));
	class CachedUsage extends UsageService {
		readonly snapshots = new Map<string, UsageSnapshot>();
		constructor() {
			super({
				now: clock.now,
				fetch: async () => {
					throw new Error("audit must not fetch usage");
				},
				getAccessToken: async () => {
					throw new Error("audit must not read credentials");
				},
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
					retrievedAt: clock.now(),
					expiresAt: clock.now(),
				}
			);
		}
	}
	const usage = new CachedUsage();
	usage.snapshots.set("synthetic-quota", {
		provider: "synthetic-quota",
		status: "available",
		windows: [
			{
				name: "weekly",
				usedPercent: 42,
				scope: "provider",
				resetAt: clock.now() + 3_600_000,
				durationMs: 3_600_000,
			},
		],
		retrievedAt: clock.now(),
		expiresAt: clock.now() + 60_000,
	});
	const faux = registerFauxProvider({ provider: "synthetic-quota", models: [{ id: "synth-1" }] });
	onTestFinished(() => faux.unregister());
	const router = createSubscriptionRouter({
		now: clock.now,
		usage,
		config: {
			ok: true,
			profiles: [{ id: "default", name: "Default", chain: [{ provider: "synthetic-quota", id: "synth-1" }] }],
			providers: {
				"synthetic-quota": {
					label: { full: "SynthQuota", compact: "SQ" },
				},
			},
			auto: true,
		},
	});
	const settings: NonNullable<Parameters<typeof createInteractiveHarness>[0]["settings"]> & {
		piHarness: { footer: string };
	} = { piHarness: { footer: "full" } };
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		fauxProvider: faux,
		columns: 120,
		settings,
		extensionFactories: [createExpandedFooter({ clock }), router],
	});
	let outgoing = "";
	faux.setResponses([
		(context) => {
			outgoing = JSON.stringify(context);
			return fauxAssistantMessage("synthetic-router-footer-answer");
		},
	]);
	try {
		await host.settle();
		clock.advance(0);
		await host.settle();
		await vi.waitFor(
			async () => {
				await host.settle();
				expect(host.viewport().join("\n")).toContain("58%");
			},
			{ timeout: 5_000, interval: 20 },
		);
		await host.submit("synthetic-router-footer-question");
		expect(host.viewport().join("\n")).toContain("synthetic-router-footer-answer");
		expect(host.viewport().join("\n")).not.toContain("router:rpc:usage");
		expect(outgoing).not.toContain("router:rpc:usage");
		expect(outgoing).not.toContain(marker);
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		const persisted = readFileSync(file, "utf8");
		expect(persisted).not.toContain("router:rpc:usage");
		await host.harness.session.reload();
		clock.advance(0);
		await host.settle();
		expect(host.viewport().join("\n")).toContain("58%");
	} finally {
		await host.dispose();
	}
}, 20_000);
