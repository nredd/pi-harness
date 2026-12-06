declare module "*/skills/code-review/scripts/evidence.mjs" {
	export interface PrepareReceipt {
		directory: string;
		manifest: string;
		sha256: string;
		cleanupReceipt: string;
		base: string;
		reviewBase: string;
		mode: "whole" | "corrective";
		head: string;
	}

	export interface IndexLink {
		name: string;
		bytes: number;
		sha256: string;
	}

	export interface ManifestData {
		version: number;
		repo: string;
		base: string;
		reviewBase: string;
		mode: "whole" | "corrective";
		mergeBase: string;
		head: string;
		index: IndexLink;
		optional: unknown[];
		contextLines?: number;
		maxPages?: number;
		required?: unknown;
	}

	export interface VerifyResult {
		manifest: ManifestData;
		required: Record<"Standards" | "Spec" | "critic", string[]>;
		pageContents: Map<string, string>;
	}

	export interface ReconcileResult {
		ok: boolean;
		axis: string;
		mode: string;
		base: string;
		reviewBase: string;
		head: string;
		pagesRead: number;
		totalRequired: number;
		duplicateReads: number;
		nonRequiredReads: number;
	}

	export function prepare(
		repo: string,
		baseRef: string,
		anchor: string,
		sources: string[],
		pr: boolean,
		priorRef: string | null,
		options?: { contextLines?: number; maxPages?: number; snapshots?: string[] },
	): PrepareReceipt;
	export function verify(directory: string, expected: string): VerifyResult;
	export function reconcile(
		directory: string,
		expected: string,
		axis: string,
		transcriptPath: string,
		templateMode?: string,
	): ReconcileResult;
	export function cleanup(anchor: string, directory: string, receipt: string): void;
	export function nativeTasks(anchor: string, requireTranscript?: boolean): string;
	export function nextPageEnd(content: string, start: number): number;
	export function extractText(content: unknown): string;
	export function completeRead(args: Record<string, unknown>, message: Record<string, unknown>, page: string): boolean;
	export function validateReport(axis: string, manifest: ManifestData, report: string, templateMode?: string): void;
	export function main(argv: string[]): void;
	export function dispatch(isMain: boolean, argv: string[]): void;
}
