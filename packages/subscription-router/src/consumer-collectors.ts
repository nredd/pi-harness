/**
 * Per-profile consent for the built-in consumer-subscription collectors (#1637).
 *
 * A built-in collector sends a subscription credential to an undocumented endpoint, so it runs only for a
 * provider in the chain of a profile that names the collector in `consumerCollectors`. Without consent the
 * router treats the provider as one no collector measures. Collectors registered by other extensions are
 * not gated: installing the extension is the consent.
 */
import { COLLECTOR_DISCLOSURES } from "./builtin-collectors.ts";
import { type CollectorRegistration, collectorFor, isBuiltinCollector, registrationFor } from "./collectors.ts";
import type { Profile, ProviderConfig } from "./config.ts";
import { collectorIdFor, resolveCollectorProvider } from "./usage.ts";

type Declarations = Readonly<Record<string, ProviderConfig>>;

/** Where a provider's reading comes from; empty when no collector measures it. */
export interface CollectorResolution {
	binding?: { target: string; registration: CollectorRegistration };
	withheld?: string;
}

/** Which providers a collector may read, and which built-in collectors are waiting for consent. */
export class ConsumerCollectors {
	/** Provider whose credential is read -> IDs of the profiles that opted in. */
	private consent = new Map<string, string[]>();
	private subscriptions: ReadonlySet<string> = new Set();

	constructor(private readonly declarations: Declarations) {}

	/** Recompute consent from the current chains and sign-ins. */
	refresh(profiles: readonly Profile[], subscriptions: ReadonlySet<string>): void {
		this.subscriptions = subscriptions;
		this.consent = new Map();
		for (const { id, chain, consumerCollectors } of profiles) {
			for (const { provider } of consumerCollectors?.length ? chain : []) {
				const target = resolveCollectorProvider(provider, this.declarations, subscriptions);
				if (!target || !consumerCollectors?.includes(collectorIdFor(target, this.declarations))) continue;
				const ids = this.consent.get(target) ?? [];
				if (!ids.includes(id)) this.consent.set(target, [...ids, id]);
			}
		}
	}

	private readonly allowed = (target: string): boolean => this.consent.has(target) || !this.builtin(target);

	private builtin(target: string): boolean {
		const collector = collectorFor(collectorIdFor(target, this.declarations));
		return collector !== undefined && isBuiltinCollector(collector);
	}

	/**
	 * The one resolution of `provider`, by this router's consent and sign-ins: the provider whose collector may
	 * measure it, or the one a built-in collector would read if a profile opted in, or neither.
	 */
	resolve(provider: string, subscriptions = this.subscriptions): CollectorResolution {
		const target = resolveCollectorProvider(provider, this.declarations, subscriptions, this.allowed);
		if (target) {
			const registration = registrationFor(collectorIdFor(target, this.declarations));
			return registration ? { binding: { target, registration } } : {};
		}
		const withheld = resolveCollectorProvider(provider, this.declarations, subscriptions);
		return withheld ? { withheld } : {};
	}

	/** Why `target` is not measured, and how to opt in. */
	offNotice(target: string): string {
		const id = collectorIdFor(target, this.declarations);
		return `quota collector off, usage not measured: no profile that routes here opts in. When on, it ${COLLECTOR_DISCLOSURES[id]}. Opt in with profiles.<id>.consumerCollectors: ["${id}"]`;
	}

	/** One `/router status` line per built-in collector behind a subscription in `providers`: on for whom, or off. */
	notices(providers: Iterable<string>): string[] {
		const lines = new Map<string, string>();
		// Without a subscription sign-in (an API key, or signed out) there is nothing for a built-in collector to read.
		for (const provider of [...providers].filter((id) => this.subscriptions.has(id)).sort()) {
			const { binding, withheld } = this.resolve(provider);
			if (withheld) lines.set(withheld, `${withheld}: ${this.offNotice(withheld)}`);
			const target = binding?.target;
			const profiles = target && this.consent.get(target);
			if (!profiles) continue;
			const disclosure = COLLECTOR_DISCLOSURES[collectorIdFor(target, this.declarations)];
			const names = profiles.map((id) => `router/${id}`).join(", ");
			lines.set(target, `${target}: quota collector on for ${names}; it ${disclosure}`);
		}
		return [...lines.values()];
	}
}
