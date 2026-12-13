/** Fixed history fixtures and terminal oracles ported from the live stats scenarios. */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { STATUS } from "@nredd/pi-test-lib/terminal";
import { expect } from "vitest";
import type { QuotaObservation } from "../../src/stats/harness/common.ts";
import { type Harness, opaqueId } from "../../src/stats/load.ts";
import { encodeShard, eventId, type Manifest, type Shard, type SnapshotEvent } from "../../src/stats/snapshot.ts";
import { configFor } from "./session.ts";
import type { TerminalFixture } from "./terminal.ts";

export const MODELS = [
	["anthropic", "claude-opus-5-5", 9],
	["anthropic", "claude-sonnet-5-5", 4],
	["openai-codex", "gpt-6.1-sol", 6],
	["openai-codex", "gpt-5.6-terra", 2],
] as const;
const HOUR = 3_600_000;
export const AXIS_COLUMN = 8;
const TITLE = /^ \/stats\s+Overview\s+Models/;

/** Physical assistant usage, with 26 total tokens per output token and stable preserved entry IDs. */
export function assistant(ms: number, provider: string, model: string, tokens: number) {
	return {
		type: "message",
		id: ms.toString(16),
		timestamp: new Date(ms).toISOString(),
		message: {
			role: "assistant",
			content: [],
			provider,
			model,
			timestamp: ms,
			usage: {
				input: tokens * 2,
				output: tokens,
				cacheRead: tokens * 20,
				cacheWrite: tokens * 3,
				totalTokens: tokens * 26,
				cost: { total: tokens / 100_000 },
			},
		},
	};
}

/** Session JSONL, not pre-aggregated component data; loading/dedup/cache stay production code. */
export function history(dir: string, entries: readonly unknown[], id = "hourly", extra: object = {}): string {
	const first = entries[0] as { timestamp: string } | undefined;
	if (!first) throw new Error("History requires entries");
	const path = join(dir, "sessions", "--seed--", `${id}.jsonl`);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(
		path,
		`${[{ type: "session", version: 3, id, timestamp: first.timestamp, cwd: "/seed", ...extra }, ...entries]
			.map((entry) => JSON.stringify(entry))
			.join("\n")}\n`,
	);
	return path;
}

