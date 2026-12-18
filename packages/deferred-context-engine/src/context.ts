import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isObject, isString } from "./decode.ts";
import { readOnlyFlags } from "./fs-flags.ts";
import type { Config, ContextFileLike, PromptOptions, SkillLike, ToolLike } from "./types.ts";

const SKILL_PREFIX = [
	"\n\nThe following skills provide specialized instructions for specific tasks.",
	"Use the read tool to load a skill's file when the task matches its description.",
	"When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.",
	"",
	"<available_skills>",
];

/** Prompt-visible skills only (Agent Skills hide / disable-model-invocation). */
function isPromptHiddenSkill(skill: SkillLike | null | undefined): boolean {
	return skill?.disableModelInvocation === true || skill?.hide === true;
}

function visibleSkills(skills: SkillLike[]): SkillLike[] {
	return skills.filter((skill) => !isPromptHiddenSkill(skill));
}

const XML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };

// Single pass: each source char maps once; inserted entities are never rescanned.
function escapeXml(value: unknown): string {
	return String(value).replace(/[&<>"']/g, (char) => XML_ESCAPES[char] as string);
}

export function formatSkillIndex(skills: SkillLike[] = []): string {
	const visible = visibleSkills(skills);

	if (visible.length === 0) return "";
	const lines = [...SKILL_PREFIX];

	for (const skill of visible) {
		lines.push("  <skill>");
		lines.push(`    <name>${escapeXml(skill.name)}</name>`);
		lines.push(`    <description>${escapeXml(skill.description)}</description>`);
		lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
		lines.push("  </skill>");
	}

	lines.push("</available_skills>");

	return lines.join("\n");
}

// Some installs rewrite the verbose <available_skills> block into a compact
// "Skills under <root>/<name>/SKILL.md:" form before this engine runs.
// Strip must match BOTH the stock Pi form and the compressed form.
const COMPRESSED_SKILL_HEADER =
	"The following skills provide specialized instructions for specific tasks. When a skill name matches the task you are doing, read the SKILL.md at the listed location to load the full instructions. When a SKILL.md references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.";

function wrappedNames(names: string[]): string[] {
	const lines: string[] = [];
	let buffer = "  ";

	for (const name of names) {
		const piece = (buffer === "  " ? "" : ", ") + name;

		if (buffer.length > 2 && buffer.length + piece.length > 80) {
			lines.push(`${buffer},`);
			buffer = `  ${name}`;
		} else buffer += piece;
	}

	lines.push(buffer);

	return lines;
}

export function formatCompressedSkillIndex(skills: SkillLike[] = []): string {
	const visible = visibleSkills(skills);

	if (visible.length === 0) return "";
	const groups = new Map<string, string[]>();

	for (const skill of visible) {
		const skillDir = path.dirname(skill.filePath);
		const root = path.dirname(skillDir);
		const list = groups.get(root) ?? [];
		list.push(skill.name);
		groups.set(root, list);
	}

	const sortedGroups = [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
	const lines = ["", "", COMPRESSED_SKILL_HEADER];

	for (const [root, names] of sortedGroups) {
		names.sort();
		lines.push("");
		lines.push(`Skills under ${root}/<name>/SKILL.md:`);
		lines.push(...wrappedNames(names));
	}

	return lines.join("\n");
}

function contextBlock(file: ContextFileLike): string {
	return `<project_instructions path="${file.path}">\n${file.content}\n</project_instructions>\n\n`;
}

function removeContextBlock(prompt: string, file: ContextFileLike): string {
	for (const needle of newlineVariants(contextBlock(file))) {
		const at = prompt.indexOf(needle);

		if (at >= 0) return prompt.slice(0, at) + prompt.slice(at + needle.length);
	}

	return prompt;
}

function deduplicatePrompt(prompt: string, files: ContextFileLike[]) {
	const seen = new Set<string>();
	let duplicateFiles = 0;
	let duplicateContextChars = 0;

	for (const file of files) {
		if (!seen.has(file.content)) {
			seen.add(file.content);
			continue;
		}

		const next = removeContextBlock(prompt, file);

		if (next !== prompt) {
			duplicateFiles++;
			duplicateContextChars += prompt.length - next.length;
			prompt = next;
		}
	}

	return { prompt, duplicateFiles, duplicateContextChars };
}

/** The text as written (LF) and with CRLF line endings; callers only pass non-empty multi-line text. */
function newlineVariants(text: string): string[] {
	return [text, text.replace(/\n/g, "\r\n")];
}

function findSkillIndex(prompt: string, skills: SkillLike[]): { text: string; at: number } | null {
	for (const format of [formatSkillIndex, formatCompressedSkillIndex]) {
		for (const text of newlineVariants(format(skills))) {
			const at = prompt.indexOf(text);

			if (at >= 0) return { text, at };
		}
	}

	return null;
}

/** Disabled DCE defers nothing: one policy for projection, audit, and catalogs. */
export function effectivePolicy(config: Partial<Config>): Partial<Config> {
	return config.enabled === false ? { ...config, deduplicateContext: false, deferSkills: false } : config;
}

function expandHome(target: string): string {
	if (target === "~" || target.startsWith("~/")) {
		return path.join(os.homedir(), target.slice(1));
	}

	return target;
}

function resolveRealPath(target: string): string {
	const expanded = expandHome(target);

	try {
		return fs.realpathSync(expanded);
	} catch {
		return path.resolve(expanded);
	}
}

function resolveActiveDirs(dirs: readonly string[] | undefined): string[] {
	const resolved: string[] = [];

	for (const dir of dirs || []) {
		const trimmed = dir.trim();

		if (trimmed) {
			const real = resolveRealPath(trimmed);
			resolved.push(real.endsWith(path.sep) ? real : real + path.sep);
		}
	}

	return resolved;
}

function isSkillInDirs(skill: SkillLike, prefixes: readonly string[]): boolean {
	if (prefixes.length === 0 || !skill.filePath) return false;
	const skillPath = resolveRealPath(skill.filePath);

	return prefixes.some((prefix) => skillPath.startsWith(prefix));
}

/** One partition for native options and the legacy text path. */
export function partitionSkills(allSkills: SkillLike[], config: Partial<Config>) {
	const visible = visibleSkills(allSkills);
	const pins = new Set(config.activeSkills || []);
	const activeDirs = resolveActiveDirs(config.activeSkillDirs);
	const deferSkills = config.deferSkills !== false;

	return {
		visible,
		deferSkills,
		skills: deferSkills ? allSkills : visible,
		promptSkills: deferSkills
			? visible.filter((skill) => pins.has(skill.name) || isSkillInDirs(skill, activeDirs))
			: visible,
	};
}

function stripSkillIndex(prompt: string, { visible, promptSkills, deferSkills }: ReturnType<typeof partitionSkills>) {
	if (!deferSkills || visible.length === 0) return { prompt, count: 0, chars: 0 };
	const index = findSkillIndex(prompt, visible);
	const count = visible.length - promptSkills.length;

	if (!index) return { prompt, count, chars: 0 };
	const lf = promptSkills.length > 0 ? formatSkillIndex(promptSkills) : "";
	const replacement = index.text.includes("\r\n") && lf ? lf.replace(/\n/g, "\r\n") : lf;

	return {
		prompt: prompt.slice(0, index.at) + replacement + prompt.slice(index.at + index.text.length),
		count,
		chars: index.text.length - replacement.length,
	};
}

// Only event-owned options can be edited; forced prompts remain opaque.
export function isNativePromptOptions(options: unknown): options is PromptOptions {
	return (
		isObject((options as PromptOptions | undefined)?.sections) &&
		(options as PromptOptions).forceSystemPrompt === undefined
	);
}

export function projectPromptResources(options: PromptOptions, config: Partial<Config>) {
	const files = options.contextFiles || [];
	const allSkills = options.skills || [];
	const seen = new Set<string>();
	const skills = partitionSkills(allSkills, config);
	const dedupe = config.deduplicateContext !== false;

	return {
		contextFiles: dedupe
			? files.filter((file) => {
					if (seen.has(file.content)) return false;
					seen.add(file.content);

					return true;
				})
			: files,
		skills: skills.skills,
		promptSkills: skills.promptSkills,
		visibleSkillCount: skills.visible.length,
	};
}

export function optimizeSystemPrompt(systemPrompt: unknown, options: PromptOptions = {}, config: Partial<Config> = {}) {
	const prompt = String(systemPrompt || "");
	const beforeChars = prompt.length;
	const allSkills = options.skills || [];
	const skills = partitionSkills(allSkills, config);
	const duplicates =
		config.deduplicateContext === false
			? { prompt, duplicateFiles: 0, duplicateContextChars: 0 }
			: deduplicatePrompt(prompt, options.contextFiles || []);
	const deferred = stripSkillIndex(duplicates.prompt, skills);

	// Hidden skills remain searchable, but never acquire prompt visibility.
	return {
		systemPrompt: deferred.prompt,
		skills: skills.skills,
		stats: {
			beforeChars,
			afterChars: deferred.prompt.length,
			removedChars: beforeChars - deferred.prompt.length,
			duplicateFiles: duplicates.duplicateFiles,
			duplicateContextChars: duplicates.duplicateContextChars,
			deferredSkills: skills.deferSkills ? deferred.count + allSkills.filter(isPromptHiddenSkill).length : 0,
			deferredSkillChars: deferred.chars,
		},
	};
}

export function readSkill(skill: SkillLike, requested: unknown): string {
	if (!Number.isInteger(requested) || (requested as number) <= 0) {
		throw new Error("readSkill requires positive maxBytes from config.maxSkillBytes (config.default.json sole source)");
	}

	const maxBytes = requested as number;

	const file = fs.openSync(skill.filePath, readOnlyFlags());
	const overflow = (size: number) => new Error(`Skill exceeds maxSkillBytes (${size} > ${maxBytes}): ${skill.name}`);

	try {
		const stat = fs.fstatSync(file);

		if (!stat.isFile()) throw new Error(`Skill is not a file: ${skill.filePath}`);

		if (stat.size > maxBytes) throw overflow(stat.size);
		// Own one handle and bound the read even if the trusted file grows after stat.
		const buffer = Buffer.allocUnsafe(maxBytes + 1);
		let size = 0;

		while (size < buffer.length) {
			const count = fs.readSync(file, buffer, size, buffer.length - size, null);

			if (!count) break;
			size += count;
		}

		if (size > maxBytes) throw overflow(size);

		return buffer.toString("utf8", 0, size);
	} finally {
		fs.closeSync(file);
	}
}

function estimateToolBytes(tool: ToolLike): number {
	return Buffer.byteLength(
		JSON.stringify({
			name: tool.name,
			description: tool.description || "",
			parameters: tool.parameters || {},
		}),
	);
}

export function schemaAudit(tools: ToolLike[], activeNames: string[]) {
	const active = new Set(activeNames);
	let allBytes = 0;
	let activeBytes = 0;

	for (const tool of tools) {
		const bytes = estimateToolBytes(tool);
		allBytes += bytes;

		if (active.has(tool.name)) activeBytes += bytes;
	}

	return {
		allTools: tools.length,
		activeTools: active.size,
		deferredTools: Math.max(0, tools.length - active.size),
		allBytes,
		activeBytes,
		deferredBytes: Math.max(0, allBytes - activeBytes),
	};
}

/** Pi uses strings; OMP may supply multiple blocks. Never comma-join those blocks. */
export function normalizeSystemPromptText(prompt: unknown): string {
	return Array.isArray(prompt) ? prompt.filter(isString).join("\n") : String(prompt || "");
}

/** Retain OMP block boundaries when optimization only appends fixed guidance. */
export function projectSystemPrompt(
	original: unknown,
	before: string,
	optimized: string,
	blurb: string,
): { systemPrompt?: string | string[] } {
	const after = blurb ? `${optimized}\n\n${blurb}` : optimized;

	if (after === before) return {};
	const wasArray = Array.isArray(original);

	if (wasArray && optimized === before && blurb) return { systemPrompt: [...original, blurb] };

	return { systemPrompt: wasArray ? [after] : after };
}
