import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";

interface GhReply {
	stdout?: string;
	stderr?: string;
	error?: { message: string; code?: unknown };
	/** Delivered as the callback error verbatim, e.g. a non-Error value. */
	raw?: unknown;
}
type GhHandler = (args: string[]) => GhReply | undefined;

const gh = vi.hoisted(() => ({ handler: null as null | ((args: string[]) => unknown), calls: [] as string[][] }));

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return {
		...actual,
		execFile: (
			command: string,
			args: string[],
			_options: unknown,
			callback: (err: unknown, stdout: string, stderr: string) => void,
		) => {
			if (command !== "gh") throw new Error(`unexpected command ${command}`);
			gh.calls.push(args);
			const reply = (gh.handler?.(args) ?? { error: { message: "no handler" } }) as GhReply;
			const err =
				"raw" in reply
					? reply.raw
					: reply.error
						? Object.assign(new Error(reply.error.message), { code: reply.error.code })
						: null;
			queueMicrotask(() => callback(err, reply.stdout ?? "", reply.stderr ?? ""));
			return {} as never;
		},
	};
});

vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "140.82.112.6", family: 4 }] }));

type Mod = typeof import("../src/github-issue-pr.ts");
const lookup = async () => [{ address: "140.82.112.6", family: 4 }];
const FAIL: GhReply = { error: { message: "boom", code: 1 } };

async function load(handler: GhHandler | null, config?: unknown): Promise<Mod> {
	withConfig(config);
	gh.handler = handler;
	gh.calls = [];
	return freshImport<Mod>("github-issue-pr.ts");
}

/** A gh that answers `--version`, `pr|issue view` and `api` calls from the supplied pieces. */
function ghWith(parts: { view?: GhReply | ((args: string[]) => GhReply); api?: (path: string) => GhReply }): GhHandler {
	return (args) => {
		if (args[0] === "--version") return { stdout: "gh 2" };
		if (args[1] === "view") return typeof parts.view === "function" ? parts.view(args) : (parts.view ?? FAIL);
		if (args[0] === "api") return parts.api ? parts.api(args[1]) : FAIL;
		return FAIL;
	};
}

const view = (extra: Record<string, unknown> = {}): GhReply => ({
	stdout: JSON.stringify({ title: "T", number: 7, state: "OPEN", author: { login: "al" }, body: "body", ...extra }),
});
const PR = "https://github.com/owner/repo/pull/7";
const ISSUE = "https://github.com/owner/repo/issues/12";
const items = (n: number, start = 1) =>
	Array.from({ length: n }, (_, i) => ({ id: start + i, user: { login: "u" }, body: `c${start + i}`, path: "a.ts" }));

test("config: absent, malformed, wrong shape and disabled", async () => {
	let mod = await load(null);
	assert.equal(await mod.extractGitHubIssuePr("https://example.com/x"), null);
	assert.equal(await mod.extractGitHubIssuePr("not a url"), null);

	mod = await load(null, "{ not json");
	await assert.rejects(mod.extractGitHubIssuePr(PR), /Failed to parse/);

	mod = await load(null, { githubPrIssue: [] });
	await assert.rejects(mod.extractGitHubIssuePr(PR), /must be an object/);
	mod = await load(null, { githubPrIssue: null });
	await assert.rejects(mod.extractGitHubIssuePr(PR), /must be an object/);

	mod = await load(null, { githubPrIssue: { enabled: false } });
	assert.equal(await mod.extractGitHubIssuePr(PR), null);

	// Non-object root and non-boolean `enabled` keep the default (enabled).
	mod = await load(ghWith({ view: view() }), []);
	assert.equal((await mod.extractGitHubIssuePr(PR))?.error, null);
	mod = await load(ghWith({ view: view() }), { githubPrIssue: { enabled: "no" } });
	assert.equal((await mod.extractGitHubIssuePr(PR))?.error, null);
	mod = await load(ghWith({ view: view() }), { other: 1 });
	assert.equal((await mod.extractGitHubIssuePr(PR))?.error, null);
	// A cached config is reused.
	assert.equal((await mod.extractGitHubIssuePr(PR))?.error, null);
});

test("an already aborted signal short-circuits", async () => {
	const mod = await load(ghWith({ view: view() }));
	const controller = new AbortController();
	controller.abort();
	assert.equal((await mod.extractGitHubIssuePr(PR, controller.signal))?.error, "Aborted");
});

