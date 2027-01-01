/** One selection policy for every dispatch, independent of its transport. */

import type { Api, Model } from "@earendil-works/pi-ai";
import {
	describeModel,
	describeVirtualModel,
	getAgentModels,
	getModelAliases,
	isVirtualModel,
	type ModelFallback,
	type ModelRegistry,
	modelFallbackNote,
	modelFallbackTo,
	resolveModel,
} from "./model-resolver.ts";
import { activeModelScope, checkModelScope } from "./model-scope.ts";
import {
	exactTierModel,
	getModelResolution,
	isTierName,
	orderTierRefs,
	parseTierBinding,
	resolveTier,
	type TierBinding,
	type TierDisclosure,
	type TierOutcome,
	tierBinding,
	tierNote,
} from "./model-tiers.ts";
import { type AdmissionEvents, type AdmissionOptions, admissionOutcome, type QuotaBlock } from "./quota-admission.ts";
import type { AgentConfig } from "./types.ts";

const LEGACY_EXPLORE_ALIAS = "claude-haiku-4-5";

/** Exact compatibility pins for user-defined legacy Explore definitions. User aliases win. */
const LEGACY_MODEL_PINS = new Map([[LEGACY_EXPLORE_ALIAS, "anthropic/claude-haiku-4-5"]]);

const PROPOSAL_TIERS = ["cheap", "deep", "default", "frontier", "review"] as const;

/** Build a preview and an optional candidate map from registry identities only. */
export function proposeModelTiers(
	models: readonly Pick<Model<Api>, "provider" | "id" | "api">[],
	configured: Record<string, string[]> | undefined,
	legacyAliases: Record<string, string[]> | undefined,
): { preview: string; modelTiers?: Record<string, string[]> } {
	const profiles = new Set(
		models
			.filter((model) => model.provider === "router" && isVirtualModel(model) && isTierName(model.id))
			.map(({ id }) => id),
	);
	const inventory = `Registered router profiles: ${
		[...profiles]
			.sort()
			.map((id) => `router/${id}`)
			.join(", ") || "none"
	}.`;
	if (configured !== undefined) {
		return { preview: `${inventory}\nNo proposal: modelTiers is already configured (an empty map counts).` };
	}
	const missing = PROPOSAL_TIERS.filter((tier) => !profiles.has(tier));
	const lines = [inventory];
	if (missing.length) lines.push(`No matching registered profile: ${missing.map((tier) => `@${tier}`).join(", ")}.`);
	const preserveCheap = profiles.has("cheap") && !!parseTierBinding("cheap", legacyAliases?.[LEGACY_EXPLORE_ALIAS]);
	if (preserveCheap) lines.push("Skipped @cheap: a binding would shadow the legacy Explore alias.");
	const entries = PROPOSAL_TIERS.filter((tier) => profiles.has(tier) && !(tier === "cheap" && preserveCheap));
	if (!entries.length) return { preview: [...lines, "No bindings proposed."].join("\n") };
	const modelTiers = Object.fromEntries(entries.map((tier) => [tier, [`router/${tier}`]]));
	return {
		modelTiers,
		preview: [
			...lines,
			"Proposal only. If you approve, run /agents apply-tiers to review and save. Nothing was changed.",
			JSON.stringify({ modelTiers }, null, 2),
		].join("\n"),
	};
}

/** The winning precedence level, before resolution or fallback. */
export type ModelSource = "param" | "agentModels:type" | "agentModels:*" | "definition" | "parent";

/** Keep the original request even when it could not be resolved. */
export interface ModelSelection {
	requested?: string;
	source: ModelSource;
	model: Model<Api> | undefined;
	outcome: "resolved" | "inherited" | "fallback";
	fallback?: ModelFallback;
	scopeWarning?: string;
	/** Serializable tier provenance, retained when the answering model changes. */
	tier?: TierOutcome;
	/** A prepared binding is resolved with admission before starting the child. */
	tierBinding?: TierBinding;
	/** Inherited route for disclosure and approval, not a second admission request. */
	inheritedBinding?: TierBinding;
	tierAdmitted?: boolean;
	/** Startup-only parent floor if credentials/profile disappear between preflight and admission. */
	tierParent?: Model<Api>;
	/** Startup-only enabledModels allowlist carried from preflight into tier admission. */
	tierScope?: Set<string>;
	/** Startup-only reason the ancestor baseline no longer resolves, refused only on falling back to it. */
	baselineRefusal?: string;
	/** Startup-only unadmitted tier selection behind the parent model, when that model is only a preview. */
	parentBaseline?: ModelSelection;
}

