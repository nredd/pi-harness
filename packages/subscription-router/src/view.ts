export interface ProviderDisplay {
	full: string;
	compact: string;
	footer?: { show?: Array<{ name: string } | { durationMs: number }>; placeholder?: boolean };
}