test("abort during each gh stage is reported", async () => {
	for (const stage of ["--version", "view", "api"]) {
		const controller = new AbortController();
		const mod = await load((args) => {
			const name = args[0] === "--version" ? "--version" : args[1] === "view" ? "view" : "api";
			if (name === stage) controller.abort();
			return ghWith({ view: view(), api: () => ({ stdout: "[]" }) })(args);
		});
		const result = await mod.extractGitHubIssuePr(PR, controller.signal);
		assert.equal(result?.error, "Aborted", stage);
	}
});

test("gh view retries with core fields on unknown JSON fields and flags unavailable references", async () => {
	let attempts = 0;
	const mod = await load(
		ghWith({
			view: () => {
				attempts += 1;
				return attempts === 1 ? { error: { message: "x" }, stderr: "Unknown JSON field: statusCheckRollup" } : view();
			},
			api: () => ({ stdout: "[]" }),
		}),
	);
	const result = await mod.extractGitHubIssuePr(PR, new AbortController().signal);
	assert.equal(attempts, 2);
	assert.match(result?.content ?? "", /retried with the core field set/);
	assert.match(result?.content ?? "", /Unavailable in this GitHub fetch path; use gh for linked references/);
});

test("gh view failures fall through to REST: bad exit, bad JSON, non-object JSON, retry failure", async () => {
	for (const reply of [FAIL, { stdout: "nope" }, { stdout: "[]" }, { stdout: "null" }]) {
		const mod = await load(ghWith({ view: reply }));
		const calls = stubFetch(json({}, 404));
		assert.equal(await mod.extractGitHubIssuePr(ISSUE, undefined, { lookup }), null);
		assert.ok(calls.length > 0);
	}
	const mod = await load(ghWith({ view: { error: { message: "x" }, stderr: "unknown field" } }));
	stubFetch(json({}, 404));
	assert.equal(await mod.extractGitHubIssuePr(ISSUE, undefined, { lookup }), null);
});

test("review threads: paging, bounds, non-array pages and failures", async () => {
	// Three full pages mark the thread list as bounded.
	let mod = await load(
		ghWith({
			view: view(),
			api: (path) => {
				const page = Number(/page=(\d)/.exec(path)?.[1]);
				return { stdout: JSON.stringify([...items(100, page * 1000), null, "x", []]) };
			},
		}),
	);
	let result = await mod.extractGitHubIssuePr(PR, undefined, { lookup });
	assert.match(result?.content ?? "", /review threads: at least 300/);
	assert.equal(gh.calls.filter((c) => c[0] === "api").length, 3);

	// A non-array page ends paging quietly; empty list renders as 0.
	mod = await load(ghWith({ view: view(), api: () => ({ stdout: "{}" }) }));
	result = await mod.extractGitHubIssuePr(PR, undefined, { lookup });
	assert.match(result?.content ?? "", /review threads: 0/);

	// A failing first page with no comments is unavailable.
	mod = await load(ghWith({ view: view(), api: () => FAIL }));
	result = await mod.extractGitHubIssuePr(PR, undefined, { lookup });
	assert.match(result?.content ?? "", /review threads: unavailable/);
	assert.match(result?.content ?? "", /Unavailable in this GitHub fetch path; use gh for review thread comments/);

	// Bad JSON on a later page after real comments: bounded, not unavailable.
	mod = await load(
		ghWith({
			view: view(),
			api: (path) => (path.includes("&page=1") ? { stdout: JSON.stringify(items(100)) } : { stdout: "garbage" }),
		}),
	);
	result = await mod.extractGitHubIssuePr(PR, undefined, { lookup });
	assert.match(result?.content ?? "", /review threads: at least 100/);
});

test("issue URLs never page review threads", async () => {
	const mod = await load(ghWith({ view: view({ assignees: [{ login: "bo" }] }) }));
	const result = await mod.extractGitHubIssuePr(ISSUE, undefined, { lookup });
	assert.ok(!gh.calls.some((c) => c[0] === "api"));
	assert.match(result?.content ?? "", /assignees: bo/);
});

