/** Session-local reconciliation state. No queue readiness or authority is inferred here. */
export const RECONCILIATIONS = ["actionable", "owner_wait", "external_wait", "complete"] as const;
export type Reconciliation = (typeof RECONCILIATIONS)[number];
export type WatchdogStatus = "active" | "suspended" | "stopped";

export interface Receipt {
	assignment: string;
	epoch: number;
	result: Reconciliation;
}

export interface WatchdogState {
	assignment: string;
	status: WatchdogStatus;
	epoch: number;
	/** Material event identities already observed in this assignment. */
	events: readonly string[];
	receipt?: Receipt;
	/** Nudges sent since the last material event, resume or fresh receipt: the nudge debt. */
	nudges: number;
	/** Blocked wake checks (Plan mode, parked quota) since the root was last unblocked; see `DEFER_LIMIT`. */
	deferrals: number;
	/** Consecutive `actionable` receipts with no material event, human input or wait receipt between. */
	actionables: number;
	stalled: boolean;
}

/** The only place material-event identities are spelled; duplicates are ignored by identity. */
export const eventId = {
	agent: (id: string, settleSeq: number): string => `agent:${id}:${settleSeq}`,
	monitorMatch: (id: string, firstLine: unknown, lastLine: unknown): string =>
		`monitor:match:${id}:${firstLine}:${lastLine}`,
	monitorStop: (id: string): string => `monitor:stop:${id}`,
	input: (seq: number): string => `input:${seq}`,
};

export function startAssignment(assignment: string): WatchdogState {
	return {
		assignment,
		status: "active",
		epoch: 0,
		events: [],
		nudges: 0,
		deferrals: 0,
		actionables: 0,
		stalled: false,
	};
}

/** Duplicate notifications do not create another nudge budget. */
export function materialEvent(state: WatchdogState, id: string): WatchdogState {
	if (state.status === "stopped" || !id || state.events.includes(id)) return state;
	return {
		...state,
		epoch: state.epoch + 1,
		events: [...state.events, id],
		receipt: undefined,
		nudges: 0,
		deferrals: 0,
		actionables: 0,
	};
}

/** Human input is a material event that also gives a stalled assignment a fresh nudge budget. */
export function humanInput(state: WatchdogState, id: string): WatchdogState {
	const next = materialEvent(state, id);
	return next === state ? state : { ...next, stalled: false };
}

/** A receipt applies only to exactly the assignment and epoch the root reconciled. */
export function reconcile(state: WatchdogState, receipt: Receipt): WatchdogState {
	if (state.status !== "active" || receipt.assignment !== state.assignment || receipt.epoch !== state.epoch)
		return state;
	// A fresh receipt for the current epoch answers the outstanding nudge.
	const actionables = receipt.result === "actionable" ? state.actionables + 1 : 0;
	if (receipt.result === "complete")
		return { ...state, receipt, status: "stopped", nudges: 0, actionables, stalled: false };
	return { ...state, receipt, nudges: 0, actionables, stalled: false };
}

/** Provider errors and aborts suspend automatic wakes until the owner explicitly resumes. */
export function suspend(state: WatchdogState): WatchdogState {
	return state.status === "active" ? { ...state, status: "suspended" } : state;
}

export function resume(state: WatchdogState): WatchdogState {
	if (state.status === "stopped" || (state.status === "active" && !state.stalled)) return state;
	return { ...state, status: "active", stalled: false, nudges: 0, deferrals: 0, actionables: 0 };
}

export function stop(state: WatchdogState): WatchdogState {
	return { ...state, status: "stopped", stalled: false };
}

/** Consecutive `actionable` receipts without any other change before the root is flagged as stalled. */
export const ACTIONABLE_CAP = 3;

export type Decision = "quiet" | "nudge" | "stall";

/**
 * One turn per receipt; an ignored nudge becomes a visible stall, never another turn.
 * Without a material event or an `actionable` self-report there is nothing to reconcile, so stay quiet.
 */
export function decide(state: WatchdogState): Decision {
	if (state.status !== "active" || state.stalled) return "quiet";
	if (state.receipt && state.receipt.result !== "actionable") return "quiet";
	if (state.nudges > 0 || state.actionables >= ACTIONABLE_CAP) return "stall";
	return state.receipt || state.epoch > 0 ? "nudge" : "quiet";
}

export function recordDecision(state: WatchdogState, decision: Decision): WatchdogState {
	if (decision === "nudge") return { ...state, nudges: state.nudges + 1 };
	if (decision === "stall") return { ...state, stalled: true };
	return state;
}

/** Blocked wake checks before the re-check polling gives up until the next unblocking event. */
export const DEFER_LIMIT = 120;

/** A wake found the root blocked (Plan mode or parked quota): spend one re-check. */
export function defer(state: WatchdogState): WatchdogState {
	return { ...state, deferrals: state.deferrals + 1 };
}

/** The root may be unblocked (an unpark, a wake that ran): restore the full re-check budget. */
export function unblock(state: WatchdogState): WatchdogState {
	return state.deferrals ? { ...state, deferrals: 0 } : state;
}

/**
 * The wake timer is a function of state only: exactly one wake is pending iff this is true.
 * It holds while a nudge or a stall still has to be evaluated and the re-check budget remains.
 */
export function shouldBeArmed(state: WatchdogState | undefined): boolean {
	return state !== undefined && decide(state) !== "quiet" && state.deferrals < DEFER_LIMIT;
}
