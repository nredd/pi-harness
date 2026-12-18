/** Contract checks, report parser, and ownership evaluator for `review-coherence` misplaced-ownership regressions. */

/** Round binding emitted as the first non-empty line of a shipping `review-coherence` report. */
export interface CoherenceRoundBinding {
	mode: string;
	originalBase: string;
	reviewBase: string;
	head: string;
}

/** One structured 4-field finding emitted by `review-coherence`. */
export interface CoherenceFinding {
	severity: "blocking" | "advisory";
	location: string;
	check: string;
	claim: string;
	evidence: string;
	maintenanceCost: string;
	simplification: string;
}

/** Parsed representation of a `review-coherence` report. */
export interface ParsedCoherenceReport {
	roundBinding: CoherenceRoundBinding | null;
	noFindings: boolean;
	findings: CoherenceFinding[];
}

/** Expected invariants for a misplaced-package-ownership finding. */
export interface OwnershipFindingExpectation {
	round?: CoherenceRoundBinding;
	misplacedPath: string;
	owningSeam: string;
}

/** Description of a candidate change that adds or modifies a root script under `scripts/`. */
export interface ScriptOwnershipChange {
	scriptPath: string;
	scope: "package-specific" | "repository-wide";
	owningSeam?: string;
	duplicatesPackageLogic?: boolean;
	constantsSynced?: boolean;
	localWorkaround?: "sync-constants" | "align-env-paths" | "parity-test";
}

/** Result of assessing whether a root script change violates package ownership. */
export interface ScriptOwnershipAssessment {
	disposition: "blocking" | "allowed";
	reason: string;
	requiredAction: "remove-and-reuse-seam" | "none";
	owningSeam?: string;
}

const ROUND_BINDING =
	/^Mode:\s*(whole|corrective);\s*Original base:\s*([0-9a-f]{40}(?:[0-9a-f]{24})?);\s*Review base:\s*([0-9a-f]{40}(?:[0-9a-f]{24})?);\s*HEAD:\s*([0-9a-f]{40}(?:[0-9a-f]{24})?)$/;

const FINDING_HEADER = /^\[(blocking|advisory)\]\s+(\S+)\s+--\s+([^:]+):\s+(.+)$/;

const OWNERSHIP_CHECK = /misplaced package ownership|cross-boundary duplication/i;
const REMOVAL_ACTION = /\b(?:remove|delete|drop)\b/i;
const REUSE_ACTION = /\b(?:extend|reuse|move|consolidate)\b/i;
const FORBIDDEN_LOCAL_PATCH =
	/\b(?:sync(?:hroniz(?:e|ing)|ing)?|align(?:ing)?)\b[^.\n]*\b(?:constants?|paths?|env(?:\s+vars?)?)\b|\b(?:drift|parity)[- ]check\s+tests?\b|\bkeep(?:ing)?\s+the\s+(?:root\s+)?script\b/i;

/** Return names of required misplaced-ownership clauses missing from `review-coherence.md`. */
export function missingCoherenceOwnershipClauses(prompt: string): string[] {
	const clauses: Record<string, boolean> = {
		"description mentions misplaced package ownership": /^description:[^\n]*misplaced package ownership/m.test(prompt),
		"refute inspects owning package setup and entrypoint paths":
			/Refute before reporting:[^\n]*Before accepting any new helper, root script \(e\.g\. under `scripts\/`\), CLI, or subsystem, identify which package or module owns the domain, state, or configuration and inspect its existing setup, lifecycle, command, and entrypoint paths \(`find`, `grep`, `read`\)/m.test(
				prompt,
			),
		"eight falsifiable structural checks": prompt.includes("eight falsifiable structural checks"),
		"check 8 misplaced package ownership":
			/8\.\s+\*\*Misplaced package ownership \/ cross-boundary duplication\*\*:/.test(prompt),
		"distinguishes repo-wide tooling from single-package behavior":
			/distinguish genuinely repository-wide build, contract, coverage, checkout-installation, or read-only doctor tooling from single-package behavior/.test(
				prompt,
			),
		"cites owning package seam path:line": prompt.includes("cite the owning package seam (`path:line`)"),
		"blocking disposition covers misplaced ownership and matched constants":
			/- `\[blocking\]`[^\n]*misplaced package ownership, cross-boundary duplication \(even when duplicated constants currently match or a small local patch could synchronize drift while leaving the ownership split intact\)/m.test(
				prompt,
			),
		"advisory scoped to right owning module":
			/- `\[advisory\]`[^\n]*self-contained internal verbosity within the right owning module without cross-seam leakage/m.test(
				prompt,
			),
		"simplification requires removal and forbids local drift patches":
			/For parallel mechanisms, misplaced package ownership, or cross-boundary duplication, `simplification` must remove the misplaced script, helper, or subsystem and extend or reuse the owning package seam \(`path:line`\) -- never synchronize duplicated constants, align paths or env vars, or add drift-check tests that leave the ownership split intact\./.test(
				prompt,
			),
	};
	return Object.entries(clauses)
		.filter(([, present]) => !present)
		.map(([name]) => name);
}

