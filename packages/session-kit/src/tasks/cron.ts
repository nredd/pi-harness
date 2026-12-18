/**
 * Pure TypeScript 5-field cron parser and next-fire calculator (`min hour dom month dow`).
 *
 * Supports `*`, `* /n`, single numbers, ranges `a-b`, stepped ranges `a-b/n`, and comma lists.
 * Day-of-week accepts `0-6` (Sunday = 0) and `7` as an alias for Sunday (`0`).
 */

/** Parsed 5-field cron schedule with allowed integer sets per calendar field. */
export interface CronSchedule {
	readonly source: string;
	readonly minutes: ReadonlySet<number>;
	readonly hours: ReadonlySet<number>;
	readonly daysOfMonth: ReadonlySet<number>;
	readonly months: ReadonlySet<number>;
	readonly daysOfWeek: ReadonlySet<number>;
	readonly domWildcard: boolean;
	readonly dowWildcard: boolean;
}

const MAX_SCAN_MINUTES = 366 * 24 * 60;

function parseField(raw: string, min: number, max: number, label: string, wrapSeven = false): Set<number> {
	const out = new Set<number>();
	const parts = raw.split(",");
	for (const part of parts) {
		const [rangePart, stepPart, extra] = part.split("/");
		if (!rangePart || extra !== undefined) {
			throw new Error(`Invalid cron ${label} token "${part}"`);
		}
		const step = stepPart === undefined ? 1 : Number(stepPart);
		if (!Number.isInteger(step) || step < 1) {
			throw new Error(`Invalid cron ${label} step "${stepPart}"`);
		}
		let start: number;
		let end: number;
		if (rangePart === "*") {
			start = min;
			end = max;
		} else if (rangePart.includes("-")) {
			const [loStr, hiStr, extraDash] = rangePart.split("-");
			if (!loStr || !hiStr || extraDash !== undefined) {
				throw new Error(`Invalid cron ${label} range "${rangePart}"`);
			}
			start = Number(loStr);
			end = Number(hiStr);
		} else {
			start = Number(rangePart);
			end = stepPart === undefined ? start : max;
		}
		if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
			throw new Error(`Cron ${label} value out of bounds in "${part}" (${min}-${max})`);
		}
		for (let v = start; v <= end; v += step) {
			out.add(wrapSeven && v === 7 ? 0 : v);
		}
	}
	return out;
}

/** Parse a standard 5-field cron expression (`minute hour day-of-month month day-of-week`). */
export function parseCron(expression: string): CronSchedule {
	const trimmed = expression.trim();
	const fields = trimmed.split(/\s+/);
	if (fields.length !== 5) {
		throw new Error(`Cron expression must have 5 fields (got ${fields.length}): "${expression}"`);
	}
	const [minRaw, hourRaw, domRaw, monthRaw, dowRaw] = fields as [string, string, string, string, string];
	return {
		source: trimmed,
		minutes: parseField(minRaw, 0, 59, "minute"),
		hours: parseField(hourRaw, 0, 23, "hour"),
		daysOfMonth: parseField(domRaw, 1, 31, "day-of-month"),
		months: parseField(monthRaw, 1, 12, "month"),
		daysOfWeek: parseField(dowRaw, 0, 7, "day-of-week", true),
		domWildcard: domRaw === "*",
		dowWildcard: dowRaw === "*",
	};
}

/** Return the next epoch timestamp (in ms) strictly after `afterMs` matching `schedule`, or `undefined`. */
export function nextCronRun(schedule: CronSchedule, afterMs: number): number | undefined {
	// Advance to the start of the next whole minute strictly after `afterMs`.
	const startMinute = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
	for (let offset = 0; offset < MAX_SCAN_MINUTES; offset++) {
		const candidate = startMinute + offset * 60_000;
		const d = new Date(candidate);
		if (!schedule.months.has(d.getMonth() + 1)) continue;
		const domMatch = schedule.daysOfMonth.has(d.getDate());
		const dowMatch = schedule.daysOfWeek.has(d.getDay());
		const dayMatch =
			schedule.domWildcard && schedule.dowWildcard
				? true
				: schedule.domWildcard
					? dowMatch
					: schedule.dowWildcard
						? domMatch
						: domMatch || dowMatch;
		if (!dayMatch) continue;
		if (!schedule.hours.has(d.getHours())) continue;
		if (!schedule.minutes.has(d.getMinutes())) continue;
		return candidate;
	}
	return undefined;
}
