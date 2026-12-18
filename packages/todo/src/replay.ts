import type { SessionStepsState } from "./store.ts";
import {
	isRecord,
	isStepStatus,
	LEGACY_STATE_ENTRY_TYPE,
	MAX_STEPS,
	MAX_TITLE_LENGTH,
	STEPS_STATE_ENTRY_TYPE,
	type StepItem,
	type StepStatus,
} from "./types.ts";

const LEGACY_STATUS_MAP: Readonly<Record<string, StepStatus>> = {
	pending: "pending",
	in_progress: "in_progress",
	completed: "done",
	deferred: "skipped",
};

function clipTitle(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.length <= MAX_TITLE_LENGTH) return trimmed;
	return `${trimmed.slice(0, MAX_TITLE_LENGTH - 3).trimEnd()}...`;
}

function parseNativeEntry(data: unknown): SessionStepsState | undefined {
	if (!isRecord(data) || data.version !== 1) return undefined;
	if (!Array.isArray(data.steps)) return undefined;
	if (typeof data.updatedAt !== "number" || !Number.isFinite(data.updatedAt)) return undefined;
	if (data.planId !== undefined && typeof data.planId !== "string") return undefined;

	const steps: StepItem[] = [];
	for (const raw of data.steps) {
		if (!isRecord(raw) || typeof raw.title !== "string" || !isStepStatus(raw.status)) return undefined;
		const title = raw.title.trim();
		if (title.length === 0 || title.length > MAX_TITLE_LENGTH) return undefined;
		steps.push({ title, status: raw.status });
	}
	if (steps.length > MAX_STEPS) return undefined;

	return {
		steps,
		updatedAt: data.updatedAt,
		...(data.planId !== undefined ? { planId: data.planId } : {}),
	};
}

function parseLegacySnapshot(data: unknown): SessionStepsState | undefined {
	if (!isRecord(data) || !Array.isArray(data.tasks)) return undefined;
	const steps: StepItem[] = [];
	for (const raw of data.tasks) {
		if (!isRecord(raw) || typeof raw.subject !== "string" || typeof raw.status !== "string") continue;
		if (raw.status === "deleted") continue;
		const status = LEGACY_STATUS_MAP[raw.status];
		if (!status) continue;
		const title = clipTitle(raw.subject);
		if (title.length === 0) continue;
		steps.push({ title, status });
		if (steps.length >= MAX_STEPS) break;
	}
	const planId =
		isRecord(data.plan) && typeof data.plan.id === "string" && data.plan.id.length > 0 ? data.plan.id : undefined;
	return {
		steps,
		updatedAt: 0,
		...(planId !== undefined ? { planId } : {}),
	};
}

/**
 * Replay the active checklist state from a session branch.
 *
 * Reads `pi-steps-state` (`version: 1`) custom entries as authoritative. For
 * resumed sessions created before the cutover, falls back read-only to legacy
 * `rpiv-todo-state` custom entries (mapping `completed -> done`,
 * `deferred -> skipped`, and filtering `deleted`).
 */
export function replayStepsFromBranch(branch: Iterable<unknown>): SessionStepsState {
	let result: SessionStepsState = { steps: [], updatedAt: 0 };
	let hasNativeState = false;

	for (const entry of branch) {
		if (!isRecord(entry) || entry.type !== "custom") continue;
		if (entry.customType === STEPS_STATE_ENTRY_TYPE) {
			const parsed = parseNativeEntry(entry.data);
			if (parsed) {
				result = parsed;
				hasNativeState = true;
			}
			continue;
		}
		if (!hasNativeState && entry.customType === LEGACY_STATE_ENTRY_TYPE) {
			const parsed = parseLegacySnapshot(entry.data);
			if (parsed) result = parsed;
		}
	}

	return result;
}

function readPlanMode(entries: readonly unknown[]): boolean | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (!isRecord(entry)) continue;
		if (entry.type === "custom" && entry.customType === "plan-mode-state") {
			if (isRecord(entry.data) && typeof entry.data.enabled === "boolean") {
				return entry.data.enabled;
			}
		}
		const message = entry.type === "message" ? entry.message : entry;
		if (!isRecord(message)) continue;
		if (message.role !== "custom" || message.customType !== "plan-mode-transition") continue;
		if (!isRecord(message.details) || message.details.version !== 1) continue;
		if (message.details.mode === "plan" || message.details.mode === "plan-auto") return true;
		if (message.details.mode === "normal") return false;
	}
	return undefined;
}

/**
 * Determine whether Plan Mode is active on the current branch or message list.
 * Branch entries take precedence over compacted message lists.
 */
export function isPlanModeActive(branch: readonly unknown[], messages: readonly unknown[]): boolean {
	return readPlanMode(branch) ?? readPlanMode(messages) ?? false;
}

/**
 * Return whether the latest `compaction` entry on `branch` already embeds a
 * `Steps:` section inside `<orchestration_state>`.
 */
export function hasCompactionStepsSpine(branch: readonly unknown[]): boolean {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (!isRecord(entry) || entry.type !== "compaction") continue;
		return (
			typeof entry.summary === "string" &&
			entry.summary.includes("<orchestration_state>") &&
			entry.summary.includes("\nSteps:\n")
		);
	}
	return false;
}
