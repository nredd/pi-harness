/** Real pi-subagents enforces the unmodified preset package's specialist frontmatter. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage, type Harness } from "@nredd/pi-test-lib/harness";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
	isolateResearchPackages,
	isolateStackHome,
	loadExtension,
	packageDir,
} from "../../../subagents/tests/host/support.ts";
import {
	agentStack,
	ask,
	closeAgentStack,
	GH_CONTEXT,
	GH_DIFF,
	GIT_READS,
	listTools,
	MUTATIONS,
	READS,
	report,
	type Step,
	unavailable,
	WEB,
} from "./agents-support.ts";

const SURFACES: Record<string, { required: string[]; forbidden: string[] }> = {
	"review-standards": {
		required: [...READS, ...GIT_READS],
		forbidden: [...GH_CONTEXT, GH_DIFF, ...MUTATIONS, ...WEB],
	},
	"review-spec": {
		required: [...READS, ...GIT_READS],
		forbidden: [...GH_CONTEXT, GH_DIFF, ...MUTATIONS, ...WEB],
	},
	"review-coherence": {
		required: [...READS, ...GIT_READS],
		forbidden: [...GH_CONTEXT, GH_DIFF, ...MUTATIONS, ...WEB],
	},
	architect: { required: [...READS, ...GIT_READS, ...GH_CONTEXT, GH_DIFF, ...WEB], forbidden: MUTATIONS },
	critic: {
		required: [...READS, ...GIT_READS, ...GH_CONTEXT, ...WEB, "py_test", "cargo_test"],
		forbidden: [...MUTATIONS, GH_DIFF],
	},
	orchestrator: { required: [...READS, "ls", ...GIT_READS, ...GH_CONTEXT, ...WEB], forbidden: [...MUTATIONS, GH_DIFF] },
	"principal-investigator": {
		required: [...READS, ...GIT_READS, ...GH_CONTEXT, GH_DIFF, ...WEB, "py_test", "cargo_test"],
		forbidden: MUTATIONS,
	},
	researcher: { required: [...READS, ...GH_CONTEXT, GH_DIFF, ...WEB], forbidden: [...MUTATIONS, ...GIT_READS] },
	verifier: {
		required: [...READS, "bash", "git_status", "git_log", "git_diff"],
		forbidden: MUTATIONS.filter((t) => t !== "bash"),
	},
	debugger: {
		required: [...READS, "edit", "write", "bash"],
		forbidden: ["git_commit", "git_worktree_remove", "git_worktree_prune", "memory_write", "scratchpad"],
	},
};
let home: ReturnType<typeof isolateStackHome>;
let h: Harness;
let restoreDependencies: () => void;
let fetchCalls = 0;
beforeAll(async () => {
	home = isolateStackHome();
	restoreDependencies = isolateResearchPackages(home.root);
	vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
		fetchCalls++;
		throw new Error("Specialist scope tests must not access the network");
	});
	h = await agentStack(home.root, {
		factories: [await loadExtension("web-access"), await loadExtension("memory")],
		packages: [packageDir("web-access"), packageDir("memory")],
	});
});
afterAll(async () => {
	try {
		if (h) await closeAgentStack(h);
		expect(fetchCalls).toBe(0);
	} finally {
		vi.restoreAllMocks();
		restoreDependencies?.();
		home.cleanup();
	}
});

it("real packages register the capabilities excluded from specialists without external work", () => {
	const registered = h.session.getAllTools().map((tool) => tool.name);
	for (const name of [...WEB, "memory_write", "scratchpad"]) expect(registered).toContain(name);
	expect(readFileSync(join(home.root, "memory/qmd-calls"), "utf8")).toContain("collection list");
	expect(fetchCalls).toBe(0);
});

it.each(Object.keys(SURFACES))("specialists expose their declared surfaces: %s", async (type) => {
	const answer = await ask(h, type, [listTools]);
	expect(answer.startsWith("TOOLS "), answer).toBe(true);
	const offered = answer.slice(6).trim().split(",");
	const surface = SURFACES[type];
	if (!surface) throw new Error(`Missing surface ${type}`);
	for (const tool of surface.required) expect(offered, `${type} missing ${tool}`).toContain(tool);
	for (const tool of surface.forbidden) expect(offered, `${type} offered ${tool}`).not.toContain(tool);
});

it.each([
	"architect",
	"critic",
	"orchestrator",
	"principal-investigator",
	"researcher",
	"review-coherence",
	"review-spec",
	"review-standards",
	"verifier",
])("read-only specialists reject explicit writes: %s", async (type) => {
	const path = join(home.root, "protected.txt");
	const original = "MUST NOT CHANGE\n";
	writeFileSync(path, original);
	const answer = await ask(h, type, [toolCall("write", { path, content: "CORRUPTED\n" }), report]);
	expect(answer).toMatch(unavailable("write"));
	expect(readFileSync(path, "utf8")).toBe(original);
});

it("orchestrator child keeps its shipping-contract skill (not isolated)", async () => {
	const probe: Step = (ctx) =>
		fauxAssistantMessage(
			JSON.stringify(ctx.messages).includes("# Preloaded Skill: shipping-contract") ? "SKILL present" : "SKILL absent",
		);
	expect(await ask(h, "orchestrator", [probe])).toBe("SKILL present");
});

it("debugger excludes commit despite always-active defaults", async () => {
	const answer = await ask(h, "debugger", [
		toolCall("git_commit", { subject: "Sneak", paths: ["x"], push: false }),
		report,
	]);
	expect(answer).toMatch(unavailable("git_commit"));
});
