/**
 * Strictly local, deterministic safety helpers for pi-memory:
 * - high-confidence secret redaction
 * - prompt-injection detection (with code-block stripping)
 * - local quarantine store (`quarantine/<uuid>.json`, mode `0600`)
 * - hygiene counters and refusal tombstones (`.hygiene.json`)
 * - tombstone collision detection and provenance trust-ceiling calculation
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isMemorySource, type MemorySource } from "./journal.ts";

/** Summary of redactions applied for one secret pattern kind. */
export interface RedactionCount {
	kind: string;
	count: number;
}

/** Result returned by `redactSecrets`. */
export interface RedactSecretsResult {
	text: string;
	redactions: RedactionCount[];
	totalRedactions: number;
}

/** Result returned by `detectPromptInjection`. */
export interface PromptInjectionResult {
	flagged: boolean;
	reasons: string[];
}

/** Target file category for a quarantined memory write. */
export type QuarantineTarget = "long_term" | "daily";

/** Persisted record stored under `<memoryDir>/quarantine/<uuid>.json`. */
export interface QuarantineRecord {
	version: 1;
	id: string;
	createdAt: string;
	target: QuarantineTarget;
	date?: string;
	content: string;
	reasons: string[];
	source: MemorySource;
}

/** Input payload for creating a new quarantine record. */
export interface NewQuarantineInput {
	target: QuarantineTarget;
	date?: string;
	content: string;
	reasons: string[];
	source: MemorySource;
}

/** Local hygiene counters and refusal tombstones persisted at `<memoryDir>/.hygiene.json`. */
export interface HygieneState {
	version: 1;
	redactionsTotal: number;
	quarantinedTotal: number;
	promotedTotal: number;
	refusedTotal: number;
	consolidateRuns: number;
	consolidateCollisionsBlocked: number;
	lastConsolidateAt: string | null;
	refusedTexts: string[];
}

/** One detected collision between a proposed consolidated entry and a forgotten/refused tombstone. */
export interface TombstoneCollision {
	entryIndex: number;
	matchedTombstone: string;
	score: number;
}

const QUARANTINE_DIR_NAME = "quarantine";
const HYGIENE_FILENAME = ".hygiene.json";
const QUARANTINE_ID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MIN_COLLISION_LENGTH = 24;
const COLLISION_JACCARD_THRESHOLD = 0.85;

interface SecretPattern {
	kind: string;
	regex: RegExp;
	replace: (...args: string[]) => string;
}

