import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, expect, it, vi } from "vitest";
import { CredentialDomains, domainId } from "../src/credential-domain.ts";
import { ExhaustionTracker } from "../src/exhaustion.ts";
import { type RegistryContext, UsageService } from "../src/usage.ts";

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const MODEL = { provider: "anthropic", id: "claude-sonnet-5" };
const EXHAUSTED = { block: true, window: "five_hour", scope: "provider", resetAt: NOW + 30 * MINUTE } as const;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

/** Registry double whose credentials can be switched or removed mid-test. */
function registry(tokens: Record<string, string | undefined>): { ctx: RegistryContext; tokens: typeof tokens } {
	const ctx = {
		modelRegistry: { getApiKeyForProvider: async (provider: string) => tokens[provider] },
	} as unknown as RegistryContext;
	return { ctx, tokens };
}

/** Unsigned JWT carrying the Codex principal and account claims; only the claims matter. */
function codexToken(principal: string, account: string, nonce: string): string {
	const claims = { sub: principal, "https://api.openai.com/auth": { chatgpt_account_id: account }, nonce };
	return ["e30", Buffer.from(JSON.stringify(claims)).toString("base64url"), "sig"].join(".");
}

function domains(denialRoot?: string, fetchImpl?: typeof fetch) {
	return new CredentialDomains({
		now: () => NOW,
		denialRoot,
		createUsage: fetchImpl ? (transport) => new UsageService({ ...transport, fetch: fetchImpl }) : undefined,
	});
}

const usageBody = () =>
	Response.json({ five_hour: { utilization: 20, resets_at: new Date(NOW + 60 * MINUTE).toISOString() } });

describe("domainId", () => {
	it("separates provider, collector and credential, and never embeds the token", () => {
		const base = domainId("anthropic", "anthropic", "token-a");
		expect(domainId("anthropic", "anthropic", "token-b")).not.toBe(base);
		expect(domainId("anthropic", "custom", "token-a")).not.toBe(base);
		expect(domainId("other", "anthropic", "token-a")).not.toBe(base);
		expect(base).toMatch(/^[0-9a-f]{64}$/);
		expect(base).not.toContain("token-a");
	});

	it("keeps one Codex account across token refresh but splits accounts and principals", () => {
		const first = domainId("openai-codex", "openai-codex", codexToken("user", "acct", "1"));
		expect(domainId("openai-codex", "openai-codex", codexToken("user", "acct", "2"))).toBe(first);
		expect(domainId("openai-codex", "openai-codex", codexToken("user", "other", "1"))).not.toBe(first);
		expect(domainId("openai-codex", "openai-codex", codexToken("someone", "acct", "1"))).not.toBe(first);
	});

	it("falls back to the token for a Codex credential without account claims", () => {
		const [first, second] = ["opaque-1", "opaque-2"].map((token) => domainId("openai-codex", "openai-codex", token));
		expect(first).not.toBe(second);
	});
});

