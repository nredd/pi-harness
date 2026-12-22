/**
 * Per-profile consent for the built-in consumer-subscription collectors (#1637).
 *
 * A built-in collector sends a subscription credential to an undocumented endpoint, so it runs only for a
 * provider in the chain of a profile that names the collector in `consumerCollectors`. Without consent the
 * router treats the provider as one no collector measures. Collectors registered by other extensions are
 * not gated: installing the extension is the consent.
 */
import { COLLECTOR_DISCLOSURES } from "./builtin-collectors.ts";
import { collectorFor, isBuiltinCollector } from "./collectors.ts";
import type { Profile, ProviderConfig } from "./config.ts";
import { collectorIdFor, resolveCollectorProvider } from "./usage.ts";

type Declarations = Readonly<Record<string, ProviderConfig>>;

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

	/** The provider whose collector may measure `provider`; undefined when none exists or none has consent. */
	providerFor(provider: string, subscriptions = this.subscriptions): string | undefined {
		return resolveCollectorProvider(provider, this.declarations, subscriptions, this.allowed);
	}

	/** The provider a built-in collector would read for `provider` if a profile opted in. */
	withheld(provider: string, subscriptions = this.subscriptions): string | undefined {
		if (this.providerFor(provider, subscriptions)) return undefined;
		return resolveCollectorProvider(provider, this.declarations, subscriptions);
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
			const off = this.withheld(provider);
			if (off) lines.set(off, `${off}: ${this.offNotice(off)}`);
			const target = this.providerFor(provider);
			const profiles = target && this.consent.get(target);
			if (!profiles) continue;
			const disclosure = COLLECTOR_DISCLOSURES[collectorIdFor(target, this.declarations)];
			const names = profiles.map((id) => `router/${id}`).join(", ");
			lines.set(target, `${target}: quota collector on for ${names}; it ${disclosure}`);
		}
		return [...lines.values()];
	}
}
