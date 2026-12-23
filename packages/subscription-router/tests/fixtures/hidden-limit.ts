/**
 * A provider limit the router is never told (#1873): `HiddenLimit` is the provider's side, `hiddenLimitRouter` is
 * the real extension routing fresh prompts into it and hearing every outcome at `message_end`.
 *
 * `HiddenLimit` is pure: no timers, no I/O, one injected clock. Nothing here knows the router, so a real-session
 * test can wrap the same object in a stock `FauxResponseFactory` (answer on `ok`, an error reply carrying `refusal`
 * otherwise). The refusal is composed by stock Pi's `formatProviderError`, which `@earendil-works/pi-ai` exports as
 * `utils/error-body`, in the unprefixed `<status>: <body>` form.
 */
import { type Api, type AssistantMessage, fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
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
import { VirtualUsageLedger, type VirtualUsagePersisted, type VirtualUsageStore } from "../../src/virtual-usage.ts";
import { CONSUMER_COLLECTORS } from "./consumer-collectors.ts";
import { CachedUsage, Clock } from "./router.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** How a provider names a period of this many hours; any other whole number of hours is `<n>-hour`. */
const PERIOD_NAMES: Readonly<Record<number, string>> = { 24: "daily", 168: "weekly", 720: "monthly" };
/** The same periods in the wording that names a unit: `<unit> per <name>`. No other period has that wording. */
const UNIT_PERIODS: Readonly<Record<number, string>> = { 24: "day", 168: "week", 720: "month" };

/**
 * The refusal, a synthetic quota 429 that names its period and its reset: `<period> quota exceeded, ...`, or with
 * `unit` the wording that also names what ran out, `<unit> per <day|week|month> used up, ...`. The wait is rounded
 * up to the minute, so the stated reset is never before the real one and less than a minute after it.
 */
function refusalText(periodMs: number, waitMs: number, unit?: HiddenLimitOptions["unit"]): string {
	const hours = periodMs / HOUR_MS;
	const minutes = Math.ceil(waitMs / MINUTE_MS);
	const wait = [minutes >= 60 ? `${Math.floor(minutes / 60)}h` : "", minutes % 60 ? `${minutes % 60}m` : ""];
	const what = unit
		? `${unit} per ${UNIT_PERIODS[hours]} used up`
		: `${PERIOD_NAMES[hours] ?? `${hours}-hour`} quota exceeded`;
	const body = `${what}, resets in ${wait.filter(Boolean).join(" ")}`;
	return formatProviderError({ status: 429, body, message: body, messageCarriesBody: false });
}

/**
 * What a `HiddenLimit` is built from. The contract: `limit` units of `unit` are admitted per `periodMs`, the period
 * is a whole number of hours so the refusal can name it, and every time is read from `now`, never from a timer or
 * the system clock. Nothing here is told to the router.
 */
export interface HiddenLimitOptions {
	/** What `admit`'s cost counts. */
	unit: "requests" | "tokens";
	/** Units admitted per period. A request arriving at or over it is refused; the one before may overshoot. */
	limit: number;
	/** `fixed` periods reset whole, each `periodMs` after the last; `rolling` counts the last `periodMs`. */
	window: "rolling" | "fixed";
	/** A whole number of hours, so the refusal can name the period. */
	periodMs: number;
	/**
	 * Epoch ms at which one `fixed` period starts; the others start whole periods before and after it. Defaults to
	 * the time the limit is created. A `rolling` limit ignores it.
	 */
	startsAt?: number;
	/**
	 * Word the refusal so it names the unit that ran out (`tokens per day used up, ...`). Only a 24 h, 7 d or 30 d
	 * period has that wording. Without it the refusal names the period alone and the router cannot tell the unit.
	 */
	namesUnit?: boolean;
	/** The one clock: when a request arrives, when a period starts and what a refusal's wait is measured from. */
	now: () => number;
}

/** `resetAt` is the first instant a request is admitted again. */
export type HiddenAdmission = { ok: true } | { ok: false; refusal: string; resetAt: number };

/**
 * The provider's side of a limit the router is never told. The admission model, which is this fixture's and no
 * real provider's:
 *
 * - The verdict is taken at request start, on what was admitted before it. A request is admitted while the usage
 *   counted is under the limit, whatever it costs itself, so the last admitted request may overshoot; at or over
 *   the limit a request is refused.
 * - A refused request costs nothing and is not counted.
 * - A `fixed` period owns its first instant and forgets everything at its end. A `rolling` period counts what was
 *   admitted in the last `periodMs`, the instant exactly `periodMs` ago excluded.
 * - A refusal states when the next request is admitted, as a wait rounded up to the minute: the end of a `fixed`
 *   period, or for `rolling` the moment enough of the oldest usage has aged out.
 * - Requests are admitted one at a time in call order; concurrency is the caller's (it calls `admit` for each
 *   request before it reports any outcome).
 */
export class HiddenLimit {
	readonly unit: HiddenLimitOptions["unit"];
	readonly window: HiddenLimitOptions["window"];
	readonly periodMs: number;
	private limit: number;
	private readonly now: () => number;
	private readonly startsAt: number;
	private readonly namesUnit: boolean;
	/** Admitted costs still counted, oldest first. */
	private spent: { at: number; cost: number }[] = [];

	constructor(options: HiddenLimitOptions) {
		if (!Number.isInteger(options.periodMs / HOUR_MS) || options.periodMs <= 0)
			throw new RangeError("HiddenLimit: periodMs must be a whole number of hours");
		this.namesUnit = options.namesUnit === true;
		if (this.namesUnit && UNIT_PERIODS[options.periodMs / HOUR_MS] === undefined)
			throw new RangeError("HiddenLimit: only a daily, weekly or monthly refusal names its unit");
		this.unit = options.unit;
		this.window = options.window;
		this.periodMs = options.periodMs;
		this.now = options.now;
		this.startsAt = options.startsAt ?? options.now();
		this.limit = positive(options.limit);
	}

	/** Change the limit mid-run. Usage already counted stays counted. */
	setLimit(limit: number): void {
		this.limit = positive(limit);
	}

	/** Units of the limit left right now, on what was admitted so far; 0 when the next request would be refused. */
	left(): number {
		return Math.max(0, this.limit - this.count(this.now()).used);
	}

	/** Drop what `at` no longer counts, and return the period start and what is still counted. */
	private count(at: number): { periodStart: number; used: number } {
		const periodStart =
			this.window === "fixed"
				? this.startsAt + Math.floor((at - this.startsAt) / this.periodMs) * this.periodMs
				: at - this.periodMs;
		// A fixed period owns its first instant; a rolling one has just dropped it.
		this.spent = this.spent.filter((entry) =>
			this.window === "fixed" ? entry.at >= periodStart : entry.at > periodStart,
		);
		return { periodStart, used: this.spent.reduce((sum, entry) => sum + entry.cost, 0) };
	}

	/**
	 * Admit one request costing `cost` units (one request, or its billable tokens), or refuse it. The verdict is
	 * taken at request start on usage so far, so a refused request adds nothing.
	 */
	admit(cost = 1): HiddenAdmission {
		const at = this.now();
		const counted = this.count(at);
		const { periodStart } = counted;
		let { used } = counted;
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
		const refusal = refusalText(this.periodMs, resetAt - at, this.namesUnit ? this.unit : undefined);
		return { ok: false, refusal, resetAt };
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
/** A subscription with a usage reading (`CachedUsage.set`): the one member the router can measure. */
export const MEASURED = { provider: "provider-m", id: "model-x" };
const PROFILE = "hidden";

/** One fresh prompt's outcome: who served it, and whether the hidden limit refused it. */
export interface HiddenTurn {
	provider: string;
	refused: boolean;
}

/**
 * The ledger file of one agent directory as every process on it sees it: one stored state, replaced whole, and a
 * revision that moves with each write. `loads` counts reads; `beforeSave` is where a test lets another process win.
 */
export class LedgerFile implements VirtualUsageStore {
	loads = 0;
	/** Runs once, inside the next `save` and before it lands: where another process wins a race. */
	beforeSave: (() => void) | undefined;
	writes = 0;
	state: VirtualUsagePersisted | undefined;

	constructor(state?: VirtualUsagePersisted) {
		this.state = state;
	}

	load(): VirtualUsagePersisted | undefined {
		this.loads++;
		return structuredClone(this.state);
	}

	save(state: VirtualUsagePersisted): void {
		const race = this.beforeSave;
		this.beforeSave = undefined;
		race?.();
		this.state = structuredClone(state);
		this.writes++;
	}

	revision(): string {
		return String(this.writes);
	}

	/** What a ledger last persisted; undefined before the first write. */
	saved(): VirtualUsagePersisted | undefined {
		return this.writes > 0 ? this.state : undefined;
	}

	/** Requests the stored state counts for `group`. */
	requests(group: string): number {
		return (this.state?.groups[group]?.buckets ?? []).reduce((sum, bucket) => sum + bucket.r, 0);
	}
}

/** What one router process stands on: its own clock, and the provider and ledger file it may share. */
interface HiddenWorld {
	clock: Clock;
	hidden: HiddenLimit;
	file: LedgerFile;
}

/**
 * The real extension on a recording Pi, one fake clock and one `HiddenLimit` behind `HIDDEN`. `turn` is a new
 * session's first prompt: the registered `router/<profile>` route picks, the pick is served, and the exact outcome
 * goes to the extension's `message_end` handler, where the ledger and the allowance cooldown hear it. `providers`
 * are the config's provider declarations; none by default, so the subscription can only learn its limit. `stored`
 * is the ledger state an earlier process left behind. `measured` puts `MEASURED` between the two, a subscription
 * whose usage the test sets through `usage`.
 */
export function hiddenLimitRouter(
	limit: Omit<HiddenLimitOptions, "now">,
	strategy: Profile["strategy"] | Profile["policy"] = "balanced",
	providers?: Record<string, ProviderConfig>,
	stored?: VirtualUsagePersisted,
	measured = false,
) {
	const clock = new Clock();
	const hidden = new HiddenLimit({ ...limit, now: clock.now });
	return start({ clock, hidden, file: new LedgerFile(structuredClone(stored)) }, strategy, providers, measured);
}

/**
 * A second process beside `first`: its own extension, ledger object, cooldowns and clock, on the same ledger file
 * and behind the same `HiddenLimit`. Its clock reads `aheadMs` later than `first`'s and moves only when the test
 * advances it, so a test that advances both by the same amount keeps the skew. The provider keeps `first`'s time.
 */
export function hiddenLimitPeer(
	first: Pick<HiddenWorld, "hidden" | "file">,
	aheadMs: number,
	strategy: Profile["strategy"] | Profile["policy"] = "balanced",
) {
	const clock = new Clock();
	clock.advance(aheadMs);
	return start({ clock, hidden: first.hidden, file: first.file }, strategy);
}

/** Request the footer reading, rejecting and unsubscribing if no reply arrives. */
export function usageReply(bus: ReturnType<typeof createRecordingPi>["bus"]): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const timeout = setTimeout(() => {
			off();
			reject(new Error("router did not answer router:rpc:usage"));
		}, 1_000);
		const off = bus.on("router:rpc:usage:reply:hidden", (reply) => {
			clearTimeout(timeout);
			off();
			resolve((reply as { data: unknown }).data);
		});
		bus.emit("router:rpc:usage", { requestId: "hidden", version: 2 });
	});
}

