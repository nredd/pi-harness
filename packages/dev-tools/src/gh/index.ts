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
import { bound, failed, orFailure, type RunResult, timeoutMs, toolResult } from "../core/index.ts";
import { assertHost, normalHost, resolveHost } from "./host.ts";
import {
	apiArgs,
	assertApiPath,
	assertFilter,
	assertGetMethod,
	assertRepo,
	exhaustedRateLimitNote,
	type GhRunOptions,
	ghFailure,
	isChecksResult,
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
const Repo = Type.Optional(
	Type.String({
		description: "[HOST/]OWNER/REPO. Default: the repo of `cwd`. Without HOST: the host of `cwd`, else gh's default.",
	}),
);
const Timeout = Type.Optional(
	Type.Integer({ minimum: 1, maximum: 300, description: `Seconds. Default ${DEFAULT_TIMEOUT_S}.` }),
);
const Num = (what: string) => Type.Integer({ minimum: 1, description: what });
const Limit = Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_LIMIT, description: `Default ${DEFAULT_LIMIT}.` }));
const State = (...extra: string[]) =>
	Type.Optional(
		Type.Union(
			["open", "closed", ...extra, "all"].map((v) => Type.Literal(v)),
			{ description: "Default open." },
		),
	);

const Output = orFailure(
	Type.Object({ output: Type.String(), truncated: Type.Boolean(), fullOutputPath: Type.Optional(Type.String()) }),
);

/** Test seams: the gh and ssh binaries. */
export interface GhToolOptions {
	ghBin?: string;
	sshBin?: string;
}

type Common = { cwd?: string; repo?: string; timeout_s?: number };

interface GhInvocation {
	what: string;
	args: string[];
	/** Non-zero exits that are results, not failures (`gh pr checks` exits 8 while checks are pending). */
	accepts?: (r: RunResult) => boolean;
	/** The host `args` name. Without one, `gh` picks. */
	host?: string;
}

/** The host `gh` picked for a call that named none, to ask it for its limit: `{}` is its default host. */
async function ghPicked(repo: string | undefined, opts: GhRunOptions): Promise<{ host?: string } | undefined> {
	// `repo` without a host is left for calls outside a checkout; `GH_HOST` is where `gh` then looks.
	if (repo !== undefined) return {};
	// `GH_REPO` replaces the remotes and may name a host of its own.
	if (process.env.GH_REPO) return undefined;
	if (process.env.GH_HOST) return {};
	const resolved = await resolveHost(opts);
	return "host" in resolved ? resolved : undefined;
}

/**
 * `repo` as `--repo` takes it, with the host it goes to. Without a host in `repo` that is the host of `cwd`'s
 * remotes; only where no remote points anywhere is it left to `gh`'s default.
 */
async function repoTarget(repo: string, opts: GhRunOptions): Promise<{ repo: string; host?: string } | string> {
	const parts = repo.split("/");
	if (parts.length === 3) parts[0] = normalHost(parts[0] as string);
	const named = parts.join("/");
	const problem = assertRepo(named);
	if (problem) return problem;
	if (parts.length === 3) return { repo: named, host: parts[0] };
	const resolved = await resolveHost(opts, `repos/${named}`);
	if ("host" in resolved) return { repo: `${resolved.host}/${named}`, host: resolved.host };
	if ("stopped" in resolved) return resolved.stopped;
	if (resolved.remoteless) return { repo: named };
	return `no host for \`repo\`: ${resolved.why}. Pass it as HOST/OWNER/REPO`;
}

/** The reset hint for a 403/429, from the host the failed call went to. */
async function limitNote(
	state: "rate limited" | "forbidden",
	host: string | undefined,
	repo: string | undefined,
	opts: GhRunOptions,
): Promise<string | undefined> {
	const target = host === undefined ? await ghPicked(repo, opts) : { host };
	// A 403 may be permissions or SAML, not the limit: add the reset only when a resource is exhausted.
	if (state === "forbidden") return target && exhaustedRateLimitNote(opts, target.host);
	return target ? rateLimitNote(opts, target.host) : "rate limit: reset unknown; do not retry";
}

