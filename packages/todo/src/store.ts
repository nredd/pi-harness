import type { StepItem, StepsSnapshot } from "./types.ts";

/** Internal per-session checklist state. */
export interface SessionStepsState {
	/** Ordered step items. */
	steps: StepItem[];
	/** Epoch milliseconds of the last update. */
	updatedAt: number;
	/** Most recently seeded plan identifier, if any. */
	planId?: string;
}

const sessions = new Map<string, SessionStepsState>();

/** Extract a non-nullish session identifier from a Pi context. */
export function sid(ctx: { sessionManager: { getSessionId(): string } }): string {
	return ctx.sessionManager.getSessionId() ?? "";
}

/** Read a session's stored checklist state, or a fresh empty state when absent. */
export function getStepsState(sessionId: string): SessionStepsState {
	const existing = sessions.get(sessionId);
	if (!existing) return { steps: [], updatedAt: 0 };
	return {
		steps: existing.steps.map((step) => ({ ...step })),
		updatedAt: existing.updatedAt,
		...(existing.planId !== undefined ? { planId: existing.planId } : {}),
	};
}

/** Build a frozen-contract {@link StepsSnapshot} for a session. */
export function getStepsSnapshot(sessionId: string): StepsSnapshot {
	const state = getStepsState(sessionId);
	return {
		version: 1,
		sessionId,
		steps: state.steps,
		updatedAt: state.updatedAt,
	};
}

/** Replace a session's checklist state and return its updated {@link StepsSnapshot}. */
export function setStepsState(sessionId: string, next: SessionStepsState): StepsSnapshot {
	const cloned: SessionStepsState = {
		steps: next.steps.map((step) => ({ ...step })),
		updatedAt: next.updatedAt,
		...(next.planId !== undefined ? { planId: next.planId } : {}),
	};
	sessions.set(sessionId, cloned);
	return {
		version: 1,
		sessionId,
		steps: cloned.steps.map((step) => ({ ...step })),
		updatedAt: cloned.updatedAt,
	};
}

/** Evict a session's checklist state on shutdown. */
export function evictStepsSession(sessionId: string): void {
	sessions.delete(sessionId);
}

/** Test-only helper to clear all in-memory session state. */
export function __resetStepsState(): void {
	sessions.clear();
}
