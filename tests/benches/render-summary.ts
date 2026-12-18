import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { BenchRow } from "./bench-record.ts";

const SUMMARY_PATH = "artifacts/benches/summary.md";

function engineFromPath(filePath: string): string {
	const name = basename(filePath, ".jsonl");
	const match = /^results-(.+)$/.exec(name);
	return match?.[1] ?? name;
}

function escapeCell(value: string): string {
	return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function formatMetrics(metrics: Record<string, number | string | boolean>): string {
	const entries = Object.entries(metrics);
	if (entries.length === 0) return "-";
	return entries.map(([key, value]) => `${key}=${String(value)}`).join(", ");
}

function formatElapsed(elapsedMs: number): string {
	return `${elapsedMs.toFixed(1)} ms`;
}

function readRows(filePath: string): Array<{ engine: string; row: BenchRow }> {
	if (!existsSync(filePath)) return [];
	const engine = engineFromPath(filePath);
	const raw = readFileSync(filePath, "utf8");
	const rows: Array<{ engine: string; row: BenchRow }> = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const parsed = JSON.parse(trimmed) as BenchRow;
		rows.push({ engine, row: parsed });
	}
	return rows;
}

export function renderSummary(files: readonly string[]): string {
	const records = files.flatMap(readRows);
	const lines = [
		"## Benchmarks",
		"",
		"| Engine | Suite | Case | Deterministic Metrics | Elapsed (info) |",
		"| --- | --- | --- | --- | --- |",
	];
	if (records.length === 0) {
		lines.push("| - | - | No benchmark rows recorded | - | - |");
	} else {
		for (const { engine, row } of records) {
			lines.push(
				`| ${escapeCell(engine)} | ${escapeCell(row.suite)} | ${escapeCell(row.case)} | ${escapeCell(formatMetrics(row.metrics))} | ${formatElapsed(row.elapsedMs)} |`,
			);
		}
	}
	lines.push("");
	return lines.join("\n");
}

function main(argv: readonly string[]): void {
	const markdown = renderSummary(argv);
	mkdirSync(dirname(SUMMARY_PATH), { recursive: true });
	writeFileSync(SUMMARY_PATH, markdown, "utf8");
	process.stdout.write(markdown);
	const stepSummary = process.env.GITHUB_STEP_SUMMARY;
	if (stepSummary) appendFileSync(stepSummary, `\n${markdown}`, "utf8");
}

if (import.meta.main) {
	main(process.argv.slice(2));
}