test("anchored review comment: found on a page, fetched directly, foreign, unparsable, failed", async () => {
	const anchor = `${PR}#discussion_r555`;
	const own = {
		id: 555,
		pull_request_url: "https://api.github.com/repos/Owner/Repo/pulls/7",
		user: { login: "rev" },
		body: "anchored body",
		path: "f.ts",
		line: 3,
	};
	const direct = (reply: GhReply) =>
		ghWith({
			view: view(),
			api: (path) => (path.includes("/pulls/comments/555") ? reply : { stdout: JSON.stringify(items(2)) }),
		});

	let mod = await load(direct({ stdout: JSON.stringify(own) }));
	let result = await mod.extractGitHubIssuePr(anchor, undefined, { lookup });
	assert.match(result?.content ?? "", /anchored body/);
	assert.match(result?.content ?? "", /\[anchored\]/);

	mod = await load(ghWith({ view: view(), api: () => ({ stdout: JSON.stringify([own]) }) }));
	result = await mod.extractGitHubIssuePr(anchor, undefined, { lookup });
	assert.match(result?.content ?? "", /\[anchored\]/);

	for (const reply of [
		{ stdout: JSON.stringify({ ...own, pull_request_url: "https://api.github.com/repos/x/y/pulls/7" }) },
		{ stdout: JSON.stringify([own]) },
		{ stdout: JSON.stringify(null) },
		FAIL,
	]) {
		mod = await load(direct(reply));
		result = await mod.extractGitHubIssuePr(anchor, undefined, { lookup });
		assert.match(result?.content ?? "", /anchored review thread comment unavailable/);
	}

	mod = await load(direct({ stdout: "not json" }));
	result = await mod.extractGitHubIssuePr(anchor, undefined, { lookup });
	assert.match(result?.content ?? "", /Anchored review thread comment unavailable from gh/);

	// All pages failed plus a failing direct fetch: unavailable and anchor unavailable.
	mod = await load(ghWith({ view: view(), api: () => FAIL }));
	result = await mod.extractGitHubIssuePr(anchor, undefined, { lookup });
	assert.match(result?.content ?? "", /review threads: unavailable/);
	mod = await load(ghWith({ view: view(), api: (p) => (p.includes("page=") ? { stdout: "bad" } : { stdout: "bad" }) }));
	result = await mod.extractGitHubIssuePr(anchor, undefined, { lookup });
	assert.match(result?.content ?? "", /Anchored review thread comment unavailable from gh/);
});

test("anchored review comment with a partially failed page keeps comments as bounded", async () => {
	const own = { id: 999, pull_request_url: "https://api.github.com/repos/owner/repo/pulls/7", body: "b" };
	const mod = await load(
		ghWith({
			view: view(),
			api: (path) => {
				if (path.includes("&page=1")) return { stdout: JSON.stringify(items(100)) };
				if (path.includes("&page=2")) return FAIL;
				return { stdout: JSON.stringify(own) };
			},
		}),
	);
	const result = await mod.extractGitHubIssuePr(`${PR}#discussion_r999`, undefined, { lookup });
	assert.match(result?.content ?? "", /review threads: at least 101/);

	const failing = await load(
		ghWith({
			view: view(),
			api: (path) => (path.includes("&page=1") ? { stdout: JSON.stringify(items(100)) } : FAIL),
		}),
	);
	const other = await failing.extractGitHubIssuePr(`${PR}#discussion_r999`, undefined, { lookup });
	assert.match(other?.content ?? "", /anchored review thread comment unavailable/);
});

test("without gh the REST fallback renders an issue with an anchored comment", async () => {
	const mod = await load(null);
	const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
	const issue = { number: 12, title: "I", state: "open", user: { login: "o" }, body: "b", comments: 2 };
	const owned = {
		id: 99,
		issue_url: "https://api.github.com/repos/owner/repo/issues/12",
		user: { login: "a" },
		created_at: "d",
		body: "anchored",
	};
	stubFetch((url) => {
		if (url.endsWith("/issues/12")) return json(issue);
		if (url.includes("/issues/12/comments")) return json([null, { id: 1, body: "x" }]);
		return json(owned);
	});
	const result = await mod.extractGitHubIssuePr(`${ISSUE}#issuecomment-99`, undefined, {
		lookup,
		toolNames: { getSearchContent: "retrieve" },
	} as never);
	assert.match(result?.content ?? "", /anchored/);
	assert.match(result?.content ?? "", /use `retrieve`/);
	await mod.extractGitHubIssuePr(ISSUE, undefined, { lookup });
	assert.equal(spy.mock.calls.length, 1);
	const none = await mod.extractGitHubIssuePr(ISSUE, undefined, { lookup, toolNames: {} } as never);
	assert.ok(!/get_search_content/.test(none?.content ?? ""));
});