/** Faux/router/tool-result usage would dwarf real usage if any exclusions broke. */
function excluded(now: number): unknown[] {
	return [
		assistant(now, "faux", "faux-1", 10_000_000),
		assistant(now, "router", "default", 0),
		{
			type: "message",
			timestamp: new Date(now).toISOString(),
			message: {
				role: "toolResult",
				toolName: "steer_subagent",
				content: [],
				usage: { input: 50_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		},
	];
}

/** The live 45-day/four-model fixture, including its copied newest entry in a fork. */
export function seed(fixture: TerminalFixture): void {
	const now = fixture.clock.now() - HOUR;
	const entries = [];
	for (let back = 0; back < 45; back++) {
		for (const [provider, model, weight] of MODELS) {
			if ((back + weight) % 4 === 0) continue;
			entries.push(assistant(now - back * 24 * HOUR, provider, model, weight * 1000 * (1 + (back % 6))));
		}
	}
	const path = history(fixture.agentDir, [...entries, ...excluded(now)], "seed");
	history(fixture.agentDir, [entries.at(-1)], "fork", { parentSession: path, timestamp: new Date(now).toISOString() });
}

/** Exact rolling range fixture: All=546, 5h=78, 24h=260; future calls do not count. */
export function hourly(now: number) {
	const calls = [
		[1, "anthropic", "claude-opus-5-5", 1],
		[4, "openai-codex", "gpt-6.1-sol", 2],
		[6, "anthropic", "claude-opus-5-5", 3],
		[23, "openai-codex", "gpt-6.1-sol", 4],
		[25, "anthropic", "claude-opus-5-5", 5],
		[45 * 24, "openai-codex", "gpt-6.1-sol", 6],
	] as const;
	return [
		...calls.map(([hours, provider, model, tokens]) => assistant(now - hours * HOUR, provider, model, tokens)),
		assistant(now + 48 * HOUR, "anthropic", "claude-opus-5-5", 1_000_000),
		...excluded(now),
	];
}

/** Start the real stats command on a full interactive host. */
export async function start(fixture: TerminalFixture, columns = 120, rows = columns === 320 ? 60 : 40): Promise<void> {
	await fixture.startTerminal(configFor("stats"), { columns, rows });
}

/** Title first, help last, every row within terminal cell bounds, footer fully covered. */
export function layout(fixture: TerminalFixture): string {
	const host = fixture.requireHost();
	const rows = host.viewport();
	const shown = rows.join("\n");
	expect(rows, shown).toHaveLength(host.terminal.rows);
	expect(rows[0], shown).toMatch(TITLE);
	for (const row of rows) expect(visibleWidth(row), shown).toBeLessThanOrEqual(host.terminal.columns);
	const help = rows
		.at(-1)
		?.trim()
		.replace(/^[↑ ]? ?[↓ ]? *(\d+-\d+ of \d+ models|\d+ models below)/, "")
		.trim();
	expect(help, shown).toMatch(/^tab tabs/);
	expect(shown).not.toContain(STATUS);
	return shown;
}

/** Unique native core context row followed by extension status after an overlay closes. */
export function footer(fixture: TerminalFixture): void {
	const rows = fixture.requireHost().viewport();
	const shown = rows.join("\n");
	expect(
		rows.some((row) => TITLE.test(row)),
		shown,
	).toBe(false);
	const indices = rows.flatMap((row, i) => (/\b(?:ctx )?\d+(\.\d+)?%\/\S+(?: \(auto\))?/.test(row) ? [i] : []));
	expect(indices, shown).toHaveLength(1);
	expect(rows.slice((indices[0] ?? -1) + 1).join("\n"), shown).toContain(STATUS);
}

/** A visible chart needs a titled header, multiple numeric y ticks and its zero axis. */
export function chart(shown: string): void {
	expect(shown).toMatch(/Tokens per (hour|day|\d+ days|week)/);
	expect(shown.split("\n").filter((row) => /^\s*\d+(\.\d)?[kMB]? ┤/.test(row)).length, shown).toBeGreaterThanOrEqual(2);
	expect(
		shown.split("\n").some((row) => /^\s*0 ┤/.test(row)),
		shown,
	).toBe(true);
}

/** Preserve exact accounting, including the source's rejection of rounded/widened totals. */
export async function selectTotal(fixture: TerminalFixture, tokens: number): Promise<void> {
	for (let range = 0; range < 6; range++) {
		await fixture.key("k".repeat(60));
		if (new RegExp(`Total tokens +${tokens}(?![\\d.,kMB])`).test(layout(fixture))) return;
		await fixture.key("r");
	}
	throw new Error(`No range reports exactly ${tokens} tokens\n${layout(fixture)}`);
}

/** Select by label rather than coupling the test to filter order. */
export async function selectFilter(fixture: TerminalFixture, label: string): Promise<string> {
	for (let i = 0; i < 12; i++) {
		const shown = layout(fixture);
		if (new RegExp(`filter:\\s*${label}(?=\\s|$)`).test(shown)) return shown;
		await fixture.key("m");
	}
	throw new Error(`Missing filter ${label}`);
}

/** Every port of each plotted glyph must meet the opposite port, except open left/right edges. */
export function danglingPorts(rows: string[]): string[] {
	const ports: Record<string, string> = {
		"─": "LR",
		"│": "UD",
		"╭": "RD",
		"╮": "LD",
		"╰": "UR",
		"╯": "LU",
		"┴": "LRU",
		"┬": "LRD",
		"├": "UDR",
		"┤": "UDL",
		"┼": "LRUD",
	};
	const opposite: Record<string, [number, number, string]> = {
		L: [0, -1, "R"],
		R: [0, 1, "L"],
		U: [-1, 0, "D"],
		D: [1, 0, "U"],
	};
	const width = Math.max(0, ...rows.map((row) => row.length));
	const out: string[] = [];
	for (const [y, row] of rows.entries())
		for (const [x, ch] of [...row].entries())
			for (const port of ports[ch] ?? "") {
				const offset = opposite[port];
				if (!offset) throw new Error(`Unknown port ${port}`);
				if ((port === "L" && x === 0) || (port === "R" && x === width - 1)) continue;
				const [dy, dx, need] = offset;
				if (!(ports[rows[y + dy]?.[x + dx] ?? ""] ?? "").includes(need)) out.push(`${y}:${x} ${ch} ${port}`);
			}
	return out;
}

/** One event of another harness for `publishMachine`, `days` before `now`. */
export interface RemoteEvent {
	harness: Harness;
	provider: string;
	model: string;
	days: number;
	tokens: number;
	/** `null` (the default) when the harness records no cost. */
	cost?: number | null;
}

/** Encode `shard` and write it content-addressed under `dir`; returns its manifest reference. */
export function writeShard(dir: string, shard: Shard): Manifest["shards"][number] {
	const bytes = encodeShard(shard);
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	const file = `${shard.month}-${sha256}.json.gz`;
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, file), bytes);
	return { month: shard.month, file, sha256, bytes: bytes.length };
}

/** Publish `shards` as `machineId`'s snapshot under `repo`, as an exporter would, and return its manifest. */
export function publishShards(
	repo: string,
	machineId: string,
	shards: readonly Shard[],
	exportedAt: number,
	lastGoodAt: Manifest["lastGoodAt"] = {},
	label = "fixture",
): Manifest {
	const base = join(repo, "machines", machineId);
	const manifest: Manifest = {
		version: 3,
		machineId,
		label,
		exportedAt,
		lastGoodAt,
		shards: shards.map((shard) => writeShard(base, shard)),
	};
	mkdirSync(base, { recursive: true });
	writeFileSync(join(base, "manifest.json"), JSON.stringify(manifest));
	return manifest;
}

/**
 * Write a snapshot of a machine that is not the viewer under `repo`, as an exporter would, ready for
 * `importStats`. Events are unique, so none collapses into another.
 */
export function publishMachine(
	repo: string,
	machineId: string,
	now: number,
	events: readonly RemoteEvent[],
	quota: readonly QuotaObservation[],
	lastGoodAt: Manifest["lastGoodAt"],
): void {
	const month = new Date(now).toISOString().slice(0, 7);
	const session = opaqueId("remote-session");
	const list: SnapshotEvent[] = events.map((e, i) => {
		const bare = {
			harness: e.harness,
			entryId: opaqueId(`remote-${i}`).slice(0, 24),
			sessionId: session,
			ms: now - e.days * 24 * HOUR,
			provider: e.provider,
			model: e.model,
			input: e.tokens,
			output: e.tokens / 10,
			cacheRead: 0,
			cacheWrite: 0,
			cost: e.cost ?? null,
		};
		return { id: eventId(bare), ...bare };
	});
	publishShards(
		repo,
		machineId,
		[
			{
				version: 3,
				machineId,
				month,
				events: list.filter((e) => new Date(e.ms).toISOString().startsWith(month)),
				sessions: [{ id: session, startMs: Date.parse(`${month}-01T01:00:00Z`), endMs: now, child: false }],
				quota: quota.filter((q) => new Date(q.observedAt).toISOString().startsWith(month)),
			},
		],
		now,
		lastGoodAt,
	);
}