describe("CredentialDomains", () => {
	it("keeps marks, and durable denials, per credential of one provider", async ({ onTestFinished }) => {
		const root = makeTestTempDir("router-domains-", onTestFinished);
		const denials = join(root, "provider-denials");
		const { ctx, tokens } = registry({ anthropic: "token-a" });
		const registryA = domains(denials);
		const a = await registryA.scopeFor(ctx, ["anthropic"]);
		a.tracker.record(MODEL, EXHAUSTED);
		expect(a.tracker.blocking(MODEL)).toBeDefined();
		expect(a.tracker.deny("anthropic")).toBe(true);

		tokens.anthropic = "token-b";
		const b = await registryA.scopeFor(ctx, ["anthropic"]);
		expect(b.tracker.blocking(MODEL)).toBeUndefined();
		expect(b.tracker.isDenied("anthropic")).toBe(false);
		expect(b.tracker.active()).toEqual([]);

		// A restarted process re-derives the same domains from disk: the denial follows credential A only.
		const restarted = domains(denials);
		tokens.anthropic = "token-a";
		expect((await restarted.scopeFor(ctx, ["anthropic"])).tracker.isDenied("anthropic")).toBe(true);
		tokens.anthropic = "token-b";
		expect((await restarted.scopeFor(ctx, ["anthropic"])).tracker.isDenied("anthropic")).toBe(false);
	});

	it("returns the same domain, and so shares state, for an unchanged credential", async () => {
		const { ctx } = registry({ anthropic: "token-a" });
		const registryA = domains();
		const first = await registryA.scopeFor(ctx, ["anthropic"]);
		first.tracker.record(MODEL, EXHAUSTED);
		const second = await registryA.scopeFor(ctx, ["anthropic"]);
		expect(second.bundle("anthropic")).toBe(first.bundle("anthropic"));
		expect(second.tracker.blocking(MODEL)).toBeDefined();
	});

	it("never reads or caches a credential that is not the domain's", async () => {
		const fetchImpl = vi.fn(async () => usageBody());
		const { ctx, tokens } = registry({ anthropic: "token-a" });
		const registryA = domains(undefined, fetchImpl as unknown as typeof fetch);
		const scopeA = await registryA.scopeFor(ctx, ["anthropic"]);
		tokens.anthropic = "token-b";
		// Scope A resolved before the rotation: its read must fail rather than store B's quota under A.
		const stale = await scopeA.usage.get(ctx, "anthropic");
		expect(stale.status).not.toBe("available");
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(scopeA.usage.peek("anthropic")).toBeUndefined();
		const scopeB = await registryA.scopeFor(ctx, ["anthropic"]);
		expect((await scopeB.usage.get(ctx, "anthropic")).status).toBe("available");
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(scopeA.usage.peek("anthropic")).toBeUndefined();
	});

	it("reuses one cached read across scopes of the same credential", async () => {
		const fetchImpl = vi.fn(async () => usageBody());
		const { ctx } = registry({ anthropic: "token-a" });
		const registryA = domains(undefined, fetchImpl as unknown as typeof fetch);
		await (await registryA.scopeFor(ctx, ["anthropic"])).usage.get(ctx, "anthropic");
		await (await registryA.scopeFor(ctx, ["anthropic"])).usage.get(ctx, "anthropic");
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});

	it("records no mark without an established credential and never feeds a resolved domain", async () => {
		const { ctx, tokens } = registry({ anthropic: undefined });
		const registryA = domains();
		const unresolved = await registryA.scopeFor(ctx, ["anthropic"]);
		expect(unresolved.bundle("anthropic").resolved).toBe(false);
		expect(unresolved.tracker.record(MODEL, EXHAUSTED)).toBeUndefined();
		expect(unresolved.tracker.blocking(MODEL)).toBeUndefined();
		unresolved.tracker.deny("anthropic");
		expect(unresolved.tracker.isDenied("anthropic")).toBe(true);
		tokens.anthropic = "token-a";
		expect((await registryA.scopeFor(ctx, ["anthropic"])).tracker.isDenied("anthropic")).toBe(false);
	});

	it("treats a failing or empty credential lookup as unresolved", async () => {
		const failing = {
			modelRegistry: { getApiKeyForProvider: async () => Promise.reject(new Error("locked")) },
		} as unknown as RegistryContext;
		const scope = await domains().scopeFor(failing, ["anthropic"]);
		expect(scope.bundle("anthropic").resolved).toBe(false);
		const { ctx } = registry({ anthropic: "" });
		expect((await domains().scopeFor(ctx, ["anthropic"])).bundle("anthropic").resolved).toBe(false);
	});

	it("resolves a provider outside the scope to its unresolved domain", async () => {
		const { ctx } = registry({ anthropic: "token-a", "openai-codex": "token-c" });
		const scope = await domains().scopeFor(ctx, ["anthropic"]);
		expect(scope.bundle("openai-codex").resolved).toBe(false);
	});

	it("fails closed on unattributable legacy provider markers until an explicit reset", async ({ onTestFinished }) => {
		const root = makeTestTempDir("router-domains-", onTestFinished);
		const denials = join(root, "provider-denials");
		mkdirSync(denials, { recursive: true });
		writeFileSync(join(denials, sha("anthropic")), "");
		const { ctx } = registry({ anthropic: "token-a" });
		const registryA = domains(denials);
		const scope = await registryA.scopeFor(ctx, ["anthropic"]);
		expect(scope.tracker.isDenied("anthropic")).toBe(true);
		expect(scope.tracker.isDenied("openai-codex")).toBe(false);
		expect(registryA.deniedAnywhere("anthropic")).toBe(true);
		registryA.clearAll();
		expect(existsSync(denials)).toBe(false);
		expect(scope.tracker.isDenied("anthropic")).toBe(false);
	});

	it("reports a denial in any credential's domain for the cold admission window", async ({ onTestFinished }) => {
		const root = makeTestTempDir("router-domains-", onTestFinished);
		const denials = join(root, "provider-denials");
		const { ctx } = registry({ anthropic: "token-a" });
		const writer = domains(denials);
		expect(writer.deniedAnywhere("anthropic")).toBe(false);
		(await writer.scopeFor(ctx, ["anthropic"])).tracker.deny("anthropic");
		expect(domains(denials).deniedAnywhere("anthropic")).toBe(true);
		expect(domains(denials).deniedAnywhere("openai-codex")).toBe(false);
	});

	it("clears every loaded domain and every durable marker on reset", async ({ onTestFinished }) => {
		const root = makeTestTempDir("router-domains-", onTestFinished);
		const denials = join(root, "provider-denials");
		const { ctx, tokens } = registry({ anthropic: "token-a" });
		const registryA = domains(denials);
		const a = await registryA.scopeFor(ctx, ["anthropic"]);
		a.tracker.deny("anthropic");
		a.tracker.record(MODEL, EXHAUSTED);
		a.history("anthropic").succeeded(MODEL, NOW);
		tokens.anthropic = "token-b";
		(await registryA.scopeFor(ctx, ["anthropic"])).tracker.deny("anthropic");
		expect(readdirSync(denials)).toHaveLength(2);
		registryA.clearAll();
		expect(existsSync(denials)).toBe(false);
		expect(a.tracker.isDenied("anthropic")).toBe(false);
		expect(a.tracker.blocking(MODEL)).toBeUndefined();
	});

	it("keeps a denial on disk when its domain is evicted", async ({ onTestFinished }) => {
		const root = makeTestTempDir("router-domains-", onTestFinished);
		const denials = join(root, "provider-denials");
		const { ctx, tokens } = registry({ anthropic: "token-0" });
		const registryA = domains(denials);
		(await registryA.scopeFor(ctx, ["anthropic"])).tracker.deny("anthropic");
		for (let rotation = 1; rotation <= 9; rotation++) {
			tokens.anthropic = `token-${rotation}`;
			await registryA.scopeFor(ctx, ["anthropic"]);
		}
		tokens.anthropic = "token-0";
		expect((await registryA.scopeFor(ctx, ["anthropic"])).tracker.isDenied("anthropic")).toBe(true);
	});

	it("exposes only each provider's current domain to the view", async () => {
		const fetchImpl = vi.fn(async () => usageBody());
		const { ctx, tokens } = registry({ anthropic: "token-a" });
		const registryA = domains(undefined, fetchImpl as unknown as typeof fetch);
		const listener = vi.fn();
		registryA.trackerView.subscribe(listener);
		const a = await registryA.scopeFor(ctx, ["anthropic"]);
		await a.usage.get(ctx, "anthropic");
		a.tracker.record(MODEL, EXHAUSTED);
		expect(registryA.usageView.cachedSnapshots()).toHaveLength(1);
		expect(registryA.trackerView.active()).toHaveLength(1);
		expect(listener).toHaveBeenCalled();
		tokens.anthropic = "token-b";
		await registryA.scopeFor(ctx, ["anthropic"]);
		expect(registryA.usageView.cachedSnapshots()).toEqual([]);
		expect(registryA.trackerView.active()).toEqual([]);
	});

	it("scopes embedded dependencies as one fixed domain", () => {
		const tracker = new ExhaustionTracker(() => NOW);
		const usage = new UsageService({ fetch, now: () => NOW, getAccessToken: async () => "omit-credential" });
		const fixed = CredentialDomains.fixed(usage, tracker, () => NOW);
		const scope = fixed.fixedScope;
		expect(scope?.bundle("anything").tracker).toBe(tracker);
		scope?.tracker.record(MODEL, EXHAUSTED);
		expect(tracker.blocking(MODEL)).toBeDefined();
		expect(scope?.tracker.record({ provider: "openai-codex", id: "x" }, EXHAUSTED)).toBeDefined();
	});

	it("drops a domain whose collector binding changed and keeps the rest", async () => {
		const { ctx } = registry({ anthropic: "token-a", "openai-codex": codexToken("user", "acct", "1") });
		const registryA = domains();
		const before = await registryA.scopeFor(ctx, ["anthropic", "openai-codex"]);
		registryA.configure({ anthropic: { collector: { id: "elsewhere" } } } as never);
		const after = await registryA.scopeFor(ctx, ["anthropic", "openai-codex"]);
		expect(after.bundle("anthropic")).not.toBe(before.bundle("anthropic"));
		expect(after.bundle("openai-codex")).toBe(before.bundle("openai-codex"));
	});

	it("treats a credential lookup that does not answer in time as unresolved", async () => {
		const stuck = {
			modelRegistry: { getApiKeyForProvider: () => new Promise<string>(() => {}) },
		} as unknown as RegistryContext;
		const slow = new CredentialDomains({ now: () => NOW, lookupTimeoutMs: 1 });
		expect((await slow.scopeFor(stuck, ["anthropic"])).bundle("anthropic").resolved).toBe(false);
	});

	it("formats through any domain of the scope when no provider is given", async () => {
		const { ctx } = registry({ anthropic: "token-a" });
		const scope = await domains().scopeFor(ctx, ["anthropic"]);
		expect(scope.usage.format(undefined)).toBe("usage unavailable (not checked)");
		expect(scope.usage.formatForPrompt(undefined)).toBe("usage unavailable");
		expect(scope.bundles()).toHaveLength(1);
		expect(scope.usage.decisionFor(MODEL)).toEqual({ block: false });
		scope.usage.observeResets("anthropic");
		scope.usage.invalidate?.("anthropic");
		scope.usage.stopReads?.("anthropic");
	});
});