/** Inputs in dispatch precedence order, including shadowed defaults; blank strings are unset. */
export function modelInputs(
	type: string,
	definitionModel?: string,
	paramModel?: string | Model<Api> | null,
): { requested?: string; source: ModelSource }[] {
	const overrides = getAgentModels();
	const inputs: { requested?: string; source: ModelSource }[] = [
		{
			source: "param",
			requested:
				paramModel == null
					? undefined
					: typeof paramModel === "string"
						? paramModel
						: `${paramModel.provider}/${paramModel.id}`,
		},
		{ source: "agentModels:type", requested: overrides.get(type.toLowerCase()) },
		{ source: "agentModels:*", requested: overrides.get("*") },
		{ source: "definition", requested: definitionModel },
	];
	return [...inputs.filter((input) => input.requested?.trim()), { source: "parent" }];
}

/** Resolve trusted tier/legacy configuration without registry or admission work. */
export function modelInputBinding(
	input: { requested?: string; source: ModelSource },
	agentType: string,
): TierBinding | undefined {
	const requested = input.requested?.trim();
	if (!requested) return undefined;
	const legacy = getModelAliases().get(requested.toLowerCase());
	const legacyBinding = legacy ? parseTierBinding("legacy", legacy) : undefined;
	// Preserve existing enterprise manifests during the built-in Explore migration.
	// An explicit cheap binding always wins, even when it is unavailable.
	const cheapCompatibility =
		requested === "@cheap" && agentType === "Explore" && input.source === "definition"
			? parseTierBinding("cheap", getModelAliases().get(LEGACY_EXPLORE_ALIAS))
			: undefined;
	return requested.startsWith("@")
		? (tierBinding(requested.slice(1)) ?? cheapCompatibility)
		: legacyBinding
			? { ...legacyBinding, tier: requested }
			: undefined;
}

/** Inputs shared by dispatch selection and registration-only validation. */
export interface ModelSelectionRequest {
	/** Definition effort from the same registry that selected the model. */
	definitionThinking?: string;
	homeDir?: string;
	agentType: string;
	definitionModel?: string;
	paramModel?: string | Model<Api> | null;
	parentModel: Model<Api> | undefined;
	/** The selection `parentModel` previews, when it is not what the parent runs on. */
	parentBaseline?: ModelSelection;
	registry: ModelRegistry;
	cwd: string;
	agentLabel?: string;
}

/** Keep the model, effort and display label from the same registry snapshot. */
export function definitionInputs(config: AgentConfig | undefined) {
	return { definitionModel: config?.model, definitionThinking: config?.thinking, agentLabel: config?.displayName };
}

/** A route already chosen, which a later configuration read resolves again but does not replace. */
type PinnedInput = Pick<ModelSelection, "requested" | "source">;

