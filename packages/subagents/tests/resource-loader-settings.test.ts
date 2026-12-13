import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHomeResourceLoader, normalizeResourceSettings } from "../src/resource-loader.ts";

let root: string;

beforeEach(({ onTestFinished }) => {
	root = makeTestTempDir("pi-resource-loader-", onTestFinished);
});

describe("normalizeResourceSettings", () => {
	it("expands a bare `~` entry to the injected home and keeps its filter modifier", () => {
		const out = normalizeResourceSettings({ extensions: ["~", "-~", "+~/ext", "./local"] }, "/injected/home");
		expect(out.extensions).toEqual([
			"/injected/home",
			"-/injected/home",
			`+${join("/injected/home", "ext")}`,
			"./local",
		]);
	});
});

describe("normalizeResourceSettings on Windows", () => {
	const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
	afterEach(() => Object.defineProperty(process, "platform", realPlatform));

	it("expands a backslash tilde entry only there", () => {
		Object.defineProperty(process, "platform", { ...realPlatform, value: "win32" });
		expect(normalizeResourceSettings({ skills: ["~\\skills"] }, "C:\\home").skills).toEqual([
			join("C:\\home", "skills"),
		]);
		Object.defineProperty(process, "platform", { ...realPlatform, value: "linux" });
		expect(normalizeResourceSettings({ skills: ["~\\skills"] }, "/home").skills).toEqual(["~\\skills"]);
	});
});

describe("createHomeResourceLoader", () => {
	it("uses the supplied settings unchanged when no home override is requested", async () => {
		const settingsManager = SettingsManager.inMemory({ skills: [] });
		const loader = createHomeResourceLoader({
			cwd: root,
			agentDir: join(root, "agent"),
			settingsManager,
			noExtensions: true,
		});
		await loader.reload();
		expect(loader.getExtensions().extensions).toEqual([]);
		expect(settingsManager.getGlobalSettings().skills).toEqual([]);
	});
	it("builds its own settings manager from cwd and agentDir when none is given", async () => {
		const agentDir = join(root, "agent");
		const home = join(root, "home");
		mkdirSync(join(home, "my-skills", "injected-skill"), { recursive: true });
		writeFileSync(
			join(home, "my-skills", "injected-skill", "SKILL.md"),
			"---\nname: injected-skill\ndescription: found through the injected home\n---\nBody\n",
		);
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ skills: ["~/my-skills"] }));
		const loader = createHomeResourceLoader({ cwd: root, agentDir, noExtensions: true }, home);

		await loader.reload();

		// The loader read agentDir's settings, and expanded `~` against the injected home, not the real one.
		expect(loader.getSkills().skills.map((skill) => skill.name)).toContain("injected-skill");
	});

	it("wraps a supplied settings manager so its readers see the injected home", () => {
		const settingsManager = SettingsManager.inMemory({ extensions: ["~/ext"] });
		createHomeResourceLoader({ cwd: root, agentDir: join(root, "agent"), settingsManager }, "/injected/home");
		expect(settingsManager.getGlobalSettings().extensions).toEqual([join("/injected/home", "ext")]);
	});
});
