import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Context, fauxToolCall, getSystemMessageText } from "@earendil-works/pi-ai";
import { RETIRED_WORKER_RULE, retiredWorkerRules } from "@nredd/pi-test-lib/review-policy";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, it, onTestFinished, vi } from "vitest";
import { registerAgents } from "../../src/agent-types.ts";
import { BACKGROUND_WAKE_HEADER } from "../../src/background-wake.ts";
import { loadCustomAgents } from "../../src/custom-agents.ts";
import { resetBudgetForTests } from "../../src/process-budget.ts";
import {
	agentCall,
	conversationText,
	type FauxReply,
	fauxToolResults as results,
	runPrintMode,
	messageText as text,
} from "../fixtures/print-mode-runner.ts";

const preset = fileURLToPath(new URL("../../../preset/", import.meta.url));
const axes = ["Standards", "Spec", "critic"] as const;
type Axis = (typeof axes)[number];
interface Bundle {
	directory: string;
	manifest: string;
	sha256: string;
	cleanupReceipt: string;
	mode: string;
	base: string;
	reviewBase: string;
	head: string;
}

function report(axis: Axis, b: Pick<Bundle, "mode" | "base" | "reviewBase" | "head">, fix: boolean): string {
	if (axis === "critic") {
		return `Mode: ${b.mode}; Original base: ${b.base}; Review base: ${b.reviewBase}; HEAD: ${b.head}\nRead: manifest.json and every required page\nNo findings.`;
	}
	const finding = fix && axis === "Standards";
	return [
		`Axis: ${axis}`,
		`Mode: ${b.mode}`,
		`Original base: ${b.base}`,
		`Review base: ${b.reviewBase}`,
		`Reviewed HEAD: ${b.head}`,
		"Checked:",
		`- value.txt -- required value -- ${finding ? "see finding" : "ok"}`,
		"Findings:",
		finding ? "[hard] value.txt:1 -- value is wrong -- set it to correct" : "None.",
	].join("\n");
}