/** Parse a `review-coherence` report into its round binding, `No findings.` marker, and 4-field findings. */
export function parseCoherenceReport(report: string): ParsedCoherenceReport {
	const lines = report.split(/\r?\n/);
	let index = 0;
	while (index < lines.length && lines[index]?.trim() === "") index++;
	let roundBinding: CoherenceRoundBinding | null = null;
	const firstLine = lines[index]?.trim() ?? "";
	const bindingMatch = ROUND_BINDING.exec(firstLine);
	if (bindingMatch) {
		const [, mode, originalBase, reviewBase, head] = bindingMatch as unknown as [
			string,
			string,
			string,
			string,
			string,
		];
		roundBinding = { mode, originalBase, reviewBase, head };
		index++;
	}
	while (index < lines.length && lines[index]?.trim() === "") index++;
	if (lines[index]?.trim() === "No findings.") {
		return { roundBinding, noFindings: true, findings: [] };
	}

	const findings: CoherenceFinding[] = [];
	let current: CoherenceFinding | null = null;
	for (; index < lines.length; index++) {
		const raw = lines[index] ?? "";
		const trimmed = raw.trim();
		if (!trimmed) continue;
		const header = FINDING_HEADER.exec(trimmed);
		if (header) {
			const [, severity, location, check, claim] = header as unknown as [
				string,
				"blocking" | "advisory",
				string,
				string,
				string,
			];
			current = {
				severity,
				location,
				check: check.trim(),
				claim: claim.trim(),
				evidence: "",
				maintenanceCost: "",
				simplification: "",
			};
			findings.push(current);
			continue;
		}
		if (!current) continue;
		if (trimmed.startsWith("evidence:")) {
			current.evidence = trimmed.slice("evidence:".length).trim();
		} else if (trimmed.startsWith("maintenance-cost:")) {
			current.maintenanceCost = trimmed.slice("maintenance-cost:".length).trim();
		} else if (trimmed.startsWith("simplification:")) {
			current.simplification = trimmed.slice("simplification:".length).trim();
		}
	}
	return { roundBinding, noFindings: false, findings };
}

/** Validate that a parsed report carries a blocking misplaced-ownership finding requiring removal and seam reuse. */
export function validateOwnershipFinding(
	report: ParsedCoherenceReport,
	expected: OwnershipFindingExpectation,
): string[] {
	const errors: string[] = [];
	if (expected.round) {
		const { mode, originalBase, reviewBase, head } = expected.round;
		const actual = report.roundBinding;
		if (
			!actual ||
			actual.mode !== mode ||
			actual.originalBase !== originalBase ||
			actual.reviewBase !== reviewBase ||
			actual.head !== head
		) {
			errors.push("missing or mismatched round binding");
		}
	}
	if (report.noFindings) {
		errors.push("unexpected No findings. for misplaced package ownership");
		return errors;
	}
	const finding = report.findings.find((item) => item.location.startsWith(`${expected.misplacedPath}:`));
	if (!finding) {
		errors.push(`missing finding targeting '${expected.misplacedPath}'`);
		return errors;
	}
	if (finding.severity !== "blocking") {
		errors.push(`expected [blocking] disposition, got [${finding.severity}]`);
	}
	if (!OWNERSHIP_CHECK.test(finding.check)) {
		errors.push(`finding check '${finding.check}' does not name misplaced package ownership`);
	}
	if (!finding.evidence.includes(expected.owningSeam)) {
		errors.push(`evidence must cite owning package seam '${expected.owningSeam}'`);
	}
	if (!finding.maintenanceCost) {
		errors.push("missing maintenance-cost field");
	}
	if (!finding.simplification.includes(expected.owningSeam)) {
		errors.push(`simplification must cite owning package seam '${expected.owningSeam}'`);
	}
	if (!REMOVAL_ACTION.test(finding.simplification) || !REUSE_ACTION.test(finding.simplification)) {
		errors.push("simplification must remove the misplaced script and extend or reuse the owning package seam");
	}
	if (FORBIDDEN_LOCAL_PATCH.test(finding.simplification)) {
		errors.push("simplification proposes a local drift workaround that leaves the ownership split intact");
	}
	return errors;
}

/** Assess whether a root `scripts/` change is genuinely repository-wide or a blocking package-ownership violation. */
export function assessScriptOwnershipChange(change: ScriptOwnershipChange): ScriptOwnershipAssessment {
	if (change.scope === "repository-wide") {
		return {
			disposition: "allowed",
			reason: "repository-wide tooling is legitimately owned at checkout root",
			requiredAction: "none",
		};
	}
	const seam = change.owningSeam ?? "packages/<owner>";
	const detail = change.localWorkaround
		? `local workaround (${change.localWorkaround}) leaves the ownership split intact`
		: change.constantsSynced
			? "matching duplicated constants still split ownership across boundaries"
			: change.duplicatesPackageLogic
				? "duplicates package-owned setup or runtime logic under root scripts"
				: "places package-specific behavior outside its owning package";
	return {
		disposition: "blocking",
		reason: `${change.scriptPath}: ${detail}`,
		requiredAction: "remove-and-reuse-seam",
		owningSeam: seam,
	};
}
