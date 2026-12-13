import { EventEmitter } from "node:events";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { CredentialDomains } from "../src/credential-domain.ts";
import { PROVIDER_DENIED } from "../src/exhaustion.ts";
import subscriptionRouter from "../src/index.ts";

vi.mock("../src/config.ts", async (original) => ({
	...(await original<typeof import("../src/config.ts")>()),
	loadConfig: vi.fn(async () => ({ ok: true, profiles: [] })),
}));

const SHARED_KEY = Symbol.for("pi-subscription-router.shared.v2");
const host = globalThis as typeof globalThis & { [SHARED_KEY]?: unknown };
const T0 = 1_700_000_000_000;

/** Process-wide credential domains over a switchable credential, driven through the real extension. */
async function harness() {
	vi.mocked(loadConfig).mockResolvedValue({ ok: true, profiles: [] });
	const credentials = { anthropic: "token-a" };
	const domains = new CredentialDomains({ now: () => T0 });
	host[SHARED_KEY] = { domains, codex: new Map() };
	const events = new EventEmitter();
	const recording = createRecordingPi({
		overrides: {
			registerVirtualModel: vi.fn(),
			events: {
				on: (name, handler) => {
					events.on(name, handler);
					return () => void events.off(name, handler);
				},
				emit: (name, data) => void events.emit(name, data),
			},
		},
	});
	await subscriptionRouter(recording.pi);
	const ctx = {
		scopedModels: [],
		ui: { notify: vi.fn() },
		modelRegistry: { getApiKeyForProvider: async (provider: string) => credentials[provider as "anthropic"] },
	} as unknown as ExtensionContext;
	await recording.handlers.get("session_start")?.[0]?.({}, ctx);
	let nextId = 0;
	const admit = (model: string) =>
		new Promise<{ data: unknown }>((resolve) => {
			const requestId = String(++nextId);
			events.once(`router:rpc:admit:reply:${requestId}`, resolve);
			events.emit("router:rpc:admit", { model, requestId });
		});
	const denied = {
		role: "assistant",
		stopReason: "error",
		provider: "anthropic",
		errorMessage: "403: Service denied for this credential.",
		timestamp: T0,
	};
	const messageEnd = (message: unknown) => recording.handlers.get("message_end")?.[0]?.({ message }, ctx);
	return { credentials, admit, denied, messageEnd };
}

afterEach(() => {
	delete host[SHARED_KEY];
});

it("latches a denial for the credential that earned it, not for another account of the provider", async () => {
	const h = await harness();
	expect(await h.messageEnd(h.denied)).toMatchObject({ message: { errorMessage: PROVIDER_DENIED } });
	expect((await h.admit("anthropic/sonnet")).data).toMatchObject({ ok: false, wait: false });

	h.credentials.anthropic = "token-b";
	expect((await h.admit("anthropic/sonnet")).data).toMatchObject({ ok: true });
	// The second account's own denial is first for it, then latches independently.
	expect(await h.messageEnd(h.denied)).toMatchObject({ message: { errorMessage: PROVIDER_DENIED } });

	h.credentials.anthropic = "token-a";
	expect(await h.messageEnd(h.denied)).toMatchObject({ message: { errorMessage: "Provider request stopped." } });
	expect((await h.admit("anthropic/sonnet")).data).toMatchObject({ ok: false });
});

it("refuses a denial in any domain before a session registry can resolve a credential", async () => {
	const h = await harness();
	await h.messageEnd(h.denied);
	// A new process view with no registry: denial of one domain refuses the provider (fail closed).
	const events = new EventEmitter();
	const cold = createRecordingPi({
		overrides: {
			registerVirtualModel: vi.fn(),
			events: {
				on: (name, handler) => {
					events.on(name, handler);
					return () => void events.off(name, handler);
				},
				emit: (name, data) => void events.emit(name, data),
			},
		},
	});
	await subscriptionRouter(cold.pi);
	const reply = new Promise<{ data: unknown }>((resolve) => events.once("router:rpc:admit:reply:cold", resolve));
	events.emit("router:rpc:admit", { model: "anthropic/sonnet", requestId: "cold" });
	expect((await reply).data).toMatchObject({ ok: false, wait: false });
});
