/**
 * Transient inspector: the listener half of `pi-harness:inspector:v1:open`. A report opens in a scrollable
 * overlay that is not a session entry, not a transcript row and never reaches the model. Only the interactive
 * TUI claims; every other mode leaves the event unclaimed so the emitter keeps its own fallback.
 */

import { copyToClipboard, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	INSPECTOR_OPEN_EVENT,
	INSPECTOR_TABS_EVENT,
	type InspectorHandle,
	type InspectorOpenPayload,
	type InspectorReport,
} from "../inspector-client.ts";
import { type InspectorState, InspectorView } from "./view.ts";

/** Why a claimed inspector handle closed. */
export type InspectorCloseReason = "dismissed" | "closed" | "replaced" | "shutdown" | "failed";

const closeReasons = new WeakMap<InspectorHandle, InspectorCloseReason>();

/**
 * Return why a handle created by {@link register} closed, or `undefined` while still open or for
 * handles created by another listener.
 *
 * @param handle - Inspector handle returned from a claimed `pi-harness:inspector:v1:open` event.
 * @returns The terminal close reason once `handle.closed` has settled, or `undefined` otherwise.
 */
export function inspectorCloseReason(handle: InspectorHandle): InspectorCloseReason | undefined {
	return closeReasons.get(handle);
}

interface Live {
	/** The handle of the open that currently owns the overlay; superseded handles go inert. */
	owner: symbol;
	handle: InspectorHandle;
	onFailure?: () => void;
	state: InspectorState;
	view?: InspectorView;
	requestRender?: () => void;
	done?: () => void;
	closeRequested: boolean;
	closeReason?: InspectorCloseReason;
	finish: (owner: symbol, reason: InspectorCloseReason) => void;
}

const normalize = (report: InspectorReport): InspectorState["report"] => ({
	title: report.title,
	body: report.body,
	copyText: report.copyText ?? report.body,
	tabs: report.tabs ?? [],
});

const validTabs = (value: unknown): value is NonNullable<InspectorReport["tabs"]> =>
	Array.isArray(value) && value.every((tab) => tab && typeof tab.label === "string" && typeof tab.body === "string");

const isPayload = (value: unknown): value is InspectorOpenPayload => {
	const p = value as Partial<InspectorOpenPayload> | null;
	return (
		typeof p === "object" &&
		p !== null &&
		p.version === 1 &&
		typeof p.title === "string" &&
		typeof p.body === "string" &&
		(p.copyText === undefined || typeof p.copyText === "string") &&
		(p.tabs === undefined || validTabs(p.tabs)) &&
		typeof p.claim === "function"
	);
};

/**
 * Register the transient inspector listener on `pi-harness:inspector:v1:open` and bind it to
 * `session_start` / `session_shutdown`. Claims reports only when an interactive TUI session is
 * active, replaces any mounted overlay in place on repeated opens, and falls back to
 * `ctx.ui.notify` (or `process.stderr` if no UI is active) if `ui.custom` rejects.
 *
 * @param pi - Extension API whose event bus and session lifecycle hooks are subscribed.
 * @param copy - Clipboard writer invoked when the user presses `y` in the overlay; defaults to Pi's `copyToClipboard`.
 * @returns Nothing. Malformed payloads and non-TUI modes are ignored without throwing.
 */
