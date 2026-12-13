import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { test, vi } from "vitest";
import { loadAgentRegistry, parseAgentDefinition } from "../src/agent-registry.js";

test("parseAgentDefinition drops blank tool lists and blank optional fields", () => {
	const def = parseAgentDefinition(
		"---\ndescription: '   '\nmodel: ' '\ntools: ['  ', 3]\ndisallowedTools: ' , '\n---\nBody",
		"project",
		"blank.md",
	);
	assert.equal(def?.name, "blank");
	assert.equal(def?.description, undefined);
	assert.equal(def?.model, undefined);
	assert.equal(def?.tools, undefined);
	assert.equal(def?.disallowedTools, undefined);
	const typed = parseAgentDefinition("---\ntools: 7\ndescription: 4\n---\nBody", "project", "typed.md");
	assert.equal(typed?.tools, undefined);
	assert.equal(typed?.description, undefined);
});

test("parseAgentDefinition returns null for a nameless empty file", () => {
	assert.equal(parseAgentDefinition("", "project", ".md"), null);
});

test("loadAgentRegistry skips unreadable directories and nameless files and honors directory identity", () => {
	const root = makeOwnedTempDir("pi-dw-registry-").dir;
	const project = join(root, "project");
	mkdirSync(project);
	writeFileSync(join(project, ".md"), "");
	writeFileSync(join(project, "a.md"), "---\nname: a\n---\nA");
	// A directory path that is a file cannot be listed, so it contributes nothing.
	const notADirectory = join(root, "file");
	writeFileSync(notADirectory, "x");
	const same = loadAgentRegistry(root, { projectDir: project, userDir: project, legacyUserDir: project });
	assert.deepEqual([...same.keys()], ["a"]);
	const broken = loadAgentRegistry(root, { projectDir: notADirectory, userDir: project, legacyUserDir: notADirectory });
	assert.deepEqual([...broken.keys()], ["a"]);
	const legacySameAsUser = loadAgentRegistry(root, {
		projectDir: notADirectory,
		userDir: project,
		legacyUserDir: project,
	});
	assert.deepEqual([...legacySameAsUser.keys()], ["a"]);
});

test("loadAgentRegistry warns once for definitions only found in the deprecated legacy directory", () => {
	const root = makeOwnedTempDir("pi-dw-registry-legacy-").dir;
	const legacy = join(root, "legacy");
	const project = join(root, "project");
	mkdirSync(legacy);
	mkdirSync(project);
	writeFileSync(join(project, "a.md"), "---\nname: a\n---\nA");
	writeFileSync(join(legacy, "a.md"), "---\nname: a\n---\nshadowed");
	writeFileSync(join(legacy, "b.md"), "---\nname: b\n---\nB");
	writeFileSync(join(legacy, "c.md"), "---\nname: c\n---\nC");
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const registry = loadAgentRegistry(root, { projectDir: project, userDir: join(root, "none"), legacyUserDir: legacy });
	assert.deepEqual([...registry.keys()].sort(), ["a", "b", "c"]);
	assert.equal(warn.mock.calls.length, 1);
});
