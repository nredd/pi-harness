/**
 * Transient inspector: the listener half of `pi-harness:inspector:v1:open`. A report opens in a scrollable
 * overlay that is not a session entry, not a transcript row and never reaches the model. Only the interactive
 * TUI claims; every other mode leaves the event unclaimed so the emitter keeps its own fallback.
 */

import { copyToClipboard, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	INSPECTOR_OPEN_EVENT,
	type InspectorHandle,
	type InspectorOpenPayload,
	type InspectorReport,
} from "../inspector-client.ts";
import { type InspectorState, InspectorView } from "./view.ts";

interface Live {
	/** The handle of the open that currently owns the overlay; superseded handles go inert. */
	owner: symbol;
	state: InspectorState;
	view?: InspectorView;
	requestRender?: () => void;
	done?: () => void;
	closeRequested: boolean;
	finish: (owner: symbol) => void;
}

const normalize = (report: InspectorReport): Required<InspectorReport> => ({
	title: report.title,
	body: report.body,
	copyText: report.copyText ?? report.body,
});

const isPayload = (value: unknown): value is InspectorOpenPayload => {
	const p = value as Partial<InspectorOpenPayload> | null;
	return (
		typeof p === "object" &&
		p !== null &&
		p.version === 1 &&
		typeof p.title === "string" &&
		typeof p.body === "string" &&
		(p.copyText === undefined || typeof p.copyText === "string") &&
		typeof p.claim === "function"
	);
};

export function register(pi: ExtensionAPI, copy: (text: string) => Promise<void> = copyToClipboard): void {
	let ctx: ExtensionContext | undefined;
	let live: Live | undefined;
	/** `closed` resolvers of every handle still waiting, keyed by owner. */
	const waiting = new Map<symbol, () => void>();

	const release = (owner: symbol): void => {
		waiting.get(owner)?.();
		waiting.delete(owner);
	};

	const detach = (target: Live): void => {
		if (live === target) live = undefined;
	};

	const closeLive = (target: Live): void => {
		detach(target);
		target.closeRequested = true;
		target.done?.();
	};

	const open = (payload: InspectorOpenPayload): void => {
		const host = ctx;
		if (!host?.hasUI || host.mode !== "tui") return;
		const owner = Symbol("inspector");
		const report = normalize(payload);
		const closed = new Promise<void>((resolve) => waiting.set(owner, resolve));
		const handle: InspectorHandle = {
			update(next) {
				const current = live;
				if (!current || current.owner !== owner) return;
				const merged = { ...current.state.report };
				if (next.title !== undefined) merged.title = next.title;
				if (next.body !== undefined) {
					// Unless the caller sets it, copy text keeps following the body.
					if (next.copyText === undefined && merged.copyText === merged.body) merged.copyText = next.body;
					merged.body = next.body;
				}
				if (next.copyText !== undefined) merged.copyText = next.copyText;
				current.state.report = merged;
				current.requestRender?.();
			},
			close() {
				const current = live;
				if (!current || current.owner !== owner) return;
				closeLive(current);
			},
			closed,
		};

		if (live) {
			// A repeated open replaces the report in the mounted overlay; the earlier handle goes inert.
			release(live.owner);
			live.owner = owner;
			live.state.report = report;
			live.view?.reset();
			live.requestRender?.();
			payload.claim(handle);
			return;
		}

		const current: Live = {
			owner,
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
						onClose: () => closeLive(current),
						onCopy: copy,
					});
					if (current.closeRequested) queueMicrotask(() => done());
					return current.view;
				},
				{ overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 } },
			)
			.catch(() => undefined)
			.finally(() => {
				detach(current);
				current.done = undefined;
				current.finish(current.owner);
			});
	};

	pi.on("session_start", (_event, context) => {
		ctx = context;
	});
	pi.on("session_shutdown", () => {
		if (live) closeLive(live);
		ctx = undefined;
	});
	pi.events.on(INSPECTOR_OPEN_EVENT, (payload) => {
		if (isPayload(payload)) open(payload);
	});
}