/** Shared resolution before scope checking; structural validation must not populate live scope caches. */
function prepareModelSelection(
	request: ModelSelectionRequest,
	allowed?: ReadonlySet<string>,
	pinned?: PinnedInput,
): ModelSelection | string {
	const { requested, source } =
		pinned ?? modelInputs(request.agentType, request.definitionModel, request.paramModel)[0]!;
	const input = { requested, source };
	let selection: ModelSelection = { ...input, model: request.parentModel, outcome: "inherited" };
	if (input.requested) {
		const requested = input.requested.trim();
		const legacy = getModelAliases().get(requested.toLowerCase());
		const binding = modelInputBinding(input, request.agentType);
		if (requested.startsWith("@") || legacy) {
			const tier = requested.startsWith("@") ? requested.slice(1) : requested;
			const refs = binding?.kind === "routed" ? [binding.profile] : orderTierRefs(binding?.members ?? [], allowed);
			const model = refs.map((ref) => exactTierModel(ref, request.registry)).find(Boolean);
			if (!binding || !model) {
				const outcome: TierOutcome = binding ? { kind: "unavailable", tier, tried: refs } : { kind: "unmapped", tier };
				const mode = outcome.kind === "unmapped" ? getModelResolution().onUnmapped : getModelResolution().onUnavailable;
				if (mode === "error") return `Model tier @${tier} is ${outcome.kind}.`;
				selection = {
					...selection,
					tier: outcome,
					outcome: "fallback",
					fallback: modelFallbackTo(input.requested, request.parentModel),
				};
			} else {
				selection = { ...input, model, outcome: "resolved", tierBinding: binding, tierParent: request.parentModel };
			}
		} else {
			const compatibilityPin =
				input.source === "definition" && request.agentType === "Explore" ? LEGACY_MODEL_PINS.get(requested) : undefined;
			const resolved =
				request.paramModel != null && typeof request.paramModel === "object"
					? request.paramModel
					: input.source === "param"
						? resolveModel(requested, request.registry, { cwd: request.cwd, homeDir: request.homeDir })
						: (exactTierModel(compatibilityPin ?? requested, request.registry) ?? `Model not found: "${requested}".`);
			if (typeof resolved !== "string") selection = { ...input, model: resolved, outcome: "resolved" };
			else if (compatibilityPin) {
				const tier: TierOutcome = { kind: "unavailable", tier: requested, tried: [compatibilityPin] };
				if (getModelResolution().onUnavailable === "error") return `Model tier @${requested} is unavailable.`;
				selection = {
					...selection,
					tier,
					outcome: "fallback",
					fallback: modelFallbackTo(input.requested, request.parentModel),
				};
			} else {
				if (input.source === "param" || getModelResolution().onUnavailable === "error") return resolved;
				selection = {
					...selection,
					outcome: "fallback",
					fallback: modelFallbackTo(input.requested, request.parentModel),
				};
			}
		}
	}
	// Only a selection that can end up on the parent model needs the parent's admission.
	const parent = request.parentBaseline;
	if (parent && selection.outcome !== "resolved")
		selection.inheritedBinding = parent.tierBinding ?? parent.inheritedBinding;
	if (parent && needsModelAdmission(parent) && (selection.outcome !== "resolved" || selection.tierBinding))
		selection.parentBaseline = parent;
	return selection;
}

/** Whether startup still needs to admit this selection or its inherited route. */
export function needsModelAdmission(selection: ModelSelection): boolean {
	return Boolean(selection.parentBaseline || (selection.tierBinding && !selection.tierAdmitted));
}

// A preview isn't authority. Keep its inputs out of records, so a launch can
// recompute both the binding and the no-override fallback without trusting metadata.
// Surviving workers still use their original selector after Pi reloads modules.
// Share only selector inputs by object identity. Claims stay with their issuing activation.
const inputsKey = Symbol.for("pi-subagents:selection-inputs");
const globals = globalThis as typeof globalThis & { [inputsKey]?: WeakMap<ModelSelection, ModelSelectionRequest> };
const inputsBySelection = globals[inputsKey] ?? new WeakMap<ModelSelection, ModelSelectionRequest>();
globals[inputsKey] = inputsBySelection;

/** Recover a local selector request, never one from serialized selection metadata. */
export function selectionInputs(selection: ModelSelection) {
	return inputsBySelection.get(selection);
}

/**
 * A stored baseline previews the tier binding it was selected under. Keep it, with its admission,
 * while that binding is unchanged at every depth; otherwise resolve its route again.
 */
function currentBaseline(baseline: ModelSelection): ModelSelection | string {
	const inputs = inputsBySelection.get(baseline);
	if (!inputs) return baseline;
	if (baseline.tierBinding) {
		const binding = modelInputBinding(baseline, inputs.agentType);
		return JSON.stringify(binding) === JSON.stringify(baseline.tierBinding)
			? baseline
			: resolveSelection(inputs, baseline);
	}
	// A literal route of its own never reaches its ancestors.
	if (!inputs.parentBaseline || baseline.outcome === "resolved") return baseline;
	const parent = currentBaseline(inputs.parentBaseline);
	if (typeof parent === "string") return parent;
	return parent === inputs.parentBaseline
		? baseline
		: resolveSelection({ ...inputs, parentBaseline: parent }, baseline);
}

/**
 * Choose an exact configured input or tier binding before record creation, then enforce scope.
 * Only explicit non-tier inputs retain fuzzy matching. Admission completes asynchronously
 * through admitModelSelection; an already-open resume keeps its existing selection.
 */
export function selectModel(request: ModelSelectionRequest): ModelSelection | string {
	return resolveSelection(request);
}