test("REST fallback for issues: comment listing failures and anchor variants", async () => {
	const base = { number: 12, title: "I", state: "open", user: { login: "o" }, body: "b" };
	const mod = await load(null);
	const cases: [(url: string) => Response, RegExp][] = [
		// Comment list fails, anchored fetch returns a non-object.
		[
			(u) => (u.endsWith("/issues/12") ? json(base) : u.includes("comments?") ? json({}, 500) : json([])),
			/anchored comment unavailable/,
		],
		// Anchored fetch fails.
		[
			(u) => (u.endsWith("/issues/12") ? json(base) : u.includes("comments?") ? json([]) : json({}, 404)),
			/anchored comment unavailable/,
		],
		// Comment list is already holding the anchor.
		[
			(u) => (u.endsWith("/issues/12") ? json(base) : json([{ id: 99, body: "listed", user: { login: "z" } }])),
			/listed/,
		],
	];
	for (const [reply, expected] of cases) {
		stubFetch(reply);
		const result = await mod.extractGitHubIssuePr(`${ISSUE}#issuecomment-99`, undefined, { lookup });
		assert.match(result?.content ?? "", expected);
	}
	// Comment list that errors at the transport level is tolerated only through the main catch.
	stubFetch((u) => (u.endsWith("/issues/12") ? json(base) : json({ message: "no" }, 404)));
	assert.ok(await mod.extractGitHubIssuePr(ISSUE, undefined, { lookup }));
	// Non-object main body maps to an empty view.
	stubFetch((u) => (u.endsWith("/issues/12") ? json([]) : json([])));
	assert.ok(await mod.extractGitHubIssuePr(ISSUE, undefined, { lookup }));
});

test("REST fallback rate limits are reported at every request", async () => {
	const limited = () =>
		new Response("limited", {
			status: 403,
			headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" },
		});
	const limitedNoReset = () => new Response("limited", { status: 403, headers: { "x-ratelimit-remaining": "0" } });
	const mod = await load(null);
	const ok = (u: string) =>
		u.endsWith("/pulls/7")
			? json({ number: 7, title: "P", head: { ref: "h", repo: { owner: { login: "fork" } } }, base: { ref: "main" } })
			: u.includes("/issues/7/comments?")
				? json([])
				: undefined;
	const stages = [
		"/pulls/7",
		"/issues/7/comments?",
		"/issues/comments/99",
		"/pulls/7/files?",
		"/pulls/7/comments?",
		"/pulls/comments/88",
	];
	for (const stage of stages) {
		stubFetch((url) => {
			if (url.includes(stage)) return stage === "/pulls/7" ? limitedNoReset() : limited();
			return ok(url) ?? json(url.includes("?") ? [] : {}, url.includes("/comments/") ? 200 : 200);
		});
		const anchor = stage.includes("/pulls/comments/") ? "discussion_r88" : "issuecomment-99";
		const result = await mod.extractGitHubIssuePr(`${PR}#${anchor}`, undefined, { lookup });
		assert.equal(result?.status, 403, stage);
	}
	stubFetch((url) => (url.includes("/pulls/comments/88") ? limited() : (ok(url) ?? json([]))));
	const review = await mod.extractGitHubIssuePr(`${PR}#discussion_r88`, undefined, { lookup });
	assert.equal(review?.status, 403);
});

