/** Exact, provider-neutral model tiers. Router profiles retain ownership of failover. */
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "./model-resolver.ts";
import type { QuotaBlock } from "./quota-admission.ts";

/**
 * Advertised thinking levels, ordered to mirror pi-ai's EXTENDED_THINKING_LEVELS
 * (`off` + every `ThinkingLevel`). Single source for the Agent tool description,
 * the generated-agent template, and the `/agents` wizard so these lists can't
 * drift behind pi again (#147). Availability of any level still depends on the
 * host pi version and the selected model — pi clamps unsupported levels down.
 */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** One registered router profile OR an ordered exact physical chain, never both. */
export type TierBinding =
	| { kind: "routed"; tier: string; profile: string }
	| { kind: "static"; tier: string; members: string[]; router?: { thinking: Record<string, ModelThinkingLevel> } };

/** Why an earlier static member could not be selected. */
interface TierSkip {
	ref: string;
	why: "no-credentials" | "quota";
}

/** Resolution is explicit even when no model can run; callers never guess a neighbouring tier. */
export type TierOutcome =
	| { kind: "routed"; tier: string; model: Model<Api>; profile: string; admitted?: string; answered?: string }
	| {
			kind: "static";
			tier: string;
			model: Model<Api>;
			member: string;
			skipped: TierSkip[];
			quotaSignal: boolean;
			pin?: { tier: string; thinking?: ModelThinkingLevel };
			answered?: string;
	  }
	| { kind: "unmapped"; tier: string }
	| { kind: "unavailable"; tier: string; tried: string[] }
	| { kind: "exhausted"; tier: string; block: QuotaBlock; skipped: TierSkip[] };

/** Persist identity and decisions, never provider URLs, headers or credential-bearing model overlays. */
export type TierDisclosure = TierOutcome extends infer Outcome
	? Outcome extends { model: Model<Api> }
		? Omit<Outcome, "model"> & { model: Pick<Model<Api>, "provider" | "id" | "name" | "api"> }
		: Outcome
	: never;

/** Project a runtime outcome onto its credential-free persisted shape. */
export function tierDisclosure(outcome: TierDisclosure): TierDisclosure {
	if (outcome.kind !== "routed" && outcome.kind !== "static") return outcome;
	const { provider, id, name, api } = outcome.model;
	return { ...outcome, model: { provider, id, name, api } };
}

/** Trusted policy for configuration failures; quota exhaustion is handled separately. */
export interface ModelResolution {
	/** Accept the router's current physical choices for children that run without extensions. */
	routerTiers?: boolean;
	onUnmapped?: "error" | "inherit";
	onUnavailable?: "error" | "inherit";
}

/** Admission metadata includes the physical label and distinguishes fail-open from measured admission. */
export interface TierAdmission {
	block?: QuotaBlock;
	resolvedModel?: string;
	binding?: true;
	thinking?: ModelThinkingLevel;
	quotaSignal: boolean;
}

const TIER_NAME = /^[a-z0-9][a-z0-9._-]*$/;
const MODEL_REF = /^[^\s/]+\/\S+$/;

/** Whether the name is a valid exact tier key. */
export function isTierName(tier: string): boolean {
	return tier.trim() === tier && TIER_NAME.test(tier);
}

let bindings: Record<string, string[]> = {};
let policy: ModelResolution = {};
const published = new Map<string, TierBinding>();

/** Reject the entire binding, never silently shorten a malformed chain. */
export function parseTierBinding(tier: string, members: unknown): TierBinding | undefined {
	if (
		!isTierName(tier) ||
		!Array.isArray(members) ||
		members.length === 0 ||
		members.some((ref) => typeof ref !== "string" || ref.trim() !== ref || !MODEL_REF.test(ref))
	)
		return undefined;
	const refs = members as string[];
	if (refs.some((ref) => ref.startsWith("router/"))) {
		return refs.length === 1 ? { kind: "routed", tier, profile: refs[0]! } : undefined;
	}
	return { kind: "static", tier, members: [...refs] };
}

/** Settings have already been validated at the trusted global boundary. */
export function setModelTiers(
	tiers: Record<string, string[]> | undefined,
	resolution: ModelResolution | undefined,
): void {
	bindings = Object.fromEntries(Object.entries(tiers ?? {}).map(([key, refs]) => [key, [...refs]]));
	policy = { ...resolution };
	published.clear();
}

/** Replace the session's available physical tiers, including on logout. Global bindings win. */
export function setRouterTiers(data: unknown): void {
	if (!data || typeof data !== "object") return;
	published.clear();
	for (const [tier, entries] of Object.entries(data)) {
		if (!Array.isArray(entries) || !isTierName(tier)) continue;
		if (entries.length === 0) {
			// A known tier can have no candidates until the user signs in.
			published.set(tier, { kind: "static", tier, members: [], router: { thinking: {} } });
			continue;
		}
		const binding = parseTierBinding(
			tier,
			entries.map((entry) => entry?.model),
		);
		if (binding?.kind !== "static") continue;
		const thinking: Record<string, ModelThinkingLevel> = {};
		for (const { model, thinking: level } of entries) {
			if (THINKING_LEVELS.includes(level)) thinking[model] = level;
		}
		published.set(tier, { ...binding, router: { thinking } });
	}
}