function resolveSelection(request: ModelSelectionRequest, pinned?: PinnedInput): ModelSelection | string {
	const ancestor = request.parentBaseline && currentBaseline(request.parentBaseline);
	const refusal = typeof ancestor === "string" ? ancestor : undefined;
	const parentBaseline = typeof ancestor === "string" ? undefined : ancestor;
	// A re-resolved baseline also replaces the model it previewed.
	const parentModel =
		parentBaseline && parentBaseline !== request.parentBaseline ? parentBaseline.model : request.parentModel;
	const inputs = { ...request, parentBaseline, parentModel };
	const allowed = activeModelScope(request.cwd, request.registry, request.homeDir);
	const selection = prepareModelSelection(inputs, allowed, pinned);
	if (typeof selection === "string") return selection;
	if (refusal !== undefined) {
		if (selection.outcome !== "resolved") return refusal;
		if (selection.tierBinding) selection.baselineRefusal = refusal;
	}
	if (allowed && selection.tierBinding) selection.tierScope = allowed;
	const scope = checkModelScope({
		model: selection.model,
		cwd: request.cwd,
		modelRegistry: request.registry,
		callerSupplied: selection.source === "param" && !selection.tierBinding && !selection.tier,
		agentLabel: request.agentLabel ?? request.agentType,
		modelInput: selection.requested,
		homeDir: request.homeDir,
		tier: selection.requested?.trim().startsWith("@") ? selection.tierBinding?.tier : undefined,
		allowed,
	});
	if (scope.kind === "error") return scope.message;
	if (scope.kind === "warn") selection.scopeWarning = scope.message;
	// A failed ancestor stays with the selector, so a no-override baseline still meets it.
	inputsBySelection.set(selection, refusal === undefined ? inputs : { ...request });
	return selection;
}

/** Resolve against registered metadata alone, without live availability or scope evaluation. */
export function registeredModelSelection(request: Omit<ModelSelectionRequest, "paramModel">) {
	const registered = request.registry.getAll?.() ?? [];
	const getRegistered = () => registered;
	const registry = {
		find: (provider: string, id: string) => registered.find((model) => model.provider === provider && model.id === id),
		getAll: getRegistered,
		getAvailable: getRegistered,
	};
	return prepareModelSelection({ ...request, paramModel: undefined, registry });
}

/** Label an admitted physical model before any response, without replacing the virtual selection. */
export function describeSelection(
	selection: ModelSelection | undefined,
	registry: ModelRegistry,
): { modelName?: string; modelId?: string } {
	const admitted = selection?.tier?.kind === "routed" ? selection.tier.admitted : undefined;
	if (admitted) {
		const slash = admitted.indexOf("/");
		const provider = admitted.slice(0, slash);
		const id = admitted.slice(slash + 1);
		return describeModel(registry.find(provider, id) ?? { provider, id });
	}
	const model = selection?.model;
	return model ? (isVirtualModel(model) ? describeVirtualModel(model) : describeModel(model)) : {};
}

/** Only model references, not commands, endpoints, diagnostics or model overlays, reach the UI. */
export function safeRef(value: string | undefined): string {
	return value && /^@?[a-zA-Z0-9][a-zA-Z0-9._/@-]*$/.test(value) && !value.includes("//")
		? value
		: value === undefined
			? "session default"
			: "[redacted]";
}

/** Name a tier overridden at fresh dispatch, without retaining or re-reading the definition later. */
export function modelShadowNote(
	definitionModel: string | undefined,
	record: { modelSelection?: ModelSelection } | undefined,
): string {
	const selection = record?.modelSelection;
	if (selection?.source !== "agentModels:*") return "";
	const definitionRef = safeRef(definitionModel?.trim());
	return definitionRef.startsWith("@") && definitionRef !== selection.requested?.trim()
		? `Note: agentModels["*"] overrides definition model ${definitionRef}.`
		: "";
}

/** Resolved selection identity for model-facing text, not an actionable fallback warning. */
export function modelIdentityNote(
	carrier: { modelSelection?: ModelSelection; modelTier?: TierDisclosure } | undefined,
): string {
	const selected = carrier?.modelSelection?.model;
	// Tier notes already carry admission/answer provenance. Literal virtual
	// selections have no such evidence, so never claim their alias is a leaf.
	return selected && !carrier?.modelTier
		? `Resolved model: ${selected.provider}/${selected.id}${isVirtualModel(selected) ? " (routing alias; physical response model: unknown)" : ""}.`
		: "";
}