test("REST fallback for pull requests renders files, threads and anchored review comments", async () => {
	const mod = await load(null);
	const pull = {
		number: 7,
		title: "P",
		state: "closed",
		draft: true,
		user: { login: "o" },
		head: { ref: "h", repo: { owner: { login: "fork" } } },
		base: { ref: "main" },
		body: "x",
		labels: [{ name: "l" }],
		review_comments: 5,
	};
	const own = {
		id: 88,
		pull_request_url: "https://api.github.com/repos/owner/repo/pulls/7",
		body: "rv",
		user: { login: "r" },
	};
	const route = (anchored: unknown) => (url: string) => {
		if (url.endsWith("/pulls/7")) return json(pull);
		if (url.includes("/issues/7/comments?")) return json([]);
		if (url.includes("/pulls/7/files")) return json([{ filename: "a.ts", additions: 2, deletions: 1 }, null]);
		if (url.includes("/pulls/7/comments?")) return json([{ id: 1, body: "t", path: "p", line: 1 }, null, 3]);
		if (url.includes("/pulls/comments/88")) return json(anchored);
		return json({}, 404);
	};
	stubFetch(route(own));
	let result = await mod.extractGitHubIssuePr(`${PR}#discussion_r88`, undefined, { lookup });
	assert.match(result?.content ?? "", /a\.ts \(\+2\/−1\)/);
	assert.match(result?.content ?? "", /\[anchored\]/);
	assert.match(result?.content ?? "", /fork:h/);

	for (const anchored of [{ ...own, id: 1 }, []]) {
		stubFetch(route(anchored));
		result = await mod.extractGitHubIssuePr(`${PR}#discussion_r88`, undefined, { lookup });
		assert.match(result?.content ?? "", /anchored review thread comment unavailable/);
	}
	stubFetch((url) => (url.includes("/pulls/comments/88") ? json({}, 404) : (route(own)(url) as Response)));
	result = await mod.extractGitHubIssuePr(`${PR}#discussion_r88`, undefined, { lookup });
	assert.match(result?.content ?? "", /anchored review thread comment unavailable/);

	// Failing files and threads requests are tolerated.
	stubFetch((url) =>
		url.endsWith("/pulls/7")
			? json(pull)
			: url.includes("/issues/7/comments?")
				? json([])
				: json({ message: "x" }, 500),
	);
	result = await mod.extractGitHubIssuePr(PR, undefined, { lookup });
	assert.match(result?.content ?? "", /Checks unavailable in REST fallback/);
});

test("REST fallback errors: main failure, abort, thrown values", async () => {
	const mod = await load(null);
	stubFetch(json({}, 500));
	assert.equal(await mod.extractGitHubIssuePr(ISSUE, undefined, { lookup }), null);

	stubFetch(new Error("The operation was aborted"));
	assert.equal((await mod.extractGitHubIssuePr(ISSUE, undefined, { lookup }))?.error, "Aborted");

	const controller = new AbortController();
	stubFetch(() => {
		controller.abort();
		throw new Error("network down");
	});
	assert.equal((await mod.extractGitHubIssuePr(ISSUE, controller.signal, { lookup }))?.error, "Aborted");

	stubFetch(new Error("network down"));
	const failed = await mod.extractGitHubIssuePr(ISSUE, undefined, { lookup });
	assert.match(failed?.error ?? "", /REST fallback failed: network down/);

	vi.stubGlobal("fetch", async () => {
		throw "string failure";
	});
	const stringy = await mod.extractGitHubIssuePr(ISSUE, undefined, { lookup });
	assert.match(stringy?.error ?? "", /string failure/);
});

test("parseGitHubIssuePrUrl rejects malformed inputs", async () => {
	const { parseGitHubIssuePrUrl } = await load(null);
	for (const url of [
		"https://gitlab.com/o/r/issues/1",
		"https://github.com/o/r/issues",
		"https://github.com/o/r/issues/%ZZ",
		"https://github.com/-bad/r/issues/1",
		"https://github.com/o--o/r/issues/1",
		"https://github.com/o/../issues/1",
		"https://github.com/o/r/discussions/1",
		"https://github.com/o/r/issues/abc",
		"https://github.com/o/r/issues/0",
		"https://github.com/o/r/issues/99999999999999999999",
	]) {
		assert.equal(parseGitHubIssuePrUrl(url), null, url);
	}
	assert.equal(
		parseGitHubIssuePrUrl("https://github.com/o/r.git/pull/3/files#issuecomment-1")?.anchor,
		"issuecomment-1",
	);
});

const bigText = (n: number) => `${"word ".repeat(n)}`;

