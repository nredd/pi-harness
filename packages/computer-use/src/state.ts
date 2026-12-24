import { AsyncLocalStorage } from "node:async_hooks";
import type { CdpPageSnapshot } from "./cdp.ts";
import type { ImageMode } from "./contract.ts";
import type { WindowNote } from "./note.ts";
import {
	type LookResponse,
	type Outline,
	restoreOutline,
	type SerializedOutline,
	serializeOutline,
} from "./outline.ts";
import type { DeliveryProvenance } from "./revocation.ts";
import { StateStore, type StoredState } from "./runtime.ts";

interface StateTargetSnapshot {
	pid: number;
	windowId: number;
	windowRef?: string;
}

export interface CurrentTarget {
	appName: string;
	appId?: string;
	legacyIdentity?: true;
	bundleId?: string;
	pid: number;
	windowTitle: string;
	windowId: number;
	windowRef?: string;
	nativeWindowRef?: string;
	/** The root's kind when it was resolved: a CG window id never re-identifies a sheet as a window or back. */
	rootKind?: string;
	/** Windows: discovery could not bind this root to a verifiable window instance. */
	instanceUnavailable?: true;
}

export interface CurrentCapture {
	stateId: string;
	width: number;
	height: number;
	scaleFactor: number;
	timestamp: number;
}

/** Deferred desktop state/outline persistence committed only at the final delivery boundary. */
export interface DesktopCommit {
	state: OperationState;
	stateId: string;
	resourceKey: string;
	epoch: number;
	provenance: DeliveryProvenance;
	/** Provenances active before this capture replaced them; restored if the commit is discarded. */
	previousProvenances: Array<DeliveryProvenance | undefined>;
	saveOutline: boolean;
	expectedLookId?: string;
	signal?: AbortSignal;
}

/** Deferred browser state persistence committed only at the final delivery boundary. */
export interface BrowserCommit {
	resourceKey: string;
	epoch: number;
	provenance: DeliveryProvenance;
	snapshot: CdpPageSnapshot;
}

/** Provenance and deferred state commits tracked across all awaits of one tool invocation. */
export interface DeliveryContext {
	provenances: Array<DeliveryProvenance | undefined>;
	desktopCommit?: DesktopCommit;
	browserCommit?: BrowserCommit;
}

export interface OperationState {
	currentTarget?: CurrentTarget;
	currentCapture?: CurrentCapture;
	currentStateTarget?: StateTargetSnapshot;
	currentImageMode?: ImageMode;
	currentLook?: LookResponse;
	currentOutline?: Outline;
	currentNote?: WindowNote;
	resourceKey?: string;
	epoch?: number;
	provenance?: DeliveryProvenance;
	delivery?: DeliveryContext;
	browserSnapshot?: CdpPageSnapshot;
	contextId?: string;
}

interface DesktopObservation {
	kind: "desktop";
	target: CurrentTarget;
	capture: CurrentCapture;
	look: Omit<LookResponse, "parsedOutline" | "outline">;
	outline: SerializedOutline;
	note?: WindowNote;
	imageMode?: ImageMode;
}

interface BrowserObservation {
	kind: "browser";
	snapshot: CdpPageSnapshot;
	outline: SerializedOutline;
}

export type UiObservation = DesktopObservation | BrowserObservation;

export class SavedStates {
	readonly store = new StateStore<UiObservation>(128);
	readonly operations = new AsyncLocalStorage<OperationState>();

	current(): OperationState {
		const state = this.operations.getStore();
		if (!state) throw new Error("Computer-use operation state is unavailable.");
		return state;
	}

	get(stateId: string): StoredState<UiObservation> | undefined {
		return this.store.get(stateId);
	}

	set(record: StoredState<UiObservation>): void {
		this.store.set(record);
	}

	clear(): void {
		this.store.clear();
	}

	/** Delete every stored record rejected by `isAllowed`. */
	purgeRevoked(isAllowed: (provenance: DeliveryProvenance | undefined) => boolean): void {
		this.store.purge((record) => isAllowed(record.provenance));
	}

	hydrate(record: StoredState<UiObservation> | undefined): OperationState {
		if (!record) return {};
		if (record.value.kind === "browser") {
			const outline = restoreOutline(record.value.outline);
			return {
				currentCapture: {
					stateId: record.stateId,
					width: 0,
					height: 0,
					scaleFactor: 1,
					timestamp: record.value.snapshot.capturedAt,
				},
				currentLook: {
					lookId: record.value.snapshot.snapshotId,
					capturedAt: record.value.snapshot.capturedAt / 1000,
					window: {
						windowId: 0,
						framePoints: { x: 0, y: 0, w: 1, h: 1 },
						scaleFactor: 1,
						isModal: false,
						role: "document",
						subrole: "",
					},
					outline: outline.root,
					timings: {},
					parsedOutline: outline,
				},
				currentOutline: outline,
				resourceKey: record.resourceKey,
				epoch: record.epoch,
				provenance: record.provenance,
				browserSnapshot: record.value.snapshot,
				contextId: record.value.snapshot.contextId,
			};
		}
		const outline = restoreOutline(record.value.outline);
		return {
			currentTarget: { ...record.value.target },
			currentCapture: { ...record.value.capture },
			currentStateTarget: {
				pid: record.value.target.pid,
				windowId: record.value.target.windowId,
				windowRef: record.value.target.windowRef,
			},
			currentImageMode: record.value.imageMode,
			currentLook: { ...record.value.look, outline: outline.root, parsedOutline: outline },
			currentOutline: outline,
			currentNote: record.value.note ? structuredClone(record.value.note) : undefined,
			resourceKey: record.resourceKey,
			epoch: record.epoch,
			provenance: record.provenance,
		};
	}

	/** Persist a browser snapshot keyed by `snapshot.snapshotId` with its validated delivery provenance. */
	saveBrowser(snapshot: CdpPageSnapshot, resourceKey: string, epoch: number, provenance: DeliveryProvenance): void {
		this.store.set({
			stateId: snapshot.snapshotId,
			resourceKey,
			epoch,
			provenance,
			value: { kind: "browser", snapshot, outline: snapshot.outline },
		});
	}

	saveDesktop(state: OperationState, resourceKey: string, epoch: number, provenance: DeliveryProvenance): void {
		if (!state.currentTarget || !state.currentCapture || !state.currentLook || !state.currentOutline) return;
		this.store.set({
			stateId: state.currentCapture.stateId,
			resourceKey,
			epoch,
			provenance,
			value: {
				kind: "desktop",
				target: { ...state.currentTarget },
				capture: { ...state.currentCapture },
				look: {
					lookId: state.currentLook.lookId,
					capturedAt: state.currentLook.capturedAt,
					window: structuredClone(state.currentLook.window),
					image: state.currentLook.image ? { ...state.currentLook.image } : undefined,
					timings: { ...state.currentLook.timings },
					readText: state.currentLook.readText ? { ...state.currentLook.readText } : undefined,
				},
				outline: serializeOutline(state.currentOutline),
				note: state.currentNote ? structuredClone(state.currentNote) : undefined,
				imageMode: state.currentImageMode,
			},
		});
	}
}