/** Profiles advertised by the router, including pinned profiles since removed. */
export function hasRouterTier(tier: string): boolean {
	return published.has(tier);
}

/** A quota skip can change which model supplies the thinking level. */
export function tierThinking(binding: TierBinding | undefined, model: Pick<Model<Api>, "provider" | "id">) {
	return binding?.kind === "static" ? binding.router?.thinking[`${model.provider}/${model.id}`] : undefined;
}

/** Configured tier keys, sorted, for prompt guidance. Never the members: those are profile config. */
export function configuredTierNames(): string[] {
	return [...new Set([...Object.keys(bindings), ...(policy.routerTiers ? published.keys() : [])])].sort();
}

/** Return a snapshot; missing policies mean inherit with disclosure. */
export function getModelResolution(): ModelResolution {
	return { ...policy };
}

/** A missing or malformed name is unmapped, including bare @ and mixed case. */
export function tierBinding(tier: string): TierBinding | undefined {
	return parseTierBinding(tier, bindings[tier]) ?? (policy.routerTiers ? published.get(tier) : undefined);
}

/** Exact lookup independent of enabledModels, version ranking and provider retry. */
export function exactTierModel(ref: string, registry: ModelRegistry): Model<Api> | undefined {
	if (ref.trim() !== ref || !MODEL_REF.test(ref)) return undefined;
	const slash = ref.indexOf("/");
	const found = registry.find(ref.slice(0, slash), ref.slice(slash + 1)) as Model<Api> | undefined;
	if (!found) return undefined;
	if (ref.startsWith("router/")) return found.api === "pi-virtual" ? found : undefined;
	const available = registry.getAvailable?.() ?? registry.getAll();
	return available.some((model) => model.provider === found.provider && model.id === found.id) ? found : undefined;
}

/** Order static refs so in-scope candidates precede out-of-scope fallbacks, preserving relative order. */
export function orderTierRefs(refs: readonly string[], allowed?: ReadonlySet<string>): string[] {
	if (!allowed || allowed.size === 0) return [...refs];
	const inScope: string[] = [];
	const outOfScope: string[] = [];
	for (const ref of refs) {
		(allowed.has(ref.toLowerCase()) ? inScope : outOfScope).push(ref);
	}
	return [...inScope, ...outOfScope];
}

/** Turn a binding admission into a physical child selection even for a virtual alias. */
function pinnedOutcome(
	tier: string,
	profileTier: string,
	admission: TierAdmission,
	registry: ModelRegistry,
	allowed?: ReadonlySet<string>,
): TierOutcome {
	const member = admission.resolvedModel;
	if (member && allowed?.size && !allowed.has(member.toLowerCase()) && !allowed.has(`router/${profileTier}`)) {
		throw new Error(`Pinned tier @${profileTier} -> ${member}: outside the allowed model scope.`);
	}
	const model = member && exactTierModel(member, registry);
	if (!model || !member) {
		throw new Error(`Pinned tier @${profileTier} -> ${member ?? "unknown"}: physical model unavailable.`);
	}
	return {
		kind: "static",
		tier,
		model,
		member,
		skipped: [],
		quotaSignal: true,
		pin: { tier: profileTier, thinking: admission.thinking },
	};
}

