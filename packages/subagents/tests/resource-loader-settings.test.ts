import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { beforeEach, describe, expect, it } from "vitest";
import { createHomePackageManager, createHomeResourceLoader } from "../src/resource-loader.ts";

let root: string;

beforeEach(({ onTestFinished }) => {
	root = makeTestTempDir("pi-resource-loader-", onTestFinished);
});

describe("createHomeResourceLoader", () => {
	it("lets stock Pi expand `~` and filter modifiers against the process home", async ({ onTestFinished }) => {
		// Stock Pi reads the process home itself, so no settings rewriting is needed for the process home.
		const home = homedir();
		if (!home.includes(`${sep}pi-vt-`)) throw new Error(`Refusing to write fixtures under non-disposable home ${home}`);
		const skills = join(home, "resource-loader-skills");
		onTestFinished(() => rmSync(skills, { recursive: true, force: true }));
		for (const name of ["kept-skill", "dropped-skill"]) {
			mkdirSync(join(skills, name), { recursive: true });
			writeFileSync(join(skills, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}\n---\nBody\n`);
		}
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ skills: ["~/resource-loader-skills", "-~/resource-loader-skills/dropped-skill/SKILL.md"] }),
		);
		const loader = createHomeResourceLoader({ cwd: root, agentDir, noExtensions: true }, home);

		await loader.reload();

		const names = loader.getSkills().skills.map((skill) => skill.name);
		expect(names).toContain("kept-skill");
		expect(names).not.toContain("dropped-skill");
	});

	it("builds a loader without a home", () => {
		expect(createHomeResourceLoader({ cwd: root, agentDir: join(root, "agent") })).toBeDefined();
	});

	it("refuses a home that is not the process home, for the loader and the package manager", () => {
		const distinct = join(root, "other-home");
		const options = { cwd: root, agentDir: join(root, "agent") };
		expect(() => createHomeResourceLoader(options, distinct)).toThrow(/does not support a distinct child home/);
		expect(() =>
			createHomePackageManager({ ...options, settingsManager: SettingsManager.inMemory() }, distinct),
		).toThrow(/does not support a distinct child home/);
	});

	it("accepts the process home", () => {
		const options = { cwd: root, agentDir: join(root, "agent") };
		expect(() => createHomeResourceLoader(options, homedir())).not.toThrow();
		expect(() =>
			createHomePackageManager({ ...options, settingsManager: SettingsManager.inMemory() }, homedir()),
		).not.toThrow();
		expect(createHomePackageManager({ ...options, settingsManager: SettingsManager.inMemory() })).toBeDefined();
	});
});
