/**
 * GitHub read tools over the user's own `gh`: issue and PR view/list (with comments), PR diff and
 * files, checks, run view and a GET-only `gh api`.
 *
 * All are annotated read-only so Plan mode admits them, and none can mutate: argv comes from fixed
 * read subcommands and is re-checked by `gh()` against an allowlist (see `run.ts`). The view tools use
 * `--json`, which `gh` answers with one GraphQL query each, so the shared REST core limit is spared.
 * No call retries or polls; a 403/429 reports the `gh api rate_limit` reset instead.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { bound, failed, orFailure, timeoutMs, toolResult } from "../core/index.ts";
import {
	apiArgs,
	assertApiPath,
	assertFilter,
	assertGetMethod,
	assertRepo,
	type GhRunOptions,
	ghFailure,
	ghState,
	rateLimitNote,
	redactTokens,
	gh as runGh,
} from "./run.ts";

/** Read-only for Plan mode; `openWorldHint` because it reaches the network. */
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

const DEFAULT_TIMEOUT_S = 60;
const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;

const Cwd = Type.Optional(
	Type.String({ description: "Directory whose git remote names the repo. Default: the session cwd." }),
);
const Repo = Type.Optional(Type.String({ description: "OWNER/REPO. Default: the repo of `cwd`." }));
const Timeout = Type.Optional(
	Type.Integer({ minimum: 1, maximum: 300, description: `Seconds. Default ${DEFAULT_TIMEOUT_S}.` }),
);
const Num = (what: string) => Type.Integer({ minimum: 1, description: what });
const Limit = Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_LIMIT, description: `Default ${DEFAULT_LIMIT}.` }));
const State = Type.Optional(
	Type.Union([Type.Literal("open"), Type.Literal("closed"), Type.Literal("all")], { description: "Default open." }),
);

const Output = orFailure(
	Type.Object({ output: Type.String(), truncated: Type.Boolean(), fullOutputPath: Type.Optional(Type.String()) }),
);

/** Test seam: the gh binary. */
export interface GhToolOptions {
	ghBin?: string;
}

type Common = { cwd?: string; repo?: string; timeout_s?: number };

interface Spec {
	what: string;
	args: string[];
	label: string;
	/** Non-zero exits that are results, not failures (`gh pr checks` exits 8 while checks are pending). */
	okCodes?: number[];
}