export function registerGhTools(pi: ExtensionAPI, options: GhToolOptions = {}): void {
	/** Run one invocation: gh, fixed-text failure, rate-limit hint, redacted and bounded output. */
	async function exec(spec: GhInvocation, params: Common, signal: AbortSignal | undefined, ctxCwd: string) {
		const opts: GhRunOptions = {
			cwd: params.cwd ?? ctxCwd,
			signal,
			timeoutMs: timeoutMs(params, DEFAULT_TIMEOUT_S),
			ghBin: options.ghBin,
			sshBin: options.sshBin,
		};
		let { args, host } = spec;
		if (params.repo !== undefined) {
			const target = await repoTarget(params.repo, opts);
			if (typeof target === "string") return failed(`${spec.what}: ${target}`);
			args = [...args, `--repo=${target.repo}`];
			host = target.host;
		}
		const r = await runGh(args, opts).catch((e: Error) => e);
		if (r instanceof Error) return failed(`${spec.what}: ${r.message}`);
		const failure = ghFailure(r, spec.what, { accepts: spec.accepts, bin: options.ghBin, cwd: opts.cwd });
		if (failure) {
			const note =
				failure.state === "rate limited" || failure.state === "forbidden"
					? await limitNote(failure.state, host, params.repo, opts)
					: undefined;
			return failed(note ? `${failure.message}\n${note}` : failure.message);
		}
		const text = redactTokens(r.stdout).trimEnd() || "(no output)";
		const body = await bound(text, { label: spec.what.replace(/ /g, "-"), alreadyDropped: r.stdoutDropped });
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

	const filters = (p: Pick<ListParams, "label" | "search" | "author" | "base">): string | { flags: string[] } => {
		const flags: string[] = [];
		for (const [flag, value] of [
			["label", p.label],
			["search", p.search],
			["author", p.author],
			["base", p.base],
		] as const) {
			if (value === undefined) continue;
			const problem = assertFilter(value, flag);
			if (problem) return problem;
			flags.push(`--${flag}=${value}`);
		}
		return { flags };
	};

	interface ListParams extends Common {
		state?: string;
		label?: string;
		author?: string;
		search?: string;
		base?: string;
		limit?: number;
	}

	/** `gh issue list` and `gh pr list`: one builder, they differ in fields, states and the `base` filter. */
	function registerList(kind: {
		noun: "issue" | "pr";
		fields: string;
		description: string;
		states: string[];
		base: boolean;
	}) {
		const what = `gh ${kind.noun} list`;
		pi.registerTool({
			name: `gh_${kind.noun}_list`,
			label: what,
			description: kind.description,
			promptSnippet: `List GitHub ${kind.noun === "pr" ? "PRs" : "issues"} (read-only \`gh\`)`,
			annotations: READ_ONLY,
			parameters: Type.Object({
				state: State(...kind.states),
				label: Type.Optional(Type.String()),
				author: Type.Optional(Type.String()),
				search: Type.Optional(Type.String({ description: "GitHub search syntax." })),
				...(kind.base ? { base: Type.Optional(Type.String({ description: "Base branch." })) } : {}),
				limit: Limit,
				cwd: Cwd,
				repo: Repo,
				timeout_s: Timeout,
			}),
			outputSchema: Output,
			async execute(_id, params, signal, _u, ctx) {
				const p = params as ListParams;
				const f = filters(p);
				if (typeof f === "string") return failed(f);
				const args = [
					kind.noun,
					"list",
					`--json=${kind.fields}`,
					`--state=${p.state ?? "open"}`,
					`--limit=${p.limit ?? DEFAULT_LIMIT}`,
					...f.flags,
				];
				return exec({ what, args }, p, signal, ctx.cwd);
			},
		});
	}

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
					args: ["issue", "view", String(p.number), `--json=${ISSUE_FIELDS}${p.comments ? ",comments" : ""}`],
				},
				p,
				signal,
				ctx.cwd,
			),
	});

	const PR_FIELDS =
		"number,title,state,body,labels,author,assignees,baseRefName,headRefName,headRefOid,isDraft,mergeable,reviewDecision,createdAt,updatedAt,mergedAt,url";
	pi.registerTool({
		name: "gh_pr_view",
		label: "gh pr view",
		description:
			"One pull request as JSON: title, state, body, base/head, review decision. Optional `comments`, `reviews`, `files` add those fields. Read-only.",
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
					args: ["pr", "view", String(p.number), `--json=${[PR_FIELDS, ...extra].join(",")}`],
				},
				p,
				signal,
				ctx.cwd,
			);
		},
	});

	registerList({
		noun: "issue",
		fields: "number,title,state,labels,author,updatedAt,url",
		description: `GitHub issues as JSON (number, title, state, labels, author, updatedAt, url). Max ${MAX_LIMIT}. Read-only.`,
		states: [],
		base: false,
	});
	registerList({
		noun: "pr",
		fields: "number,title,state,isDraft,headRefName,baseRefName,author,labels,updatedAt,url",
		description: `GitHub pull requests as JSON (number, title, state, isDraft, head/base, author, updatedAt, url). Max ${MAX_LIMIT}. Read-only.`,
		states: ["merged"],
		base: true,
	});

	pi.registerTool({
		name: "gh_pr_diff",
		label: "gh pr diff",
		description:
			"A pull request's unified diff, or with `files_only` just the changed file names. Capped; the full text spills to a temp file.",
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
					args: ["pr", "checks", String(p.number), "--json=name,state,bucket,workflow,link,startedAt,completedAt"],
					// 8 = checks pending, 1 with the check JSON = a check failed; both are results.
					accepts: isChecksResult,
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
			return exec({ what: "gh run view", args }, p, signal, ctx.cwd);
		},
	});

	pi.registerTool({
		name: "gh_api",
		label: "gh api",
		description:
			"GET one GitHub REST endpoint, e.g. `repos/OWNER/REPO/pulls/1/comments?per_page=50` or `rate_limit`, from `host`, else the host of the git remote of `cwd` (refused without either). GET only: any other method, absolute URLs, `..` and graphql are refused. One page, no pagination. Prefer the typed gh_* tools; they spare the shared REST limit.",
		promptSnippet: "GET a GitHub REST path (read-only `gh api`; refuses non-GET)",
		annotations: READ_ONLY,
		parameters: Type.Object({
			path: Type.String({ description: "REST path with optional query string, no host." }),
			method: Type.Optional(Type.String({ description: "Only GET is accepted; anything else is refused." })),
			host: Type.Optional(Type.String({ description: "GitHub host, e.g. `github.com`. Default: that of `cwd`." })),
			cwd: Type.Optional(
				Type.String({ description: "Git checkout whose remote's host gets the request. Default: the session cwd." }),
			),
			timeout_s: Timeout,
		}),
		outputSchema: Output,
		async execute(_id, p, signal, _u, ctx) {
			const refusal = assertGetMethod(p.method) ?? assertApiPath(p.path);
			if (refusal) return failed(`gh api: ${refusal}`);
			const at = { cwd: p.cwd ?? ctx.cwd, signal, timeoutMs: timeoutMs(p, DEFAULT_TIMEOUT_S), sshBin: options.sshBin };
			const named = p.host === undefined ? undefined : normalHost(p.host);
			const problem = named === undefined ? undefined : assertHost(named);
			if (problem) return failed(`gh api: ${problem}`);
			const target = named === undefined ? await resolveHost(at, p.path) : { host: named };
			if ("stopped" in target) return failed(`gh api: ${target.stopped}`);
			if ("why" in target) {
				return failed(
					`gh api: no host to send this to: ${target.why}. Pass \`host\`, or \`cwd\` as a checkout with a remote on the host you mean`,
				);
			}
			const args = apiArgs(p.path, target.host);
			return exec(
				{ what: "gh api", args, host: target.host },
				{ cwd: at.cwd, timeout_s: p.timeout_s },
				signal,
				ctx.cwd,
			);
		},
	});
}