async function start(
	{ clock, hidden, file }: HiddenWorld,
	strategy: Profile["strategy"] | Profile["policy"],
	providers?: Record<string, ProviderConfig>,
	measured = false,
) {
	const members = measured ? [HIDDEN, MEASURED, PAID] : [HIDDEN, PAID];
	type Route = (request: ModelRouteRequest, ctx: ExtensionContext) => ModelRoute | Promise<ModelRoute>;
	const usage = new CachedUsage(clock);
	/** Each continuing session's messages: its answers and refusals, as the host keeps them. */
	const sessions = new Map<string, AssistantMessage[]>();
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
					chain: members,
					consumerCollectors: CONSUMER_COLLECTORS,
				},
			],
		},
		usage,
		virtualUsage: new VirtualUsageLedger(file, clock.now),
		cooldowns: new AllowanceCooldown(clock.monotonicNow),
		now: clock.now,
	})(pi);
	const models = members.map((entry) => ({ ...entry, api: "test" }) as unknown as Model<Api>);
	const subscription = (provider: string): boolean => provider !== PAID.provider;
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
		/** The measured readings a test may give a member (`CachedUsage.set`); none until it does. */
		usage,
		/** The ledger file, which `hiddenLimitPeer` shares. */
		file,
		/** What the ledger last persisted; undefined before the first write. */
		saved: (): VirtualUsagePersisted | undefined => file.saved(),
		/** `/router status`, line by line. */
		status: async (): Promise<string[]> => (await command("status")).split("\n"),
		/** The `/router explain` JSON of the profile's fresh-dispatch forecast. */
		explain: async (): Promise<{ chosen: string | null; members: Record<string, unknown>[] }> =>
			JSON.parse(await command(`explain ${PROFILE} --json`)),
		/** `/router reset`: its notice. */
		reset: (): Promise<string> => command("reset"),
		/** The `router:rpc:usage` reply the preset footer polls. */
		usageReply: (): Promise<unknown> => usageReply(bus),
		/** An answer of the subscription with `tokens` billable tokens, reported without asking the hidden limit. */
		answered: (tokens: number): Promise<void> =>
			report({ usage: { ...fauxAssistantMessage("ok").usage, input: tokens } }),
		/** A failure of the subscription with this error text. */
		failed: (errorMessage: string): Promise<void> => report({ stopReason: "error", errorMessage }),
		/**
		 * Route, serve and report one prompt that costs `tokens` billable tokens when it is answered. With no `session`
		 * it is a new session's first prompt. With one, it is that session's next user prompt: the route sees the
		 * session's `messages` (each answer and each refusal so far) and, once one answered, its `previous` model.
		 */
		turn: async (tokens: number, session?: string): Promise<HiddenTurn> => {
			const messages = session ? (sessions.get(session) ?? []) : [];
			const answered = [...messages]
				.reverse()
				.find((message) => message.stopReason !== "error" && message.stopReason !== "aborted");
			const { model } = await route(
				{
					model: { provider: "router", id: PROFILE } as Model<Api>,
					thinkingLevel: "off",
					reason: "user",
					messages: [...messages],
					...(answered
						? { previous: { model: { provider: answered.provider, id: answered.model } as Model<Api> } }
						: {}),
				},
				ctx,
			);
			const admission =
				model.provider === HIDDEN.provider
					? hidden.admit(hidden.unit === "requests" ? 1 : tokens)
					: { ok: true as const };
			const reply = admission.ok
				? fauxAssistantMessage("ok")
				: fauxAssistantMessage([], { stopReason: "error", errorMessage: admission.refusal });
			const message: AssistantMessage = {
				...reply,
				provider: model.provider,
				model: model.id,
				timestamp: clock.now(),
				usage: { ...reply.usage, input: admission.ok ? tokens : 0 },
			};
			if (session) sessions.set(session, [...messages, message]);
			await on("message_end", { message });
			return { provider: model.provider, refused: !admission.ok };
		},
	};
}
