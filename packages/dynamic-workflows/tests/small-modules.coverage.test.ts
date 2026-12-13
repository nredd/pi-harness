/** Coverage for small-module edges: logger persistence failure, project path slugs, label fallbacks and usage terminal guards. */

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, it, onTestFinished, vi } from "vitest";
import { generateMultiPerspectiveWorkflow } from "../src/adversarial-review.js";
import { loadAgentRegistry, parseAgentDefinition } from "../src/agent-registry.js";
import { createAgentCallUsageTracker, createEmptyAgentUsage } from "../src/agent-usage.js";
import { resolveWorkflowInvocation } from "../src/builtin-workflows.js";
import { generateCodebaseAuditWorkflow } from "../src/deep-research.js";
import { wrapError } from "../src/errors.js";
import { createWorkflowLogger } from "../src/logger.js";
import { workflowHomeDir, workflowProjectKey, workflowProjectPaths } from "../src/workflow-paths.js";
import { fakeAgentDir, withFakeHome } from "./fixtures/fake-home.js";

describe("logger", () => {
	it("defaults its options and never persists until asked", () => {
		const logger = createWorkflowLogger();
		logger.log("hello");
		assert.equal(logger.getLogs().length, 1);
	});

	it("creates an empty log file when nothing is pending", () => {
		const home = makeTestTempDir("dw-logger-empty-", onTestFinished);
		const cwd = makeTestTempDir("dw-logger-empty-cwd-", onTestFinished);
		withFakeHome(home, () => {
			const file = createWorkflowLogger({ cwd, runId: "empty" }).persist();
			assert.ok(file);
			assert.equal(readFileSync(file, "utf8"), "");
		});
	});

	it("does not persist when persistence is disabled", () => {
		assert.equal(createWorkflowLogger({ persist: false }).persist(), null);
	});

	it("returns null when the runs directory cannot be created", () => {
		const home = makeTestTempDir("dw-logger-cov-", onTestFinished);
		const cwd = makeTestTempDir("dw-logger-cwd-", onTestFinished);
		withFakeHome(home, () => {
			// A file where the projects directory belongs makes mkdir fail.
			mkdirSync(join(fakeAgentDir(home), "workflows"), { recursive: true });
			writeFileSync(join(fakeAgentDir(home), "workflows", "projects"), "not a directory");
			const logger = createWorkflowLogger({ cwd, runId: "r1" });
			assert.equal(logger.persist(), null);
		});
	});
});

describe("workflow paths", () => {
	it("falls back to a generic slug for a root or symbol-only project directory", () => {
		assert.match(workflowProjectKey("/"), /^project-[0-9a-f]{12}$/);
		assert.match(workflowProjectKey("/tmp/!!!"), /^project-[0-9a-f]{12}$/);
		const home = makeTestTempDir("dw-paths-cov-", onTestFinished);
		withFakeHome(home, () => {
			assert.ok(workflowProjectPaths("/").rootDir.startsWith(workflowHomeDir()));
		});
	});
});

describe("generated workflow labels", () => {
	it("numbers a perspective whose slug is empty", () => {
		assert.match(generateMultiPerspectiveWorkflow("topic", ["!!!"]), /label: "perspective-1"/);
	});

	it("numbers a check whose slug is empty", () => {
		assert.match(generateCodebaseAuditWorkflow("scope", ["???"]), /label: "check-1"/);
	});
});

describe("builtin workflow arguments", () => {
	it("treats non-object args as an empty record", () => {
		const storage = { load: () => undefined } as never;
		assert.throws(
			() => resolveWorkflowInvocation("adversarial-review", "not-an-object", { storage, cwd: "/tmp" }),
			/requires args.task/,
		);
		assert.throws(
			() => resolveWorkflowInvocation("adversarial-review", null, { storage, cwd: "/tmp" }),
			/requires args.task/,
		);
	});
});

describe("agent registry", () => {
	it("treats malformed frontmatter as a body named after the file", () => {
		const def = parseAgentDefinition("---\nname: [unclosed\n---\nbody text", "project", "broken.md");
		assert.equal(def?.name, "broken");
		assert.match(def?.prompt ?? "", /body text/);
	});

	it("skips the legacy directory when it is the user directory", () => {
		const root = makeTestTempDir("dw-registry-cov-", onTestFinished);
		const project = join(root, "project");
		const user = join(root, "user");
		mkdirSync(project);
		mkdirSync(user);
		writeFileSync(join(user, "u.md"), "---\nname: u\n---\nUser agent");
		const registry = loadAgentRegistry(root, { projectDir: project, userDir: user, legacyUserDir: user });
		assert.deepEqual([...registry.keys()], ["u"]);
	});
});

describe("project agent directory", () => {
	it("keeps the first of two definitions that share a name", () => {
		const root = makeTestTempDir("dw-registry-dup-", onTestFinished);
		const project = join(root, "project");
		mkdirSync(project);
		writeFileSync(join(project, "a.md"), "---\nname: same\n---\nFirst");
		writeFileSync(join(project, "b.md"), "---\nname: same\n---\nSecond");
		const registry = loadAgentRegistry(root, { projectDir: project, userDir: project, legacyUserDir: project });
		assert.equal(registry.get("same")?.prompt, "First");
	});
});

describe("legacy agent directory", () => {
	it("warns once however many legacy definitions it loads", () => {
		const root = makeTestTempDir("dw-registry-legacy-", onTestFinished);
		const legacy = join(root, "legacy");
		mkdirSync(legacy);
		writeFileSync(join(legacy, "one.md"), "---\nname: one\n---\nFirst");
		writeFileSync(join(legacy, "two.md"), "---\nname: two\n---\nSecond");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const registry = loadAgentRegistry(root, {
			projectDir: join(root, "none-a"),
			userDir: join(root, "none-b"),
			legacyUserDir: legacy,
		});
		assert.deepEqual([...registry.keys()].sort(), ["one", "two"]);
		assert.equal(warn.mock.calls.length, 1);
	});
});

describe("agent call usage tracker", () => {
	it("ignores terminal usage reported after the attempt committed", () => {
		const updates: unknown[] = [];
		const tracker = createAgentCallUsageTracker((update) => updates.push(update));
		const attempt = tracker.startAttempt();
		attempt.commitTerminalUsage();
		const before = updates.length;
		attempt.reportTerminal({ ...createEmptyAgentUsage(), total: 5 });
		assert.equal(updates.length, before);
	});
});

describe("superseded attempts", () => {
	it("commit nothing once a newer attempt started", () => {
		const tracker = createAgentCallUsageTracker(() => {});
		const withTerminal = tracker.startAttempt();
		withTerminal.reportTerminal({ ...createEmptyAgentUsage(), total: 3 });
		const bare = tracker.startAttempt();
		assert.deepEqual(withTerminal.commitTerminalUsage(), { tokens: 0 });
		const newest = tracker.startAttempt();
		assert.deepEqual(bare.commitTerminalUsage(), { tokens: 0 });
		assert.deepEqual(newest.commitTerminalUsage(), { tokens: 0 });
	});
});

describe("wrapError", () => {
	it("keeps abort and timeout messages", () => {
		assert.equal(wrapError(new Error("run aborted")).message, "run aborted");
		assert.equal(wrapError(new Error("agent timeout")).message, "agent timeout");
	});
});
