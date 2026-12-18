import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
	formatCompressedSkillIndex,
	formatSkillIndex,
	isNativePromptOptions,
	normalizeSystemPromptText,
	optimizeSystemPrompt,
	partitionSkills,
	projectPromptResources,
	projectSystemPrompt,
	readSkill,
	schemaAudit,
} from "../src/context.ts";
import type { SkillLike } from "../src/types.ts";

let directory: string;
beforeEach(() => {
	directory = makeTestTempDir("dce-context-", onTestFinished);
});
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

const skill = (name: string, root = "/skills"): SkillLike => ({
	name,
	description: `${name} <desc> & "more"`,
	filePath: `${root}/${name}/SKILL.md`,
});

describe("skill indexes", () => {
	it("render nothing for no visible skills", () => {
		expect(formatSkillIndex()).toBe("");
		expect(formatCompressedSkillIndex()).toBe("");
		expect(formatSkillIndex([{ ...skill("h"), hide: true }])).toBe("");
		expect(formatCompressedSkillIndex([{ ...skill("h"), disableModelInvocation: true }])).toBe("");
	});

	it("escape XML and wrap long compressed name lists across sorted roots", () => {
		expect(formatSkillIndex([skill("a")])).toContain("&lt;desc&gt; &amp; &quot;more&quot;");
		const many = Array.from({ length: 30 }, (_, i) => skill(`skill-number-${String(i).padStart(2, "0")}`, "/b"));
		const text = formatCompressedSkillIndex([...many, skill("z", "/a")]);
		expect(text.indexOf("Skills under /a/")).toBeLessThan(text.indexOf("Skills under /b/"));
		expect(text.split("\n").filter((line) => line.endsWith(",")).length).toBeGreaterThan(1);
		expect(formatCompressedSkillIndex([skill("b", "/b"), skill("a", "/a")]).indexOf("/a/")).toBeLessThan(
			formatCompressedSkillIndex([skill("b", "/b"), skill("a", "/a")]).indexOf("/b/"),
		);
	});
});

describe("optimizeSystemPrompt", () => {
	const skills = [skill("one"), skill("two")];

	it("strips the LF and CRLF skill index, keeping pinned skills", () => {
		const index = formatSkillIndex(skills);
		const lf = optimizeSystemPrompt(`base${index}`, { skills }, { activeSkills: ["one"] });
		expect(lf.systemPrompt).toContain("<name>one</name>");
		expect(lf.systemPrompt).not.toContain("<name>two</name>");
		const crlf = optimizeSystemPrompt(`base${index.replace(/\n/g, "\r\n")}`, { skills }, { activeSkills: ["one"] });
		expect(crlf.systemPrompt).toContain("<name>one</name>\r\n");
		const none = optimizeSystemPrompt(`base${index.replace(/\n/g, "\r\n")}`, { skills }, {});
		expect(none.systemPrompt).toBe("base");
		const compressed = optimizeSystemPrompt(`base${formatCompressedSkillIndex(skills)}`, { skills }, {});
		expect(compressed.systemPrompt).toBe("base");
	});

	it("works with defaults and non-string prompts", () => {
		expect(optimizeSystemPrompt(undefined).systemPrompt).toBe("");
		expect(optimizeSystemPrompt("p", undefined, undefined).stats.beforeChars).toBe(1);
	});

	it("deduplicates repeated context files in LF and CRLF prompts", () => {
		const block = (file: { path: string; content: string }) =>
			`<project_instructions path="${file.path}">\n${file.content}\n</project_instructions>\n\n`;
		const files = [
			{ path: "/a", content: "same" },
			{ path: "/b", content: "same" },
		];
		const lf = optimizeSystemPrompt(`${block(files[0] as never)}${block(files[1] as never)}tail`, {
			contextFiles: files,
		});
		expect(lf.stats.duplicateFiles).toBe(1);
		const crlf = optimizeSystemPrompt(`${block(files[0] as never)}${block(files[1] as never)}`.replace(/\n/g, "\r\n"), {
			contextFiles: files,
		});
		expect(crlf.stats.duplicateFiles).toBe(1);
		const missing = optimizeSystemPrompt("no blocks here", { contextFiles: files });
		expect(missing.stats.duplicateFiles).toBe(0);
	});
});