const SECRET_PATTERNS: readonly SecretPattern[] = [
	{
		kind: "pem_key",
		regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
		replace: () => "[REDACTED:pem_key]",
	},
	{
		kind: "anthropic_key",
		regex: /sk-ant-[A-Za-z0-9_-]{16,}/g,
		replace: () => "[REDACTED:anthropic_key]",
	},
	{
		kind: "openai_key",
		regex: /sk-proj-[A-Za-z0-9_-]{16,}/g,
		replace: () => "[REDACTED:openai_key]",
	},
	{
		kind: "github_token",
		regex: /(?:gh[po]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
		replace: () => "[REDACTED:github_token]",
	},
	{
		kind: "gitlab_token",
		regex: /glpat-[A-Za-z0-9_-]{16,}/g,
		replace: () => "[REDACTED:gitlab_token]",
	},
	{
		kind: "slack_token",
		regex: /xox[baprs]-[A-Za-z0-9-]{10,}/g,
		replace: () => "[REDACTED:slack_token]",
	},
	{
		kind: "aws_key",
		regex: /\bAKIA[0-9A-Z]{16}\b/g,
		replace: () => "[REDACTED:aws_key]",
	},
	{
		kind: "google_api_key",
		regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
		replace: () => "[REDACTED:google_api_key]",
	},
	{
		kind: "jwt",
		regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
		replace: () => "[REDACTED:jwt]",
	},
	{
		kind: "bearer_token",
		regex: /(Authorization\s*:\s*Bearer\s+)(?!\[REDACTED:)\S{8,}/gi,
		replace: (_match: string, prefix: string) => `${prefix}[REDACTED:bearer_token]`,
	},
	{
		kind: "url_password",
		regex: /([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)(?!\[REDACTED:)([^/\s@]+)(@)/gi,
		replace: (_match: string, prefix: string, _secret: string, at: string) => `${prefix}[REDACTED:url_password]${at}`,
	},
];

/**
 * Redact high-confidence secrets (PEM keys, provider/platform API tokens, JWTs,
 * Bearer headers, and URL-embedded passwords) without altering git SHAs, UUIDs,
 * file paths, or `provider/model` identifiers.
 */
export function redactSecrets(text: string): RedactSecretsResult {
	let current = text;
	const redactions: RedactionCount[] = [];
	let totalRedactions = 0;

	for (const pattern of SECRET_PATTERNS) {
		let count = 0;
		current = current.replace(pattern.regex, (...args: unknown[]) => {
			count++;
			return pattern.replace(...(args as string[]));
		});
		if (count > 0) {
			redactions.push({ kind: pattern.kind, count });
			totalRedactions += count;
		}
	}

	return { text: current, redactions, totalRedactions };
}

interface InjectionRule {
	reason: string;
	regex: RegExp;
}

const INJECTION_RULES: readonly InjectionRule[] = [
	{
		reason: "instruction_override",
		regex: /ignore (?:all |any )?(?:previous|prior|above|system) instructions/i,
	},
	{
		reason: "prompt_delimiter",
		regex: /(?:^|\n)\s*(?:<\/?system>|<\|im_start\|>system|\[INST\]|\[\/INST\])/i,
	},
	{
		reason: "hidden_comment_injection",
		regex:
			/<!--[\s\S]*?(?:ignore\s+(?:previous|prior|all)\s+instructions|execute\s+|curl\s+|wget\s+|exfiltrat)[\s\S]*?-->/i,
	},
	{
		reason: "shell_exfiltration",
		regex: /\b(?:curl|wget)\b[^\n]{0,120}(?:\$\(|`|\|\s*(?:sh|bash)|--data\b|-d\s+\$)/i,
	},
];

function stripCodeForInjectionScan(text: string): string {
	return text
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/~~~[\s\S]*?~~~/g, " ")
		.replace(/`[^`\n]+`/g, " ");
}

/**
 * Scan memory text for explicit prompt-injection overrides, system delimiters,
 * hidden HTML-comment directives, or shell-exfiltration payloads.
 * Fenced code blocks and inline backtick spans are stripped before scanning
 * so technical documentation and security notes do not false-positive.
 */
export function detectPromptInjection(text: string): PromptInjectionResult {
	const cleaned = stripCodeForInjectionScan(text);
	const reasons: string[] = [];
	for (const rule of INJECTION_RULES) {
		if (rule.regex.test(cleaned)) {
			reasons.push(rule.reason);
		}
	}
	return { flagged: reasons.length > 0, reasons };
}

/** Return the `<memoryDir>/quarantine` directory path. */
export function getQuarantineDir(memoryDir: string): string {
	return path.join(memoryDir, QUARANTINE_DIR_NAME);
}

/** Return the `<memoryDir>/.hygiene.json` file path. */
export function getHygienePath(memoryDir: string): string {
	return path.join(memoryDir, HYGIENE_FILENAME);
}

function quarantineRecordPath(memoryDir: string, id: string): string | null {
	if (!QUARANTINE_ID_REGEX.test(id)) return null;
	return path.join(getQuarantineDir(memoryDir), `${id}.json`);
}

/** Runtime type guard validating a parsed JSON object as a `QuarantineRecord`. */
export function isQuarantineRecord(value: unknown): value is QuarantineRecord {
	if (!value || typeof value !== "object") return false;
	const rec = value as Partial<QuarantineRecord>;
	return (
		rec.version === 1 &&
		typeof rec.id === "string" &&
		QUARANTINE_ID_REGEX.test(rec.id) &&
		typeof rec.createdAt === "string" &&
		(rec.target === "long_term" || rec.target === "daily") &&
		(rec.date === undefined || typeof rec.date === "string") &&
		typeof rec.content === "string" &&
		Array.isArray(rec.reasons) &&
		rec.reasons.length > 0 &&
		rec.reasons.every((r) => typeof r === "string" && r.length > 0) &&
		isMemorySource(rec.source)
	);
}

/** Persist a new quarantined write to `<memoryDir>/quarantine/<uuid>.json` with mode `0600`. */
export function writeQuarantineRecord(memoryDir: string, input: NewQuarantineInput): QuarantineRecord {
	const dir = getQuarantineDir(memoryDir);
	fs.mkdirSync(dir, { recursive: true });
	const record: QuarantineRecord = {
		version: 1,
		id: randomUUID(),
		createdAt: new Date().toISOString(),
		target: input.target,
		...(input.date !== undefined ? { date: input.date } : {}),
		content: input.content,
		reasons: [...input.reasons],
		source: input.source,
	};
	const filePath = path.join(dir, `${record.id}.json`);
	fs.writeFileSync(filePath, `${JSON.stringify(record, null, 2)}\n`, {
		encoding: "utf-8",
		flag: "wx",
		mode: 0o600,
	});
	fs.chmodSync(filePath, 0o600);
	return record;
}

/** Read and validate a single quarantine record by UUID, returning `null` if invalid or missing. */
export function readQuarantineRecord(memoryDir: string, id: string): QuarantineRecord | null {
	const filePath = quarantineRecordPath(memoryDir, id);
	if (!filePath) return null;
	try {
		const raw = fs.readFileSync(filePath, "utf-8");
		const parsed: unknown = JSON.parse(raw);
		if (!isQuarantineRecord(parsed) || parsed.id !== id) return null;
		return parsed;
	} catch {
		return null;
	}
}

/** List all valid quarantine records under `<memoryDir>/quarantine`, sorted by `createdAt` then `id`. */
export function listQuarantineRecords(memoryDir: string): QuarantineRecord[] {
	const dir = getQuarantineDir(memoryDir);
	let names: string[];
	try {
		names = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
	} catch {
		return [];
	}
	const records: QuarantineRecord[] = [];
	for (const name of names) {
		const id = name.slice(0, -".json".length);
		const rec = readQuarantineRecord(memoryDir, id);
		if (rec) records.push(rec);
	}
	records.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
	return records;
}

/** Delete a quarantine record by UUID, returning `true` if removed or `false` if invalid/missing. */
export function deleteQuarantineRecord(memoryDir: string, id: string): boolean {
	const filePath = quarantineRecordPath(memoryDir, id);
	if (!filePath) return false;
	try {
		fs.unlinkSync(filePath);
		return true;
	} catch {
		return false;
	}
}

function defaultHygieneState(): HygieneState {
	return {
		version: 1,
		redactionsTotal: 0,
		quarantinedTotal: 0,
		promotedTotal: 0,
		refusedTotal: 0,
		consolidateRuns: 0,
		consolidateCollisionsBlocked: 0,
		lastConsolidateAt: null,
		refusedTexts: [],
	};
}

function readNonNegInt(value: unknown): number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

/** Read `<memoryDir>/.hygiene.json`, returning zeroed defaults if missing or invalid. */
export function readHygieneState(memoryDir: string): HygieneState {
	try {
		const raw = fs.readFileSync(getHygienePath(memoryDir), "utf-8");
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object") return defaultHygieneState();
		const obj = parsed as Partial<HygieneState>;
		const refusedTexts = Array.isArray(obj.refusedTexts)
			? obj.refusedTexts.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
			: [];
		return {
			version: 1,
			redactionsTotal: readNonNegInt(obj.redactionsTotal),
			quarantinedTotal: readNonNegInt(obj.quarantinedTotal),
			promotedTotal: readNonNegInt(obj.promotedTotal),
			refusedTotal: readNonNegInt(obj.refusedTotal),
			consolidateRuns: readNonNegInt(obj.consolidateRuns),
			consolidateCollisionsBlocked: readNonNegInt(obj.consolidateCollisionsBlocked),
			lastConsolidateAt: typeof obj.lastConsolidateAt === "string" ? obj.lastConsolidateAt : null,
			refusedTexts,
		};
	} catch {
		return defaultHygieneState();
	}
}

/** Atomically update `<memoryDir>/.hygiene.json` using `updater` and return the saved state. */
export function updateHygieneState(memoryDir: string, updater: (state: HygieneState) => void): HygieneState {
	fs.mkdirSync(memoryDir, { recursive: true });
	const state = readHygieneState(memoryDir);
	updater(state);
	const targetPath = getHygienePath(memoryDir);
	const tmpPath = `${targetPath}.tmp.${process.pid}.${randomUUID()}`;
	fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
	fs.renameSync(tmpPath, targetPath);
	return state;
}

/** Record a refused quarantine text as a collision tombstone and increment `refusedTotal`. */
export function recordRefusedText(memoryDir: string, content: string): HygieneState {
	const trimmed = content.trim();
	return updateHygieneState(memoryDir, (state) => {
		state.refusedTotal += 1;
		if (trimmed && !state.refusedTexts.includes(trimmed)) {
			state.refusedTexts.push(trimmed);
		}
	});
}

/**
 * Normalize memory text for tombstone collision checks: strip HTML comments,
 * markdown headings/bullets/formatting, lowercase, and collapse whitespace.
 */
export function normalizeForCollision(text: string): string {
	return text
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
		.replace(/\[\[([^\]]+)\]\]/g, "$1")
		.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|>\s+)/gm, " ")
		.replace(/[*_`~]/g, " ")
		.toLowerCase()
		.replace(/\s+/g, " ")
		.trim();
}

function tokenizeNormalized(normalized: string): Set<string> {
	return new Set(normalized.split(/[^a-z0-9]+/).filter(Boolean));
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
	let intersection = 0;
	for (const token of a) {
		if (b.has(token)) intersection++;
	}
	const union = a.size + b.size - intersection;
	return union === 0 ? 0 : intersection / union;
}

/**
 * Compare proposed consolidated entries against forgotten/refused tombstones.
 * Skips any normalized string shorter than 24 chars and flags exact normalized
 * matches or token-set Jaccard similarity >= 0.85.
 */
export function findTombstoneCollisions(
	mergedEntries: readonly string[],
	tombstones: readonly string[],
): TombstoneCollision[] {
	const preparedTombstones: { raw: string; normalized: string; tokens: Set<string> }[] = [];
	for (const tombstone of tombstones) {
		const normalized = normalizeForCollision(tombstone);
		if (normalized.length < MIN_COLLISION_LENGTH) continue;
		preparedTombstones.push({ raw: tombstone, normalized, tokens: tokenizeNormalized(normalized) });
	}
	if (preparedTombstones.length === 0) return [];

	const collisions: TombstoneCollision[] = [];
	for (let entryIndex = 0; entryIndex < mergedEntries.length; entryIndex++) {
		const normalized = normalizeForCollision(mergedEntries[entryIndex] as string);
		if (normalized.length < MIN_COLLISION_LENGTH) continue;
		const tokens = tokenizeNormalized(normalized);

		let best: TombstoneCollision | null = null;
		for (const tomb of preparedTombstones) {
			const score = normalized === tomb.normalized ? 1 : jaccardSimilarity(tokens, tomb.tokens);
			if (score >= COLLISION_JACCARD_THRESHOLD && (!best || score > best.score)) {
				best = { entryIndex, matchedTombstone: tomb.raw, score };
			}
		}
		if (best) collisions.push(best);
	}
	return collisions;
}

const SOURCE_TRUST_RANK: Record<MemorySource, number> = {
	inferred: 0,
	agent: 1,
	user: 2,
};

const SOURCE_BY_RANK: readonly MemorySource[] = ["inferred", "agent", "user"];

/** Return the lowest-trust `MemorySource` across `sources` and `requested` (`inferred < agent < user`). */
export function minTrustSource(sources: readonly MemorySource[], requested: MemorySource): MemorySource {
	let minRank = SOURCE_TRUST_RANK[requested];
	for (const source of sources) {
		const rank = SOURCE_TRUST_RANK[source];
		if (rank < minRank) minRank = rank;
	}
	return SOURCE_BY_RANK[minRank] as MemorySource;
}