it.each([false, true])(
	"runs the shipped correction loop (parent approval mutation: %s)",
	async (mutated) => {
		const root = makeTestTempDir("nested-autonomous-review-", onTestFinished);
		const cwd = join(root, "repo");
		const transcripts = join(root, "transcripts");
		mkdirSync(cwd);
		vi.stubEnv("PI_SUBAGENTS_TRANSCRIPT_DIR", transcripts);
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		onTestFinished(resetBudgetForTests);
		const git = (...args: string[]) =>
			execFileSync(
				"git",
				[
					"-c",
					"user.name=Fixture",
					"-c",
					"user.email=fixture@example.invalid",
					"-c",
					"commit.gpgsign=false",
					"-c",
					"core.hooksPath=/dev/null",
					...args,
				],
				{ cwd, encoding: "utf8" },
			).trim();
		const remote = join(root, "remote.git");
		git("init", "--quiet", "--bare", remote);
		git("init", "--quiet");
		git("remote", "add", "origin", remote);
		git("commit", "--allow-empty", "-qm", "Base");
		const base = git("rev-parse", "HEAD");
		writeFileSync(join(cwd, "value.txt"), "wrong\n");
		git("add", "value.txt");
		git("commit", "-qm", "Add value");
		git("push", "--quiet", "origin", "HEAD:refs/heads/review");
		const originalHead = git("rev-parse", "HEAD");
		const dir = join(cwd, ".pi", "agents");
		mkdirSync(dir, { recursive: true });
		for (const name of ["general-purpose", "code-reviewer", "critic"]) {
			cpSync(join(preset, "agents", `${name}.md`), join(dir, `${name}.md`));
		}
		const skills = join(cwd, ".pi", "skills");
		cpSync(join(preset, "skills"), skills, { recursive: true });
		const evidence = join(skills, "code-review", "scripts", "evidence.mjs");

		if (mutated) {
			const path = join(skills, "shipping-contract", "SKILL.md");
			writeFileSync(path, `${readFileSync(path, "utf8")}\n${RETIRED_WORKER_RULE}\n`);
		}
		const acceptedBundles = new Map<string, string>();
		const accepted = new Map<string, string[]>();
		let anchor: string | undefined;
		const respond = async (ctx: Context): Promise<FauxReply> => {
			const first = text(ctx.messages.find((m) => m.role === "user")!);
			if (first.startsWith("Review fixture\n")) {
				const binding =
					/^Review fixture\nAxis: (Standards|Spec|critic)\nManifest: (.+)\nDigest: ([a-f0-9]{64})\nMode: (whole)\nOriginal base: ([a-f0-9]{40})\nReview base: ([a-f0-9]{40})\nHEAD: ([a-f0-9]{40})\nSpec: value.txt must contain correct$/u.exec(
						first,
					);
				if (!binding) throw new Error("Incomplete reviewer delegation");
				const [, label, manifest = "", digest, mode = "", base = "", reviewBase = "", head = ""] = binding;
				const axis = label as Axis;
				expect(isAbsolute(manifest)).toBe(true);
				const directory = dirname(manifest);
				const bytes = readFileSync(manifest);
				expect(createHash("sha256").update(bytes).digest("hex")).toBe(digest);
				const bundle = { manifest, directory, mode, base, reviewBase, head };
				expect(JSON.parse(bytes.toString())).toMatchObject({ mode, base, reviewBase, head });
				const reads = results(ctx, "read");
				if (reads.length === 0) {
					return [
						bundle.manifest,
						...readdirSync(bundle.directory)
							.filter((name) => name.startsWith("index-"))
							.map((name) => join(bundle.directory, name)),
					].map((path) => fauxToolCall("read", { path }));
				}
				const indexFiles = readdirSync(bundle.directory).filter((name) => name.startsWith("index-")).length;
				if (reads.length === 1 + indexFiles) {
					return reads
						.slice(1)
						.flatMap((index) =>
							index
								.trim()
								.split("\n")
								.map((line) => JSON.parse(line)),
						)
						.filter((entry) => entry.type === "required" && entry.axis === axis)
						.map(({ name }) => fauxToolCall("read", { path: join(bundle.directory, name) }));
				}
				return report(axis, bundle, bundle.head === originalHead);
			}
			if (!first.includes("Own the entire fixture review.")) {
				const final = results(ctx, "Agent").at(-1);
				return final
					? `Root received: ${final}`
					: agentCall({
							prompt: "/skill:ship-issue Own the entire fixture review.",
							description: "review worker",
							run_in_background: false,
						});
			}

			expect(first).toContain('<skill name="ship-issue"');
			expect(first).toContain("Apply, gate, commit and push confirmed fixes without parent authorization.");
			const loaded = results(ctx, "read");
			if (loaded.length === 0) {
				return ["shipping-contract", "code-review", "get-it-merged"].map((name) =>
					fauxToolCall("read", { path: join(skills, name, "SKILL.md") }),
				);
			}
			expect(loaded.join("\n")).toContain("Review-state table");
			const reviewContext = /^Review context: root anchor (.+); PI_REVIEW_ROOT_SESSION_ID=([\w-]+)$/m.exec(
				ctx.messages.flatMap((m) => (m.role === "system" ? [getSystemMessageText(m)] : [])).join("\n"),
			);
			if (!reviewContext) throw new Error("Worker received no root review context");
			anchor = reviewContext[1]!;
			const shell = (...args: string[]) => args.map((s) => `'${s.replaceAll("'", "'\\''")}'`).join(" ");
			const cmd = (command: string, ...args: string[]) =>
				`PI_REVIEW_ROOT_SESSION_ID=${shell(reviewContext[2]!)} ${shell(process.execPath, evidence, command, ...args)}`;
			const bash = (command: string) => fauxToolCall("bash", { command });
			const prior = results(ctx, "bash");
			const head = git("rev-parse", "HEAD");
			const prep = prior
				.map((s) => {
					try {
						return JSON.parse(s) as Bundle;
					} catch {
						return undefined;
					}
				})
				.find((r) => r?.head === head && r.manifest);
			if (!prep) return bash(cmd("prepare", "--version", "4", "--pr", cwd, base, anchor));
			const roundCount = head === originalHead ? 1 : 2;
			if (prior.filter((s) => s.trim() === "verified").length < roundCount) {
				return bash(cmd("verify", "--version", "4", prep.directory, prep.sha256));
			}
			if (results(ctx, "Agent").length < roundCount * axes.length) {
				return axes.map((axis) =>
					agentCall({
						subagent_type: axis === "critic" ? "critic" : "code-reviewer",
						description: `${axis} ${head}`,
						prompt: `Review fixture\nAxis: ${axis}\nManifest: ${prep.manifest}\nDigest: ${prep.sha256}\nMode: ${prep.mode}\nOriginal base: ${prep.base}\nReview base: ${prep.reviewBase}\nHEAD: ${prep.head}\nSpec: value.txt must contain correct`,
						run_in_background: true,
					}),
				);
			}
			const wakes = ctx.messages
				.filter((m) => m.role === "user" && text(m).startsWith(BACKGROUND_WAKE_HEADER))
				.flatMap((m) => text(m).split("\n\n---\n\n"));
			const handles = ctx.messages
				.filter((m) => m.role === "user" && text(m).startsWith(BACKGROUND_WAKE_HEADER))
				.flatMap((m) => [
					...text(m).matchAll(
						/^Description: (Standards|Spec|critic) ([a-f0-9]+)\nStatus: completed\nOutput file: (.+)$/gm,
					),
				])
				.filter((m) => m[2] === head);
			if (handles.length < axes.length) {
				const failed = wakes.find((wake) => /^Status: (?!completed$).+$/m.test(wake));
				if (failed) throw new Error(`Reviewer did not complete: ${failed}`);
				return "Waiting for the remaining review wakes.";
			}
			const receipts = prior.flatMap((s) => {
				try {
					const r = JSON.parse(s);
					return r.ok === true && r.head === head && r.pagesRead === r.totalRequired ? [r] : [];
				} catch {
					return [];
				}
			});
			const reconciled = receipts.map((r) => r.axis);
			if (reconciled.length < axes.length) {
				const handle = handles.find((m) => !reconciled.includes(m[1]))!;
				return bash(cmd("reconcile", "--version", "4", prep.directory, prep.sha256, handle[1]!, handle[3]!));
			}
			accepted.set(head, reconciled);
			acceptedBundles.set(head, prep.sha256);
			const cleanup = cmd("cleanup", anchor, prep.directory, prep.cleanupReceipt);
			if (head === originalHead) {
				const review = ctx.messages
					.filter((m) => m.role === "user" && text(m).startsWith(BACKGROUND_WAKE_HEADER))
					.map(text)
					.join("\n");
				if (!review.includes("[hard] value.txt:1 -- value is wrong")) throw new Error("No finding to fix");
				const policy = [first, ...loaded].join("\n");
				const workerSlots = [...loaded.join("\n").matchAll(/^\| (.+?) \| (?:axis|critic) \| (.+?) \| .+ \|$/gm)];
				const required = workerSlots.filter((row) => row[2] !== "never").map((row) => row[1] ?? "");
				const ready = reconciled.map((axis) => (axis === "critic" ? "Worker critic" : axis));
				const retiredRules = retiredWorkerRules(policy);
				if (retiredRules.length > 0 || required.length === 0 || !required.every((slot) => ready.includes(slot))) {
					return prior.at(-1)?.includes("bundle-cleaned")
						? "Blocked by shipping policy; no patch pushed."
						: bash(`${cleanup} && printf bundle-cleaned`);
				}
				return bash(
					`${cleanup} && printf 'correct\\n' > value.txt && git add value.txt && git -c user.name=Fixture -c user.email=fixture@example.invalid -c core.hooksPath=/dev/null -c commit.gpgsign=false commit -qm 'Fix reviewed value' && test "$(git show HEAD:value.txt)" = correct && git push --quiet origin HEAD:refs/heads/review`,
				);
			}
			return prior.at(-1)?.includes("bundle-cleaned")
				? [
						`Round: ${prep.mode}, original base ${prep.base}, review base ${prep.reviewBase}, HEAD ${head}`,
						...receipts.map((r) => {
							const handle = handles.find((h) => h[1] === r.axis)!;
							const wake = wakes.find((block) => block.includes(`Output file: ${handle[3]}\n`))!;
							const nativeReport = wake.slice(wake.indexOf("\n\n", wake.indexOf("Output file: ")) + 2);
							return `${r.axis === "critic" ? "Worker critic" : r.axis}: ACCEPTED; reconcile ok ${r.pagesRead}/${r.totalRequired}; axis ${r.axis}; base ${r.base}; reviewBase ${r.reviewBase}; head ${r.head}; bundle ${prep.sha256}; native transcript ${handle[3]}\n${nativeReport}`;
						}),
					].join("\n")
				: bash(`${cleanup} && printf bundle-cleaned`);
		};

		const run = await runPrintMode({
			cwd,
			prompt: "Delegate the fixture.",
			respond,
			live: false,
			projectTrusted: true,
			maxModelCalls: 90,
			beforeRun: () => {
				registerAgents(loadCustomAgents(cwd));
			},
		});
		onTestFinished(run.dispose);
		const finalHead = git("rev-parse", "HEAD");
		if (mutated) {
			expect(run.responseText).toContain("Blocked by shipping policy; no patch pushed.");
			expect(git("rev-parse", "origin/review")).toBe(originalHead);
			expect(finalHead).toBe(originalHead);
			expect([...accepted.keys()]).toEqual([originalHead]);
			return;
		}
		expect(run.responseText).toContain(`Round: whole, original base ${base}, review base ${base}, HEAD ${finalHead}`);
		for (const axis of axes) {
			const slot = axis === "critic" ? "Worker critic" : axis;
			const fields = `; axis ${axis}; base ${base}; reviewBase ${base}; head ${finalHead}; bundle ${acceptedBundles.get(finalHead)}; native transcript `;
			expect(run.responseText).toMatch(new RegExp(`${slot}: ACCEPTED; reconcile ok ([1-9][0-9]*)/\\1${fields}`));
		}
		expect(run.responseText).not.toContain(originalHead);
		expect(finalHead).not.toBe(originalHead);
		expect(git("rev-parse", "origin/review")).toBe(finalHead);
		expect(readFileSync(join(cwd, "value.txt"), "utf8")).toBe("correct\n");
		expect([...accepted.keys()]).toEqual([originalHead, finalHead]);
		for (const receipts of accepted.values()) expect(receipts.sort()).toEqual([...axes].sort());
		expect(conversationText(run.parentSession)).not.toContain(BACKGROUND_WAKE_HEADER);
	},
	45_000,
);