/** Resolve once per dispatch; a refused routed tier never tries another profile. */
export async function resolveTier(
	tier: string,
	deps: {
		registry: ModelRegistry;
		admit: (ref: string, portable?: boolean) => Promise<TierAdmission>;
		binding?: TierBinding;
		allowed?: ReadonlySet<string>;
	},
): Promise<TierOutcome> {
	const binding = deps.binding ?? tierBinding(tier);
	if (!binding) return { kind: "unmapped", tier };
	if (binding.kind === "routed") {
		const model = exactTierModel(binding.profile, deps.registry);
		const profileTier = binding.profile.slice("router/".length);
		if (model || hasRouterTier(profileTier)) {
			const admission = await deps.admit(binding.profile);
			if (admission.block) return { kind: "exhausted", tier, block: admission.block, skipped: [] };
			if (admission.binding) return pinnedOutcome(tier, profileTier, admission, deps.registry, deps.allowed);
			if (model) return { kind: "routed", tier, model, profile: binding.profile, admitted: admission.resolvedModel };
		}
		return { kind: "unavailable", tier, tried: [binding.profile] };
	}
	const allowed = deps.allowed;
	const orderedMembers = orderTierRefs(binding.members, allowed);
	if (binding.router) {
		// The preview may predate the last quota refresh. Admit the whole portable tier once.
		const admission = await deps.admit(`router/${tier}`, true);
		const { block, resolvedModel: member, quotaSignal } = admission;
		if (block) return { kind: "exhausted", tier, block, skipped: [] };
		if (admission.binding) return pinnedOutcome(tier, tier, admission, deps.registry, deps.allowed);
		if (quotaSignal) {
			const hasInScope =
				allowed !== undefined &&
				orderedMembers.some((ref) => allowed.has(ref.toLowerCase()) && exactTierModel(ref, deps.registry));
			if (!hasInScope || (member !== undefined && allowed.has(member.toLowerCase()))) {
				const model = member && binding.members.includes(member) && exactTierModel(member, deps.registry);
				if (!model) return { kind: "unavailable", tier, tried: orderedMembers };
				return { kind: "static", tier, model, member, skipped: [], quotaSignal };
			}
		}
	}
	const skipped: TierSkip[] = [];
	const blocks: QuotaBlock[] = [];
	for (const member of orderedMembers) {
		const model = exactTierModel(member, deps.registry);
		if (!model) {
			skipped.push({ ref: member, why: "no-credentials" });
			continue;
		}
		const admission = await deps.admit(member);
		if (admission.block) {
			skipped.push({ ref: member, why: "quota" });
			blocks.push(admission.block);
			continue;
		}
		return { kind: "static", tier, model, member, skipped, quotaSignal: admission.quotaSignal };
	}
	if (blocks.length) {
		// Wait only if every refusal permits it. Unknown resets must not invent a wake time.
		const resets = blocks.flatMap((block) => (block.resetAt === undefined ? [] : [block.resetAt]));
		return {
			kind: "exhausted",
			tier,
			skipped,
			block: {
				model: `@${tier}`,
				wait: blocks.every((block) => block.wait !== false),
				resetAt: resets.length ? Math.min(...resets) : undefined,
			},
		};
	}
	return { kind: "unavailable", tier, tried: orderedMembers };
}

/** Validate stored provenance without re-resolving a historical request against today's registry. */
export function isTierDisclosure(raw: unknown): raw is TierDisclosure {
	if (!raw || typeof raw !== "object") return false;
	const value = raw as Record<string, unknown>;
	if (typeof value.tier !== "string") return false;
	if (value.kind === "unmapped") return true;
	if (value.kind === "unavailable")
		return Array.isArray(value.tried) && value.tried.every((ref) => typeof ref === "string");
	const skipsValid =
		Array.isArray(value.skipped) &&
		value.skipped.every(
			(skip) =>
				skip &&
				typeof skip === "object" &&
				typeof skip.ref === "string" &&
				(skip.why === "quota" || skip.why === "no-credentials"),
		);
	if (value.kind === "exhausted") {
		const block = value.block as QuotaBlock | undefined;
		return (
			skipsValid &&
			!!block &&
			typeof block.model === "string" &&
			(block.wait === undefined || typeof block.wait === "boolean") &&
			(block.resetAt === undefined || (typeof block.resetAt === "number" && Number.isFinite(block.resetAt)))
		);
	}
	const model = value.model as Partial<Model<Api>> | undefined;
	if (
		!model ||
		typeof model.provider !== "string" ||
		typeof model.id !== "string" ||
		typeof model.name !== "string" ||
		typeof model.api !== "string"
	)
		return false;
	if (value.answered !== undefined && typeof value.answered !== "string") return false;
	if (value.kind === "routed")
		return (
			typeof value.profile === "string" &&
			value.profile.startsWith("router/") &&
			(value.admitted === undefined || typeof value.admitted === "string")
		);
	return (
		value.kind === "static" && typeof value.member === "string" && skipsValid && typeof value.quotaSignal === "boolean"
	);
}

/** Durable one-line disclosure, also useful before the first assistant response. */
export function tierNote(outcome: TierDisclosure | undefined, answering?: string): string {
	if (!outcome) return "";
	const tier = `@${outcome.tier}`;
	const answered = answering ?? (outcome.kind === "routed" || outcome.kind === "static" ? outcome.answered : undefined);
	switch (outcome.kind) {
		case "routed":
			return `Model: ${tier} -> ${answered ?? outcome.admitted ?? outcome.profile} via ${outcome.profile}${answered && outcome.admitted && answered !== outcome.admitted ? ` (switched from ${outcome.admitted} within tier)` : ""}`;
		case "static":
			return `Model: ${tier} -> ${answered ?? outcome.member} (static${outcome.quotaSignal ? "" : "; no quota signal"})${outcome.skipped.length ? `; skipped ${outcome.skipped.map((skip) => `${skip.ref}: ${skip.why}`).join(", ")}` : ""}`;
		case "unmapped":
			return `Note: model tier ${tier} is unmapped; inheriting the parent model.`;
		case "unavailable":
			return `Note: model tier ${tier} is unavailable; inheriting the parent model.`;
		case "exhausted":
			return `Model: ${tier} is exhausted.`;
	}
}
