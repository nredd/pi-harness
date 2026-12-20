/** Owner of an open menu or viewer: aborted or no longer current once the session moves on. */
export interface MenuLifecycle {
	signal: AbortSignal;
	isCurrent(): boolean;
}
