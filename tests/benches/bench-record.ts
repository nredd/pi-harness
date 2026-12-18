import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface BenchRow {
	suite: string;
	case: string;
	metrics: Record<string, number | string | boolean>;
	elapsedMs: number;
}

/**
 * Append a deterministic benchmark row as JSONL to `process.env.PI_BENCH_RESULTS` when configured.
 */
export function recordBench(row: BenchRow): void {
	const outputPath = process.env.PI_BENCH_RESULTS;
	if (!outputPath) return;
	mkdirSync(dirname(outputPath), { recursive: true });
	appendFileSync(outputPath, `${JSON.stringify(row)}\n`, "utf8");
}
