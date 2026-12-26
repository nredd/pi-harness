export function toBoolean(value: unknown): boolean {
	return value === true || value === "true" || value === 1;
}

/** Only a JSON boolean is a read state flag; anything else (absent, `null`, `"true"`, `1`) is unknown. */
export function toOptionalBoolean(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

export function toFiniteNumber(value: unknown, fallback: number): number {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return fallback;
}

export function toOptionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * A helper error code as rendered. Helpers are untrusted: anything but a short plain identifier could carry prose
 * or private data into model-facing text.
 * @param code The code as the helper sent it.
 * @returns The code itself, or `unknown`.
 */
export function renderedErrorCode(code: string): string {
	return /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : "unknown";
}