/** One disclosure for records, persisted details and notices. */
export function modelSelectionNote(
	carrier: { modelTier?: TierDisclosure; modelFallback?: ModelFallback; invocation?: { modelId?: string } } | undefined,
): string {
	const tier = carrier?.modelTier;
	const fallback = carrier?.modelFallback;
	const sameRequest = tier && (fallback?.input === tier.tier || fallback?.input === `@${tier.tier}`);
	return [tierNote(tier, carrier?.invocation?.modelId), sameRequest ? "" : modelFallbackNote(fallback)]
		.filter(Boolean)
		.join("\n");
}

/** Admit a copy of the pending parent selection, so each descendant gets current quota state. */
async function admitParentBaseline(
	selection: ModelSelection,
	registry: ModelRegistry,
	events: AdmissionEvents,
	options: AdmissionOptions,
	recheckOverride?: () => void,
	beforeFallback?: () => void,
) {
	const parent = { ...selection.parentBaseline! };
	// The copy keeps its selector, so later launches can still check its binding.
	const parentInputs = inputsBySelection.get(selection.parentBaseline!);
	if (parentInputs) inputsBySelection.set(parent, parentInputs);
	const invalidate = beforeFallback
		? () => {
				// Invalidate the approved inherited route at every level before probing a fallback.
				delete selection.inheritedBinding;
				beforeFallback();
			}
		: undefined;
	const block = await admitModelSelection(parent, registry, events, options, recheckOverride, invalidate);
	if (block) {
		selection.tier = parent.tier;
		return { block, model: parent.model };
	}
	delete selection.parentBaseline;
	// Later rechecks preview from the model the parent was admitted on.
	const inputs = inputsBySelection.get(selection);
	if (inputs) inputsBySelection.set(selection, { ...inputs, parentModel: parent.model, parentBaseline: parent });
	selection.inheritedBinding = parent.tierBinding ?? parent.inheritedBinding;
	return { block, model: parent.model };
}

/**
 * Admission for tiers is made once and is shared by every transport. `recheckOverride` runs before
 * each router probe and throws once the approval is stale; `beforeFallback` runs before an
 * unavailable tier gives way to the inherited route.
 */
export async function admitModelSelection(
	selection: ModelSelection,
	registry: ModelRegistry,
	events: AdmissionEvents,
	options: AdmissionOptions = {},
	recheckOverride?: () => void,
	beforeFallback = recheckOverride,
): Promise<QuotaBlock | undefined> {
	if (selection.parentBaseline && !selection.tierBinding) {
		const parent = await admitParentBaseline(selection, registry, events, options, recheckOverride, beforeFallback);
		if (parent.block) return parent.block;
		selection.model = parent.model;
		if (selection.fallback) selection.fallback = modelFallbackTo(selection.fallback.input, parent.model);
	}
	if (!selection.tierBinding || selection.tierAdmitted)
		return selection.tier?.kind === "exhausted" ? selection.tier.block : undefined;
	selection.tier = await resolveTier(selection.tierBinding.tier, {
		registry,
		binding: selection.tierBinding,
		allowed: selection.tierScope,
		// An earlier probe's wait can outlive the approval.
		admit: (ref, portable) => {
			recheckOverride?.();
			return admissionOutcome(events, ref, { ...options, portable });
		},
	});
	delete selection.tierScope;
	selection.tierAdmitted = true;
	if (selection.tier.kind === "routed" || selection.tier.kind === "static") selection.model = selection.tier.model;
	if (selection.tier.kind === "exhausted") return selection.tier.block;
	// The binding is handed to `resolveTier`, so it is never `unmapped` here.
	if (selection.tier.kind === "unavailable") {
		if (getModelResolution().onUnavailable === "error")
			throw new Error(`Model tier @${selection.tier.tier} is unavailable.`);
		selection.model = selection.tierParent;
		selection.outcome = "fallback";
		delete selection.tierBinding;
		// An approved tier cannot silently become the inherited route, even to probe it.
		beforeFallback?.();
		if (selection.baselineRefusal !== undefined) throw new Error(selection.baselineRefusal);
		if (selection.parentBaseline) {
			const parent = await admitParentBaseline(selection, registry, events, options, recheckOverride, beforeFallback);
			if (parent.block) return parent.block;
			selection.tierParent = parent.model;
		}
		selection.model = selection.tierParent;
		selection.fallback = modelFallbackTo(selection.requested ?? `@${selection.tier.tier}`, selection.tierParent);
	}
	delete selection.tierParent;
	delete selection.parentBaseline;
	return undefined;
}
