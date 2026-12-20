/**
 * A provider limit the router is never told (#1873): `HiddenLimit` is the provider's side, `hiddenLimitRouter` is
 * the real extension routing fresh prompts into it and hearing every outcome at `message_end`.
 *
 * `HiddenLimit` is pure: no timers, no I/O, one injected clock. Nothing here knows the router, so a real-session
 * test can wrap the same object in a stock `FauxResponseFactory` (answer on `ok`, an error reply carrying `refusal`
 * otherwise). The refusal is composed by stock Pi's `formatProviderError`, which `@earendil-works/pi-ai` exports as
 * `utils/error-body`, in the unprefixed `<status>: <body>` form.
 */
import { type Api, fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
import { formatProviderError } from "@earendil-works/pi-ai/utils/error-body";
import type {
	ExtensionCommandContext,
	ExtensionContext,
	ModelRoute,
	ModelRouteRequest,
} from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import type { Profile, ProviderConfig } from "../../src/config.ts";
import { AllowanceCooldown } from "../../src/exhaustion.ts";
import { createSubscriptionRouter } from "../../src/index.ts";
import { VirtualUsageLedger, type VirtualUsagePersisted } from "../../src/virtual-usage.ts";
import { CachedUsage, Clock } from "./router.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** How a provider names a period of this many hours; any other whole number of hours is `<n>-hour`. */
const PERIOD_NAMES: Readonly<Record<number, string>> = { 24: "daily", 168: "weekly", 720: "monthly" };

/**
 * The one refusal wording, a synthetic quota 429 that names its period and its reset. The wait is rounded up to the
 * minute, so the stated reset is never before the real one.
 */
function refusalText(periodMs: number, waitMs: number): string {
	const hours = periodMs / HOUR_MS;
	const minutes = Math.ceil(waitMs / MINUTE_MS);
	const wait = [minutes >= 60 ? `${Math.floor(minutes / 60)}h` : "", minutes % 60 ? `${minutes % 60}m` : ""];
	const body = `${PERIOD_NAMES[hours] ?? `${hours}-hour`} quota exceeded, resets in ${wait.filter(Boolean).join(" ")}`;
	return formatProviderError({ status: 429, body, message: body, messageCarriesBody: false });
}

export interface HiddenLimitOptions {
	/** What `admit`'s cost counts. */
	unit: "requests" | "tokens";
	/** Units admitted per period. A request arriving at or over it is refused; the one before may overshoot. */
	limit: number;
	/** `fixed` periods start when the limit is created and reset whole; `rolling` counts the last `periodMs`. */
	window: "rolling" | "fixed";
	/** A whole number of hours, so the refusal can name the period. */
	periodMs: number;
	now: () => number;
}

/** `resetAt` is the first instant a request is admitted again. */
export type HiddenAdmission = { ok: true } | { ok: false; refusal: string; resetAt: number };

export class HiddenLimit {
	readonly unit: HiddenLimitOptions["unit"];
	readonly window: HiddenLimitOptions["window"];
	readonly periodMs: number;
	private limit: number;
	private readonly now: () => number;
	private readonly createdAt: number;
	/** Admitted costs still counted, oldest first. */
	private spent: { at: number; cost: number }[] = [];

	constructor(options: HiddenLimitOptions) {
		if (!Number.isInteger(options.periodMs / HOUR_MS) || options.periodMs <= 0)
			throw new RangeError("HiddenLimit: periodMs must be a whole number of hours");
		this.unit = options.unit;
		this.window = options.window;
		this.periodMs = options.periodMs;
		this.now = options.now;
		this.createdAt = options.now();
		this.limit = positive(options.limit);
	}

	/** Change the limit mid-run. Usage already counted stays counted. */
	setLimit(limit: number): void {
		this.limit = positive(limit);
	}

	/**
	 * Admit one request costing `cost` units (one request, or its billable tokens), or refuse it. The verdict is
	 * taken at request start on usage so far, so a refused request adds nothing.
	 */
	admit(cost = 1): HiddenAdmission {
		const at = this.now();
		const periodStart =
			this.window === "fixed"
				? this.createdAt + Math.floor((at - this.createdAt) / this.periodMs) * this.periodMs
				: at - this.periodMs;
		// A fixed period owns its first instant; a rolling one has just dropped it.
		this.spent = this.spent.filter((entry) =>
			this.window === "fixed" ? entry.at >= periodStart : entry.at > periodStart,
		);
		let used = this.spent.reduce((sum, entry) => sum + entry.cost, 0);
		if (used < this.limit) {
			this.spent.push({ at, cost });
			return { ok: true };
		}
		let resetAt = periodStart + this.periodMs;
		if (this.window === "rolling")
			for (const entry of this.spent) {
				used -= entry.cost;
				resetAt = entry.at + this.periodMs;
				if (used < this.limit) break;
			}
		return { ok: false, refusal: refusalText(this.periodMs, resetAt - at), resetAt };
	}
}

function positive(limit: number): number {
	if (!(limit > 0) || !Number.isFinite(limit)) throw new RangeError("HiddenLimit: limit must be positive and finite");
	return limit;
}

/** The unmeasured subscription behind the hidden limit: no collector, no declared windows. */
export const HIDDEN = { provider: "provider-a", id: "model-x" };
/** A pay-per-token key that always answers. Unknown usage too, so chain order alone puts it second. */
export const PAID = { provider: "provider-b", id: "model-x" };
const PROFILE = "hidden";

/** One fresh prompt's outcome: who served it, and whether the hidden limit refused it. */
export interface HiddenTurn {
	provider: string;
	refused: boolean;
}

/**
 * The real extension on a recording Pi, one fake clock and one `HiddenLimit` behind `HIDDEN`. `turn` is a new
 * session's first prompt: the registered `router/<profile>` route picks, the pick is served, and the exact outcome
 * goes to the extension's `message_end` handler, where the ledger and the allowance cooldown hear it. `providers`
 * are the config's provider declarations; none by default, so the subscription can only learn its limit. `stored`
 * is the ledger state an earlier process left behind.
 */
export async function hiddenLimitRouter(
	limit: Omit<HiddenLimitOptions, "now">,
	strategy: Profile["strategy"] | Profile["policy"] = "balanced",
	providers?: Record<string, ProviderConfig>,
	stored?: VirtualUsagePersisted,
) {
	const clock = new Clock();
	const hidden = new HiddenLimit({ ...limit, now: clock.now });
	let saved: VirtualUsagePersisted | undefined;
	const store = {
		load: () => structuredClone(stored),
		save: (state: VirtualUsagePersisted) => {
			saved = structuredClone(state);
		},
	};
	type Route = (request: ModelRouteRequest, ctx: ExtensionContext) => ModelRoute | Promise<ModelRoute>;
	const routes = new Map<string, Route>();
	const { pi, handlers, commands, bus } = createRecordingPi({
		overrides: {
			registerVirtualModel: (model) => {
				routes.set(model.id, model.route as Route);
			},
		},
	});
	await createSubscriptionRouter({
		// `auto` is what ledgers a subscription that has no collector.
		config: {
			ok: true,
			auto: true,
			...(providers ? { providers } : {}),
			profiles: [
				{
					id: PROFILE,
					name: "Hidden limit",
					...(typeof strategy === "object" ? { policy: strategy } : { strategy }),
					chain: [HIDDEN, PAID],
				},
			],
		},
		usage: new CachedUsage(clock),
		virtualUsage: new VirtualUsageLedger(store, clock.now),
		cooldowns: new AllowanceCooldown(clock.monotonicNow),
		now: clock.now,
	})(pi);
	const models = [HIDDEN, PAID].map((entry) => ({ ...entry, api: "test" }) as unknown as Model<Api>);
	const subscription = (provider: string): boolean => provider === HIDDEN.provider;
	let notice = "";
	const ctx = {
		scopedModels: [],
		ui: {
			notify: (text: string) => {
				notice = text;
			},
		},
		modelRegistry: {
			getAvailable: () => models,
			find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
			hasConfiguredAuth: () => true,
			isUsingOAuth: (model: Model<Api>) => subscription(model.provider),
			getProvider: (provider: string) =>
				subscription(provider) ? { auth: { oauth: { isSubscription: true } } } : undefined,
		},
	} as unknown as ExtensionContext;
	const on = async (event: string, payload: object): Promise<void> => {
		await handlers.get(event)?.[0]?.({ type: event, ...payload }, ctx);
	};
	await on("session_start", {});
	const route = routes.get(PROFILE);
	if (!route) throw new Error("router did not register its profile");
	/** What `/router <action>` prints. */
	const command = async (action: string): Promise<string> => {
		await commands.get("router")?.handler(action, ctx as ExtensionCommandContext);
		return notice;
	};
	/** Report one response of the subscription that the hidden limit never saw. */
	const report = (fields: object): Promise<void> =>
		on("message_end", {
			message: {
				...fauxAssistantMessage("ok"),
				provider: HIDDEN.provider,
				model: HIDDEN.id,
				timestamp: clock.now(),
				...fields,
			},
		});
	return {
		clock,
		hidden,
		/** What the ledger last persisted; undefined before the first write. */
		saved: (): VirtualUsagePersisted | undefined => saved,
		/** `/router status`, line by line. */
		status: async (): Promise<string[]> => (await command("status")).split("\n"),
		/** The `/router explain` JSON of the profile's fresh-dispatch forecast. */
		explain: async (): Promise<{ chosen: string | null; members: Record<string, unknown>[] }> =>
			JSON.parse(await command(`explain ${PROFILE} --json`)),
		/** `/router reset`: its notice. */
		reset: (): Promise<string> => command("reset"),
		/** The `router:rpc:usage` reply the preset footer polls. */
		usageReply: (): Promise<unknown> =>
			new Promise((resolve) => {
				const off = bus.on("router:rpc:usage:reply:hidden", (reply) => {
					off();
					resolve((reply as { data: unknown }).data);
				});
				bus.emit("router:rpc:usage", { requestId: "hidden", version: 2 });
			}),
		/** An answer of the subscription with `tokens` billable tokens, reported without asking the hidden limit. */
		answered: (tokens: number): Promise<void> =>
			report({ usage: { ...fauxAssistantMessage("ok").usage, input: tokens } }),
		/** A failure of the subscription with this error text. */
		failed: (errorMessage: string): Promise<void> => report({ stopReason: "error", errorMessage }),
		/** Route, serve and report one fresh prompt that costs `tokens` billable tokens when it is answered. */
		turn: async (tokens: number): Promise<HiddenTurn> => {
			const { model } = await route(
				{
					model: { provider: "router", id: PROFILE } as Model<Api>,
					thinkingLevel: "off",
					reason: "user",
					messages: [],
				},
				ctx,
			);
			const admission =
				model.provider === HIDDEN.provider
					? hidden.admit(hidden.unit === "requests" ? 1 : tokens)
					: { ok: true as const };
			const answer = admission.ok
				? fauxAssistantMessage("ok")
				: fauxAssistantMessage([], { stopReason: "error", errorMessage: admission.refusal });
			await on("message_end", {
				message: {
					...answer,
					provider: model.provider,
					model: model.id,
					timestamp: clock.now(),
					usage: { ...answer.usage, input: admission.ok ? tokens : 0 },
				},
			});
			return { provider: model.provider, refused: !admission.ok };
		},
	};
}
