/** Every tunable number of the routing rule, in one place. A profile's `policy` overrides only what it names. */
export const DEFAULTS = {
	/** A new prompt leaves its previous model only for a score more than this fraction better. */
	switchMargin: 0.2,
	/** Least share of a window's duration a `pace` score divides by, so an imminent reset cannot dominate. */
	timeLeftFloor: 0.05,
	/** Most a spread `pace` score counts for, so one window about to reset cannot absorb a whole fan-out. */
	headroomCap: 5,
	/** What a quota group's idle time multiplies its score by: just routed, then never or long ago. */
	idleRange: [1, 2],
	/** How strongly a quota group's dispatch heat divides its score. */
	heatWeight: 1,
	/** Half-life of dispatch heat and of the idle factor (5 min). */
	halfLifeMs: 5 * 60_000,
	/** A user turn this soon after its quota group's last dispatch compares scores without spread (5 min). */
	warmSessionMs: 5 * 60_000,
	/** How long past retrieval an expired reading still ranks as measured (15 min, three cache TTLs). */
	staleGraceMs: 15 * 60_000,
} as const;
