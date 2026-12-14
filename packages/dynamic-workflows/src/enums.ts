/** Classifies a workflow capability by its runtime and documentation role. */
export enum CapabilityClassification {
	RUNTIME_GLOBAL = "runtime-global",
	WORKFLOW_TOOL_INPUT = "workflow-tool-input",
	SCRIPT_CONTRACT = "script-contract",
	COMPATIBILITY_BEHAVIOR = "compatibility-behavior",
	INTERNAL_SUBSTRATE = "internal-substrate",
	DYNAMIC_REFERENCE = "dynamic-reference",
}

/** Declares whether workflow authors should use a capability. */
export enum CapabilitySupport {
	SUPPORTED = "supported",
	COMPATIBILITY = "compatibility",
	INTERNAL = "internal",
}

/** Identifies the model-visible surface responsible for discovery. */
export enum DiscoveryPlacement {
	COMPACT_GUIDANCE = "compact-guidance",
	WORKFLOW_AUTHORING_SKILL = "workflow-authoring-skill",
	NONE = "none",
}

/** Names the subsystem that owns a capability's behavior. */
export enum CapabilityOrigin {
	PROJECT = "project",
	TOOL_ADAPTER = "tool-adapter",
	VM_REALM = "vm-realm",
	LIVE_CONFIGURATION = "live-configuration",
}

/** Severity carried by capability-alignment diagnostics. */
export enum DiagnosticSeverity {
	ERROR = "error",
	WARNING = "warning",
	INFORMATION = "information",
}