export function register(pi: ExtensionAPI, copy: (text: string) => Promise<void> = copyToClipboard): void {
	let ctx: ExtensionContext | undefined;
	let live: Live | undefined;
	/** `closed` resolvers of every handle still waiting, keyed by owner. */
	const waiting = new Map<symbol, (reason: InspectorCloseReason) => void>();

	const release = (owner: symbol, reason: InspectorCloseReason): void => {
		waiting.get(owner)?.(reason);
		waiting.delete(owner);
	};

	const detach = (target: Live): void => {
		if (live === target) live = undefined;
	};

	const closeLive = (target: Live, reason: InspectorCloseReason): void => {
		detach(target);
		target.closeRequested = true;
		target.closeReason ??= reason;
		target.done?.();
	};

	const open = (payload: InspectorOpenPayload): void => {
		const host = ctx;
		if (!host?.hasUI || host.mode !== "tui") return;
		const owner = Symbol("inspector");
		const report = normalize(payload);
		const closed = new Promise<void>((resolve) => {
			waiting.set(owner, (reason) => {
				closeReasons.set(handle, reason);
				resolve();
			});
		});
		const handle: InspectorHandle = {
			update(next) {
				const current = live;
				if (!current || current.owner !== owner) return;
				if (
					!next ||
					typeof next !== "object" ||
					("title" in next && typeof next.title !== "string") ||
					("body" in next && typeof next.body !== "string") ||
					("copyText" in next && typeof next.copyText !== "string") ||
					("tabs" in next && !validTabs(next.tabs))
				)
					return;
				const merged = { ...current.state.report };
				if (next.title !== undefined) merged.title = next.title;
				if (next.body !== undefined) {
					// Unless the caller sets it, copy text keeps following the body.
					if (next.copyText === undefined && merged.copyText === merged.body) merged.copyText = next.body;
					merged.body = next.body;
				}
				if (next.copyText !== undefined) merged.copyText = next.copyText;
				if (next.tabs !== undefined) merged.tabs = next.tabs;
				current.state.report = merged;
				current.requestRender?.();
			},
			close() {
				const current = live;
				if (!current || current.owner !== owner) return;
				closeLive(current, "closed");
			},
			onFailure(handler) {
				const current = live;
				if (!current || current.owner !== owner) return;
				current.onFailure = handler;
			},
			closed,
		};

		if (live) {
			// A repeated open replaces the report in the mounted overlay; the earlier handle goes inert.
			live.onFailure = undefined;
			release(live.owner, "replaced");
			live.owner = owner;
			live.handle = handle;
			live.state.report = report;
			live.view?.reset();
			live.requestRender?.();
			payload.claim(handle);
			return;
		}

		const current: Live = {
			owner,
			handle,
			state: { report },
			closeRequested: false,
			finish: release,
		};
		live = current;
		payload.claim(handle);
		void host.ui
			.custom<void>(
				(tui, theme, _kb, done) => {
					current.requestRender = () => tui.requestRender();
					current.done = () => done();
					current.view = new InspectorView({
						state: current.state,
						theme,
						rows: () => tui.terminal.rows,
						requestRender: () => tui.requestRender(),
						onClose: () => closeLive(current, "dismissed"),
						onCopy: copy,
					});
					if (current.closeRequested) queueMicrotask(() => done());
					return current.view;
				},
				{ overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 } },
			)
			.catch(() => {
				if (current.closeReason !== undefined) return;
				current.closeReason = "failed";
				const onFailure = current.onFailure;
				current.onFailure = undefined;
				if (onFailure) {
					// Detach first so a fallback inspector opened by the callback mounts fresh
					// instead of replacing this failed owner.
					detach(current);
					try {
						onFailure();
					} catch {
						// A stale producer sink must not turn mount failure into an unhandled rejection.
					}
					return;
				}
				const { title, body } = current.state.report;
				const text = body ? `${title}\n${body}` : title;
				try {
					if (ctx?.hasUI) ctx.ui.notify(text, "info");
					else process.stderr.write(`${text}\n`);
				} catch {
					// The fallback sink may have closed with the failed overlay.
				}
			})
			.finally(() => {
				current.onFailure = undefined;
				detach(current);
				current.done = undefined;
				current.finish(current.owner, current.closeReason ?? "closed");
			});
	};

	pi.on("session_start", (_event, context) => {
		ctx = context;
	});
	pi.on("session_shutdown", () => {
		if (live) closeLive(live, "shutdown");
		ctx = undefined;
	});
	pi.events.on(INSPECTOR_TABS_EVENT, (payload: unknown) => {
		if (
			ctx?.hasUI &&
			ctx.mode === "tui" &&
			payload &&
			typeof payload === "object" &&
			"claim" in payload &&
			typeof payload.claim === "function"
		)
			payload.claim();
	});
	pi.events.on(INSPECTOR_OPEN_EVENT, (payload) => {
		if (isPayload(payload)) open(payload);
	});
}