describe("prompt resources", () => {
	it("projects with and without options and recognises native options", () => {
		expect(projectPromptResources({}, {})).toMatchObject({ contextFiles: [], skills: [] });
		const files = [
			{ path: "a", content: "x" },
			{ path: "b", content: "x" },
		];
		expect(projectPromptResources({ contextFiles: files }, { deduplicateContext: false }).contextFiles).toHaveLength(2);
		expect(projectPromptResources({ contextFiles: files }, {}).contextFiles).toHaveLength(1);
		expect(partitionSkills([skill("a")], { deferSkills: false }).promptSkills).toHaveLength(1);
		expect(isNativePromptOptions({ sections: {} })).toBe(true);
		expect(isNativePromptOptions({ sections: {}, forceSystemPrompt: "x" })).toBe(false);
		expect(isNativePromptOptions(undefined)).toBe(false);
	});

	it("keeps real skills inside activeSkillDirs active while excluding symlinks, sibling prefixes, and hidden skills", () => {
		const fakeHome = path.join(directory, "home");
		const skillsDir = path.join(fakeHome, ".agents", "skills");
		const siblingDir = path.join(fakeHome, ".agents", "skills-extra");
		const pkgDir = path.join(directory, "pkg-preset", "skills");
		fs.mkdirSync(path.join(skillsDir, "local-skill"), { recursive: true });
		fs.mkdirSync(path.join(skillsDir, "hidden-local"), { recursive: true });
		fs.mkdirSync(path.join(siblingDir, "sibling-skill"), { recursive: true });
		fs.mkdirSync(path.join(pkgDir, "preset-deferred"), { recursive: true });
		fs.mkdirSync(path.join(pkgDir, "preset-pinned"), { recursive: true });
		const localFile = path.join(skillsDir, "local-skill", "SKILL.md");
		const hiddenFile = path.join(skillsDir, "hidden-local", "SKILL.md");
		const siblingFile = path.join(siblingDir, "sibling-skill", "SKILL.md");
		const pkgDeferred = path.join(pkgDir, "preset-deferred", "SKILL.md");
		const pkgPinned = path.join(pkgDir, "preset-pinned", "SKILL.md");
		for (const file of [localFile, hiddenFile, siblingFile, pkgDeferred, pkgPinned]) {
			fs.writeFileSync(file, "skill");
		}
		fs.symlinkSync(path.join(pkgDir, "preset-deferred"), path.join(skillsDir, "preset-deferred"));
		fs.symlinkSync(path.join(pkgDir, "preset-pinned"), path.join(skillsDir, "preset-pinned"));

		vi.spyOn(os, "homedir").mockReturnValue(fakeHome);
		try {
			const candidateSkills: SkillLike[] = [
				{ name: "local-skill", description: "Local", filePath: localFile },
				{ name: "hidden-local", description: "Hidden", filePath: hiddenFile, hide: true },
				{ name: "sibling-skill", description: "Sibling", filePath: siblingFile },
				{
					name: "preset-deferred",
					description: "Symlinked deferred",
					filePath: path.join(skillsDir, "preset-deferred", "SKILL.md"),
				},
				{
					name: "preset-pinned",
					description: "Symlinked pinned",
					filePath: path.join(skillsDir, "preset-pinned", "SKILL.md"),
				},
				{ name: "no-path", description: "Missing filePath", filePath: "" },
				{
					name: "virtual-skill",
					description: "Nonexistent dir",
					filePath: path.join(directory, "virtual-root", "virtual-skill", "SKILL.md"),
				},
			];
			const partitioned = partitionSkills(candidateSkills, {
				deferSkills: true,
				activeSkills: ["preset-pinned"],
				activeSkillDirs: ["~/.agents/skills", `${path.join(directory, "virtual-root")}${path.sep}`, "  "],
			});
			expect(partitioned.promptSkills.map((s) => s.name)).toEqual(["local-skill", "preset-pinned", "virtual-skill"]);
			const directSkillFile = path.join(fakeHome, "direct", "root-only", "SKILL.md");
			fs.mkdirSync(path.dirname(directSkillFile), { recursive: true });
			fs.writeFileSync(directSkillFile, "direct");
			expect(
				partitionSkills([{ name: "root-only", description: "Direct", filePath: directSkillFile }], {
					activeSkillDirs: ["~"],
				}).promptSkills,
			).toHaveLength(1);
			expect(partitionSkills([skill("root-slash", "/tmp-root")], { activeSkillDirs: ["/"] }).promptSkills).toHaveLength(
				1,
			);
		} finally {
			vi.restoreAllMocks();
		}
	});
});

describe("readSkill", () => {
	it("rejects bad limits, directories and oversized files", () => {
		const file = path.join(directory, "SKILL.md");
		fs.writeFileSync(file, "hello");
		const target = { name: "s", description: "", filePath: file };
		expect(readSkill(target, 100)).toBe("hello");
		expect(() => readSkill(target, 0)).toThrow(/positive maxBytes/);
		expect(() => readSkill(target, 2)).toThrow(/exceeds maxSkillBytes/);
		expect(() => readSkill({ ...target, filePath: directory }, 10)).toThrow(/not a file/);
	});
});

describe("schemaAudit / prompt text", () => {
	it("measures tools without parameters or descriptions", () => {
		expect(schemaAudit([{ name: "a" }, { name: "b", description: "d", parameters: { x: 1 } }], ["b"])).toMatchObject({
			allTools: 2,
			activeTools: 1,
			deferredTools: 1,
		});
		expect(normalizeSystemPromptText(["a", 1, "b"])).toBe("a\nb");
		expect(normalizeSystemPromptText(undefined)).toBe("");
		expect(normalizeSystemPromptText("x")).toBe("x");
	});

	it("projects the prompt, preserving OMP block arrays", () => {
		expect(projectSystemPrompt("a", "a", "a", "")).toEqual({});
		expect(projectSystemPrompt("a", "a", "b", "")).toEqual({ systemPrompt: "b" });
		expect(projectSystemPrompt("a", "a", "a", "blurb")).toEqual({ systemPrompt: "a\n\nblurb" });
		expect(projectSystemPrompt(["a", "b"], "a\nb", "a\nb", "blurb")).toEqual({ systemPrompt: ["a", "b", "blurb"] });
		expect(projectSystemPrompt(["a", "b"], "a\nb", "c", "")).toEqual({ systemPrompt: ["c"] });
	});
});
