import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { createCoverageMap } from "@vitest/istanbul-lib-coverage";
import { createInstrumenter } from "@vitest/istanbul-lib-instrument";
import { parseWorkflowScript } from "../../src/workflow.ts";

const EXAMPLES = join(import.meta.dirname, "../../skills/workflow-authoring/examples");
const instrumenter = createInstrumenter({ coverageGlobalScope: "globalThis", coverageGlobalScopeFunc: false });
const coverageGlobal = globalThis as typeof globalThis & { __VITEST_COVERAGE__?: unknown };

/** The runnable body of every skill example, mapped to its file so the VM can instrument exactly that text. */
const bodies = new Map<string, string>(
	readdirSync(EXAMPLES)
		.filter((name) => name.endsWith(".js"))
		.map((name) => {
			const path = join(EXAMPLES, name);
			return [parseWorkflowScript(readFileSync(path, "utf8")).body, path] as const;
		}),
);

/** Merge the counters an instrumented example left in its VM context into the host's report. */
function collect(context: object): void {
	const counters = (context as { __coverage__?: unknown }).__coverage__;
	if (counters === undefined) return;
	const map = createCoverageMap(coverageGlobal.__VITEST_COVERAGE__ as never);
	map.merge(counters as never);
	coverageGlobal.__VITEST_COVERAGE__ = map.toJSON();
}

/**
 * Measure the skill's example scripts, which run inside `vm` where Vitest's own instrumentation cannot reach.
 * Every `vm.Script` whose source embeds an example body gets that body instrumented, and its counters are
 * merged into the primary Istanbul report after the script settles.
 */
export function measureSkillExamples(): void {
	// Report every example with zero counters up front: Vitest cannot parse these bodies (a top-level `return`),
	// so a file left out of the report would crash the "uncovered files" pass instead of showing as uncovered.
	for (const [body, path] of bodies) {
		instrumenter.instrumentSync(body, path);
		collect({ __coverage__: { [path]: instrumenter.lastFileCoverage() } });
	}
	const NativeScript = vm.Script;
	class MeasuredScript extends NativeScript {
		private measured = false;

		constructor(code: string, options?: vm.ScriptOptions | string) {
			let source = code;
			let measured = false;
			for (const [body, path] of bodies) {
				if (!code.includes(body)) continue;
				source = code.replace(body, instrumenter.instrumentSync(body, path));
				measured = true;
				break;
			}
			super(source, options);
			this.measured = measured;
		}

		override runInContext(context: vm.Context, options?: vm.RunningScriptOptions) {
			const result = super.runInContext(context, options);
			if (!this.measured) return result;
			return Promise.resolve(result).finally(() => collect(context));
		}
	}
	vm.Script = MeasuredScript as typeof vm.Script;
}