export function registerGhTools(pi: ExtensionAPI, options: GhToolOptions = {}): void {
	/** Run one spec: gh, fixed-text failure, rate-limit hint, redacted and bounded output. */
	async function exec(spec: Spec, params: Common, signal: AbortSignal | undefined, ctxCwd: string) {
		if (params.repo !== undefined) {
			const problem = assertRepo(params.repo);
			if (problem) return failed(problem);
		}
		const args = params.repo ? [...spec.args, `--repo=${params.repo}`] : spec.args;
		const opts: GhRunOptions = {
			cwd: params.cwd ?? ctxCwd,
			signal,
			timeoutMs: timeoutMs(params, DEFAULT_TIMEOUT_S),
			ghBin: options.ghBin,
		};
		const r = await runGh(args, opts);
		const failure = ghFailure(r, spec.what, spec.okCodes);
		if (failure) {
			const state = ghState(r);
			const note =
				state === "rate limited" || state === "forbidden" ? `\n${await rateLimitNote({ ...opts, signal })}` : "";
			return failed(`${failure}${note}`);
		}
		const text = redactTokens(r.stdout).trimEnd() || "(no output)";
		const body = await bound(text, { label: spec.label, alreadyDropped: r.stdoutDropped });
		return toolResult({
			text: body.text,
			structured: {
				output: body.text,
				truncated: body.truncated || r.stdoutDropped > 0,
				fullOutputPath: body.fullOutputPath,
			},
			details: { fullOutputPath: body.fullOutputPath },
		});
	}

	const filters = (p: { label?: string; search?: string; author?: string }): string | { flags: string[] } => {
		const flags: string[] = [];
		for (const [flag, value] of [
			["label", p.label],
			["search", p.search],
			["author", p.author],
		] as const) {
			if (value === undefined) continue;
			const problem = assertFilter(value, flag);
			if (problem) return problem;
			flags.push(`--${flag}=${value}`);
		}
		return { flags };
	};

	const ISSUE_FIELDS = "number,title,state,body,labels,author,assignees,milestone,createdAt,updatedAt,closedAt,url";
	pi.registerTool({
		name: "gh_issue_view",
		label: "gh issue view",
		description:
			"One GitHub issue as JSON: title, state, body, labels, author. `comments: true` adds all comments. Read-only.",
		promptSnippet: "Read a GitHub issue and its comments (read-only `gh`)",
		annotations: READ_ONLY,
		parameters: Type.Object({
			number: Num("Issue number."),
			comments: Type.Optional(Type.Boolean({ description: "Include every comment." })),
			cwd: Cwd,
			repo: Repo,
			timeout_s: Timeout,
		}),
		outputSchema: Output,
		execute: (_id, p, signal, _u, ctx) =>
			exec(
				{
					what: "gh issue view",
					label: "gh-issue-view",
					args: ["issue", "view", String(p.number), `--json=${ISSUE_FIELDS}${p.comments ? ",comments" : ""}`],
				},
				p,
				signal,
				ctx.cwd,
			),
	});

	pi.registerTool({
		name: "gh_issue_list",
		label: "gh issue list",
		description: `GitHub issues as JSON (number, title, state, labels, author, updatedAt, url). Max ${MAX_LIMIT}. Read-only.`,
		promptSnippet: "List GitHub issues (read-only `gh`)",
		annotations: READ_ONLY,
		parameters: Type.Object({
			state: State,
			label: Type.Optional(Type.String()),
			author: Type.Optional(Type.String()),
			search: Type.Optional(Type.String({ description: "GitHub search syntax." })),
			limit: Limit,
			cwd: Cwd,
			repo: Repo,
			timeout_s: Timeout,
		}),
		outputSchema: Output,
		async execute(_id, p, signal, _u, ctx) {
			const f = filters(p);
			if (typeof f === "string") return failed(f);
			return exec(
				{
					what: "gh issue list",
					label: "gh-issue-list",
					args: [
						"issue",
						"list",
						"--json=number,title,state,labels,author,updatedAt,url",
						`--state=${p.state ?? "open"}`,
						`--limit=${p.limit ?? DEFAULT_LIMIT}`,
						...f.flags,
					],
				},
				p,
				signal,
				ctx.cwd,
			);
		},
	});

	const PR_FIELDS =
		"number,title,state,body,labels,author,assignees,baseRefName,headRefName,headRefOid,isDraft,mergeable,reviewDecision,createdAt,updatedAt,mergedAt,url";
	pi.registerTool({
		name: "gh_pr_view",
		label: "gh pr view",
		description:
			"One pull request as JSON: title, state, body, base/head, review decision. Optional `comments`, `reviews`, `files` add those fields. Read-only; use the pinned evidence bundle, not this, for the diff under review.",
		promptSnippet: "Read a GitHub PR, comments, reviews, files (read-only `gh`)",
		annotations: READ_ONLY,
		parameters: Type.Object({
			number: Num("PR number."),
			comments: Type.Optional(Type.Boolean({ description: "Include conversation comments." })),
			reviews: Type.Optional(Type.Boolean({ description: "Include reviews." })),
			files: Type.Optional(Type.Boolean({ description: "Include changed files with additions and deletions." })),
			cwd: Cwd,
			repo: Repo,
			timeout_s: Timeout,
		}),
		outputSchema: Output,
		execute(_id, p, signal, _u, ctx) {
			const extra = [p.comments ? "comments" : "", p.reviews ? "reviews" : "", p.files ? "files" : ""].filter(Boolean);
			return exec(
				{
					what: "gh pr view",
					label: "gh-pr-view",
					args: ["pr", "view", String(p.number), `--json=${[PR_FIELDS, ...extra].join(",")}`],
				},
				p,
				signal,
				ctx.cwd,
			);
		},
	});

	pi.registerTool({
		name: "gh_pr_list",
		label: "gh pr list",
		description: `GitHub pull requests as JSON (number, title, state, isDraft, head/base, author, updatedAt, url). Max ${MAX_LIMIT}. Read-only.`,
		promptSnippet: "List GitHub PRs (read-only `gh`)",
		annotations: READ_ONLY,
		parameters: Type.Object({
			state: Type.Optional(
				Type.Union([Type.Literal("open"), Type.Literal("closed"), Type.Literal("merged"), Type.Literal("all")], {
					description: "Default open.",
				}),
			),
			label: Type.Optional(Type.String()),
			author: Type.Optional(Type.String()),
			search: Type.Optional(Type.String({ description: "GitHub search syntax." })),
			base: Type.Optional(Type.String({ description: "Base branch." })),
			limit: Limit,
			cwd: Cwd,
			repo: Repo,
			timeout_s: Timeout,
		}),
		outputSchema: Output,
		async execute(_id, p, signal, _u, ctx) {
			const f = filters(p);
			if (typeof f === "string") return failed(f);
			if (p.base !== undefined) {
				const problem = assertFilter(p.base, "base");
				if (problem) return failed(problem);
				f.flags.push(`--base=${p.base}`);
			}
			return exec(
				{
					what: "gh pr list",
					label: "gh-pr-list",
					args: [
						"pr",
						"list",
						"--json=number,title,state,isDraft,headRefName,baseRefName,author,labels,updatedAt,url",
						`--state=${p.state ?? "open"}`,
						`--limit=${p.limit ?? DEFAULT_LIMIT}`,
						...f.flags,
					],
				},
				p,
				signal,
				ctx.cwd,
			);
		},
	});

	pi.registerTool({
		name: "gh_pr_diff",
		label: "gh pr diff",
		description:
			"A pull request's unified diff, or with `files_only` just the changed file names. Capped; the full text spills to a temp file. Reviewers keep the pinned evidence bundle as the source for the diff under review.",
		promptSnippet: "Show a GitHub PR diff or changed files (read-only `gh`)",
		annotations: READ_ONLY,
		parameters: Type.Object({
			number: Num("PR number."),
			files_only: Type.Optional(Type.Boolean({ description: "Only the changed file names." })),
			cwd: Cwd,
			repo: Repo,
			timeout_s: Timeout,
		}),
		outputSchema: Output,
		execute: (_id, p, signal, _u, ctx) =>
			exec(
				{
					what: "gh pr diff",
					label: "gh-pr-diff",
					args: ["pr", "diff", String(p.number), "--color=never", ...(p.files_only ? ["--name-only"] : [])],
				},
				p,
				signal,
				ctx.cwd,
			),
	});

	pi.registerTool({
		name: "gh_pr_checks",
		label: "gh pr checks",
		description:
			"Check state of a pull request as JSON (name, state, bucket, workflow, link, started/completed). One call, no watching: pending or failing checks are results, not errors.",
		promptSnippet: "Read a GitHub PR's checks once (read-only `gh`; never poll)",
		annotations: READ_ONLY,
		parameters: Type.Object({ number: Num("PR number."), cwd: Cwd, repo: Repo, timeout_s: Timeout }),
		outputSchema: Output,
		execute: (_id, p, signal, _u, ctx) =>
			exec(
				{
					what: "gh pr checks",
					label: "gh-pr-checks",
					args: ["pr", "checks", String(p.number), "--json=name,state,bucket,workflow,link,startedAt,completedAt"],
					// 1 = a check failed, 8 = checks pending; both still carry the JSON.
					okCodes: [1, 8],
				},
				p,
				signal,
				ctx.cwd,
			),
	});

	pi.registerTool({
		name: "gh_run_view",
		label: "gh run view",
		description:
			"One Actions run as JSON (status, conclusion, workflow, head sha, jobs with steps), or with `log_failed` the log of its failed steps (capped). Read once; never poll.",
		promptSnippet: "Read a GitHub Actions run once (read-only `gh`; never poll)",
		annotations: READ_ONLY,
		parameters: Type.Object({
			run_id: Num("Run id."),
			job: Type.Optional(Num("Limit to this job id.")),
			log_failed: Type.Optional(Type.Boolean({ description: "Failed-step log text instead of the JSON." })),
			cwd: Cwd,
			repo: Repo,
			timeout_s: Timeout,
		}),
		outputSchema: Output,
		execute(_id, p, signal, _u, ctx) {
			const args = ["run", "view", String(p.run_id)];
			if (p.job !== undefined) args.push(`--job=${p.job}`);
			if (p.log_failed) args.push("--log-failed");
			else
				args.push(
					"--json=databaseId,status,conclusion,workflowName,displayTitle,headSha,headBranch,event,url,createdAt,updatedAt,jobs",
				);
			return exec({ what: "gh run view", label: "gh-run-view", args }, p, signal, ctx.cwd);
		},
	});

	pi.registerTool({
		name: "gh_api",
		label: "gh api",
		description:
			"GET one GitHub REST endpoint, e.g. `repos/OWNER/REPO/pulls/1/comments?per_page=50` or `rate_limit`. GET only: any other method, absolute URLs, `..` and graphql are refused. One page, no pagination. Prefer the typed gh_* tools; they spare the shared REST limit.",
		promptSnippet: "GET a GitHub REST path (read-only `gh api`; refuses non-GET)",
		annotations: READ_ONLY,
		parameters: Type.Object({
			path: Type.String({ description: "REST path with optional query string, no host." }),
			method: Type.Optional(Type.String({ description: "Only GET is accepted; anything else is refused." })),
			cwd: Cwd,
			timeout_s: Timeout,
		}),
		outputSchema: Output,
		async execute(_id, p, signal, _u, ctx) {
			const refusal = assertGetMethod(p.method) ?? assertApiPath(p.path);
			if (refusal) return failed(`gh api: ${refusal}`);
			return exec({ what: "gh api", label: "gh-api", args: apiArgs(p.path) }, p, signal, ctx.cwd);
		},
	});
}
