/** Every tunable number of the routing rule, in one place. A profile's `policy` overrides only what it names. */
export const DEFAULTS = {
	/**
	 * The substitution factor less one: members the best beats by no more than this fraction form the band a
	 * placement chooses from, and a warm session leaves its previous model only for a score outside it. The default
	 * of `diversity-balanced`, decided in #1881: a warm session moves only for more than twice its score plus
	 * the floor. Every other v1 policy defaults to no margin.
	 */
	switchMargin: 1,
	/** The fixed margin of legacy `balanced`, which has no floor. Its bytes never move. */
	legacyMargin: 0.2,
	/** Added to a v1 margin's threshold so the band does not close near zero: one point of a window. Decided. */
	marginFloor: 0.01,
	/** Least share of a window's duration a `pace` score divides by, so an imminent reset cannot dominate. */
	timeLeftFloor: 0.05,
	/** Most a spread `pace` score counts for, so one window about to reset cannot absorb a whole fan-out. */
	headroomCap: 5,
	/** How strongly a quota group's dispatch heat divides its score. */
	heatWeight: 1,
	/** Half-life of dispatch heat (5 min). */
	halfLifeMs: 5 * 60_000,
	/** How long after a session's last response its prompt cache is taken to be warm when its lifetime is unknown (5 min). */
	warmSessionMs: 5 * 60_000,
	/** How long past retrieval an expired reading still ranks as measured (15 min, three cache TTLs). */
	staleGraceMs: 15 * 60_000,
} as const;