test("renderer: defaults, drafts, forks and empty sections", async () => {
	const { renderGitHubPrIssue } = await load(null);
	const base = { url: "u", owner: "o", repo: "r", number: 3, reviewThreads: [], fallbackNotes: [] };
	let out = renderGitHubPrIssue({
		...base,
		kind: "pull",
		view: { isDraft: true, headRefName: "h", headRepositoryOwner: { login: "o" } },
		retrievalTool: null,
	});
	assert.match(out.content, /state: unknown draft/);
	assert.match(out.content, /← h/);
	assert.match(out.content, /No check rollup data available/);
	assert.ok(!out.content.includes("Stored full document"));
	assert.match(out.title, /o\/r pull #3: o\/r#3/);

	out = renderGitHubPrIssue({
		...base,
		kind: "pull",
		view: {
			state: "MERGED",
			stateReason: "done",
			mergedAt: "m",
			closedAt: "c",
			commitsUnavailable: true,
			reviewsUnavailable: true,
			linkedReferencesUnavailable: true,
			milestone: { title: "M1" },
			labels: [null, { login: "x" }, { title: "t" }, {}],
			files: [{ path: "p", additions: 1, deletions: 2 }, { additions: "x" }],
			headRepositoryOwner: "bad",
			reviews: [],
			assignees: [],
			statusCheckRollup: [
				{ context: "ci", state: "SUCCESS" },
				{ workflowName: "w" },
				{},
				{ name: "n", conclusion: "failure" },
			],
			closingIssuesReferences: [{ title: "no number" }],
			commits: [
				{ oid: "abcdef123", messageHeadline: "head" },
				{ sha: "1234567", commit: { message: "first\nsecond" } },
				{ oid: "x", commit: "bad" },
			],
		},
	});
	assert.match(out.content, /merged: m/);
	assert.match(out.content, /\(done\)/);
	assert.match(out.content, /commits unavailable/);
	assert.match(out.content, /milestone: M1/);
	assert.match(out.content, /non-passing/);
	assert.match(out.content, /#\? no number/);
	assert.match(out.content, /abcdef1 head/);
	assert.match(out.content, /1234567 first/);
	assert.match(out.content, /− ?file|file \(\+0\/−0\)/);

	out = renderGitHubPrIssue({
		...base,
		kind: "pull",
		view: { reviewsUnavailable: true, commitsUnavailable: true, milestone: "bad", labels: "bad", comments: "bad" },
	});
	assert.match(out.content, /use gh for commits/);
	assert.match(out.content, /use gh for review verdicts/);
	out = renderGitHubPrIssue({
		...base,
		kind: "issue",
		view: { closedByPullRequestsReferences: [{ number: 4, title: "fix", url: "https://x" }] },
	});
	assert.match(out.content, /#4 fix \(https:\/\/x\)/);
	out = renderGitHubPrIssue({
		...base,
		kind: "issue",
		view: { linkedReferencesUnavailable: true, labels: [{ name: "" }], author: [] },
	});
	assert.match(out.content, /labels: none/);
	assert.match(out.content, /author: unknown/);
});

test("renderer: bounded sections, omissions and appendix", async () => {
	const { renderGitHubPrIssue } = await load(null);
	const base = { url: "u", owner: "o", repo: "r", number: 3, fallbackNotes: ["a note"] };
	const many = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));
	const view = {
		title: "T",
		body: bigText(2000),
		additions: 1,
		deletions: 2,
		changedFiles: 120,
		commentsCount: 90,
		reviewCommentsCount: 70,
		files: many(60, (i) => ({ path: `f${i}`, additions: i, deletions: 0 })),
		commits: many(25, (i) => ({ oid: `abcdef${i}`, messageHeadline: `m${i}` })),
		statusCheckRollup: many(20, (i) => ({ name: `c${i}`, conclusion: i % 2 ? "SUCCESS" : "FAILURE" })),
		reviews: [
			{ author: { login: "a" }, state: "APPROVED", body: bigText(200) },
			{ author: { login: "a" }, state: "", body: "" },
			...many(12, (i) => ({ author: { login: `r${i}` }, state: "COMMENTED", body: "line one\nline two" })),
		],
		closingIssuesReferences: many(25, (i) => ({ number: i, title: `t${i}` })),
		comments: [
			...many(20, (i) => ({
				id: i + 1,
				author: { login: "c" },
				createdAt: "t",
				body: i === 3 ? bigText(400) : `body\n${i}`,
			})),
			{ databaseId: 77, user: { login: "forced" }, created_at: "t2", body: "forced body" },
		],
	};
	const threads = many(40, (i) => ({
		id: 500 + i,
		user: { login: "t" },
		path: i ? "p" : undefined,
		original_line: 4,
		position: 2,
		body: i === 0 ? bigText(400) : "x",
	}));
	let out = renderGitHubPrIssue({
		...base,
		kind: "pull",
		view,
		reviewThreads: threads,
		anchor: "issuecomment-77",
		reviewThreadsBounded: true,
	});
	for (const part of [
		"## Appendix",
		"[anchored]",
		"shown from at least",
		"of 25 commits shown",
		"Availability notes",
		"comment 4 (continued)",
		"gh api repos/<owner>/<repo>/pulls/<number>/comments",
	]) {
		assert.ok(out.content.includes(part), part);
	}
	out = renderGitHubPrIssue({
		...base,
		kind: "pull",
		view,
		reviewThreads: threads,
		anchor: "discussion_r539",
		retrievalTool: null,
	});
	assert.match(out.content, /\[anchored\]/);
	assert.match(out.content, /use the gh escalation commands below/);
	out = renderGitHubPrIssue({
		...base,
		kind: "pull",
		view: { ...view, reviewCommentsCount: 1 },
		reviewThreads: [{ id: 1 }],
		reviewThreadsUnavailable: false,
	});
	assert.match(out.content, /unknown path:\?|unknown path:4|unknown path/);

	// A document beyond the cap is cut with a pointer to gh.
	const huge = renderGitHubPrIssue({
		...base,
		kind: "pull",
		view: { ...view, comments: many(15, () => ({ body: "z".repeat(10) })), body: "x".repeat(10) },
		reviewThreads: [],
	});
	assert.ok(huge.content.length > 0);
	const giant = renderGitHubPrIssue({
		...base,
		kind: "issue",
		view: { comments: many(2000, (i) => ({ id: i, user: { login: "u" }, body: "y".repeat(200) })) },
		reviewThreads: [],
	});
	assert.match(giant.content, /GitHub document truncated at 150000 chars/);
	const giantPr = renderGitHubPrIssue({
		...base,
		kind: "pull",
		view: { comments: many(2000, (i) => ({ id: i, user: { login: "u" }, body: "y".repeat(200) })) },
		reviewThreads: [],
	});
	assert.match(giantPr.content, /gh pr diff/);
});

test("non-Error gh failures are stringified and the default DNS lookup is used", async () => {
	const mod = await load(ghWith({ view: { raw: "plain failure" } }));
	const calls = stubFetch(json({}, 500));
	assert.equal(await mod.extractGitHubIssuePr(ISSUE), null);
	assert.equal(calls[0]?.url, "https://api.github.com/repos/owner/repo/issues/12");
});

test("anchored review comments with foreign or malformed associations are rejected", async () => {
	const anchor = `${PR}#discussion_r555`;
	const comment = (pull_request_url?: unknown) => ({
		id: 555,
		body: "b",
		...(pull_request_url ? { pull_request_url } : {}),
	});
	const replies = [
		comment(),
		comment("not a url"),
		comment("http://api.github.com/repos/owner/repo/pulls/7"),
		comment("https://evil.example/repos/owner/repo/pulls/7"),
	];
	for (const reply of replies) {
		// A fully failing page list and a failing-after-first-page list both reach the foreign branch.
		for (const pages of [
			() => FAIL,
			(path: string) => (path.includes("&page=1") ? { stdout: JSON.stringify(items(100)) } : FAIL),
		]) {
			const mod = await load(
				ghWith({
					view: view(),
					api: (path) => (path.includes("/pulls/comments/555") ? { stdout: JSON.stringify(reply) } : pages(path)),
				}),
			);
			const result = await mod.extractGitHubIssuePr(anchor, undefined, { lookup });
			assert.match(result?.content ?? "", /anchored review thread comment unavailable/);
		}
	}
});

test("renderer: milestone without title, user-authored reviews and id-less truncated threads", async () => {
	const { renderGitHubPrIssue } = await load(null);
	const out = renderGitHubPrIssue({
		url: "u",
		owner: "o",
		repo: "r",
		number: 3,
		kind: "pull",
		fallbackNotes: [],
		view: { milestone: {}, reviews: [{ user: { login: "viaUser" }, state: "APPROVED", body: "ok" }] },
		reviewThreads: [{ user: { login: "t" }, body: "long ".repeat(400) }],
	});
	assert.match(out.content, /milestone: none/);
	assert.match(out.content, /viaUser: APPROVED/);
	assert.match(out.content, /review thread comment 1 \(continued\)/);
});
