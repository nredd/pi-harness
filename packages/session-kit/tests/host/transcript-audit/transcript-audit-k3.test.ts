import { deferred } from "@nredd/pi-test-lib/deferred";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, expect, test } from "vitest";
import { repo, runRpcK3 as runRpc, seedUsage, stockScenario, tui } from "./transcript-audit-support.ts";

const DIFF = "unique-synthetic-diff-content";
const STAT = "synthetic-model";

/** JSON-mode headless report records; other stderr lines are diagnostics. */
function records(stderr: string): Array<{ type: string; customType: string; level: string; content: string }> {
	return stderr
		.split("\n")
		.filter((line) => line.startsWith('{"type":"extension_report"'))
		.map((line) => JSON.parse(line));
}

/** No row, session entry or request may carry `needle`. */
function absent(needle: string, o: { persisted: string; outgoing: string }): void {
	expect(o.persisted).not.toContain(needle);
	expect(o.outgoing).not.toContain(needle);
}

describe("TUI /diff", () => {
	test("clean repo notifies once, transiently, and the loading status clears", async ({ onTestFinished }) => {
		const root = makeTestTempDir("k3-diff-clean-", onTestFinished);
		repo(root, false);
		const t = await tui(root, ["diff"]);
		try {
			await t.host.harness.session.prompt("/diff");
			await t.host.settle();
			const screen = t.host.viewport().join("\n");
			expect(screen).toContain("/diff: no changes vs HEAD");
			expect(screen).not.toContain("diff: loading");
			expect(t.mounts).toBe(0);
			const { outgoing, persisted } = await t.next();
			absent("/diff: no changes", { outgoing, persisted });
			await t.host.harness.session.reload();
			expect(JSON.stringify(t.host.harness.session.messages)).not.toContain("/diff: no changes");
		} finally {
			await t.host.dispose();
		}
	});

	test("not a repo and bad ref are error notifications only", async ({ onTestFinished }) => {
		const root = makeTestTempDir("k3-diff-err-", onTestFinished);
		const t = await tui(root, ["diff"]);
		try {
			await t.host.harness.session.prompt("/diff");
			await t.host.settle();
			expect(t.host.viewport().join("\n")).toContain("/diff: not a git repository");
			const { outgoing, persisted } = await t.next();
			absent("not a git repository", { outgoing, persisted });
		} finally {
			await t.host.dispose();
		}
		const bad = makeTestTempDir("k3-diff-badref-", onTestFinished);
		repo(bad, true);
		const b = await tui(bad, ["diff"]);
		try {
			await b.host.harness.session.prompt("/diff no-such-ref");
			await b.host.settle();
			expect(b.host.viewport().join("\n")).toContain('bad ref "no-such-ref"');
			const { outgoing, persisted } = await b.next();
			absent("bad ref", { outgoing, persisted });
		} finally {
			await b.host.dispose();
		}
	});

	test("overlay opens twice, survives resize and reload, never persists or reaches a request", async ({
		onTestFinished,
	}) => {
		const root = makeTestTempDir("k3-diff-overlay-", onTestFinished);
		repo(root, true);
		const t = await tui(root, ["diff"]);
		try {
			for (let round = 0; round < 2; round++) {
				const before = t.mounts;
				const command = t.host.harness.session.prompt("/diff");
				await t.mounted(before);
				await t.host.settle();
				expect(t.host.viewport().join("\n")).toContain(DIFF);
				t.host.resize(60 + round * 40, 20);
				await t.host.settle();
				expect(t.host.viewport().join("\n")).toContain(DIFF);
				t.host.input("q");
				await command;
				await t.host.settle();
				expect(t.host.viewport().join("\n")).not.toContain(DIFF);
				expect(t.host.viewport().join("\n")).not.toContain("diff: loading");
			}
			const { outgoing, persisted } = await t.next();
			absent(DIFF, { outgoing, persisted });
			await t.host.harness.session.reload();
			expect(JSON.stringify(t.host.harness.session.messages)).not.toContain(DIFF);
		} finally {
			await t.host.dispose();
		}
	});

	test("extra argument is a transient warning", async ({ onTestFinished }) => {
		const root = makeTestTempDir("k3-diff-usage-", onTestFinished);
		const t = await tui(root, ["diff"]);
		try {
			await t.host.harness.session.prompt("/diff a b");
			await t.host.settle();
			expect(t.host.viewport().join("\n")).toContain("usage: /diff [ref]");
			const { outgoing, persisted } = await t.next();
			absent("usage: /diff", { outgoing, persisted });
		} finally {
			await t.host.dispose();
		}
	});
});

describe("TUI streaming", () => {
	test("/diff notice and /stats overlay mid-turn stay out of the in-flight request and the file", async ({
		onTestFinished,
	}) => {
		const root = makeTestTempDir("k3-stream-", onTestFinished);
		repo(root, false);
		seedUsage(root);
		const t = await tui(root, ["diff", "stats"]);
		const started = deferred();
		const release = deferred();
		let streamed = "";
		t.host.harness.setResponses([
			async (context) => {
				streamed = JSON.stringify(context);
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("first-answer");
			},
		]);
		try {
			const turn = t.host.submit("initial-question");
			await started.promise;
			await t.host.harness.session.prompt("/diff");
			await t.host.settle();
			expect(t.host.viewport().join("\n")).toContain("/diff: no changes vs HEAD");
			const before = t.mounts;
			const stats = t.host.harness.session.prompt("/stats");
			await t.mounted(before);
			await t.host.settle();
			expect(t.host.viewport().join("\n")).toMatch(/Overview|Models/);
			t.host.input("\x1b");
			await stats;
			release.resolve();
			await turn;
			const { outgoing, persisted } = await t.next();
			absent("/diff: no changes", { outgoing, persisted });
			absent("synthetic-provider", { outgoing, persisted });
			expect(streamed).not.toContain("/diff: no changes");
		} finally {
			release.resolve();
			await t.host.dispose();
		}
	});
});

describe("TUI /stats", () => {
	test("overlay opens twice, survives resize and reload, never persists or reaches a request", async ({
		onTestFinished,
	}) => {
		const root = makeTestTempDir("k3-stats-overlay-", onTestFinished);
		seedUsage(root);
		const t = await tui(root, ["stats"]);
		try {
			for (let round = 0; round < 2; round++) {
				const before = t.mounts;
				const command = t.host.harness.session.prompt("/stats");
				await t.mounted(before);
				await t.host.settle();
				expect(t.host.viewport().join("\n")).toMatch(/Overview|Models/);
				t.host.resize(70 + round * 30, 24);
				await t.host.settle();
				t.host.input("\x1b");
				await command;
				await t.host.settle();
				expect(t.host.viewport().join("\n")).not.toContain("stats: loading");
			}
			const { outgoing, persisted } = await t.next();
			absent("1,234", { outgoing, persisted });
			absent("synthetic-provider", { outgoing, persisted });
			await t.host.harness.session.reload();
			expect(JSON.stringify(t.host.harness.session.messages)).not.toContain("synthetic-provider");
		} finally {
			await t.host.dispose();
		}
	});

	test("no usage recorded is a transient info notification", async ({ onTestFinished }) => {
		const root = makeTestTempDir("k3-stats-empty-", onTestFinished);
		const t = await tui(root, ["stats"]);
		try {
			await t.host.harness.session.prompt("/stats");
			await t.host.settle();
			expect(t.host.viewport().join("\n")).toContain("/stats: no usage recorded yet");
			expect(t.mounts).toBe(0);
			const { outgoing, persisted } = await t.next();
			absent("no usage recorded", { outgoing, persisted });
		} finally {
			await t.host.dispose();
		}
	});

	test("unreadable lines warn transiently before the overlay", async ({ onTestFinished }) => {
		const root = makeTestTempDir("k3-stats-bad-", onTestFinished);
		seedUsage(root, ["{not json"]);
		const t = await tui(root, ["stats"]);
		try {
			const before = t.mounts;
			const command = t.host.harness.session.prompt("/stats");
			await t.mounted(before);
			await t.host.settle();
			t.host.input("\x1b");
			await command;
			await t.host.settle();
			expect(t.host.viewport().join("\n")).toContain("unreadable lines");
			const { outgoing, persisted } = await t.next();
			absent("unreadable lines", { outgoing, persisted });
		} finally {
			await t.host.dispose();
		}
	});

	test("argument is a transient warning", async ({ onTestFinished }) => {
		const root = makeTestTempDir("k3-stats-usage-", onTestFinished);
		const t = await tui(root, ["stats"]);
		try {
			await t.host.harness.session.prompt("/stats now");
			await t.host.settle();
			expect(t.host.viewport().join("\n")).toContain("usage: /stats");
			const { outgoing, persisted } = await t.next();
			absent("usage: /stats", { outgoing, persisted });
		} finally {
			await t.host.dispose();
		}
	});
});

for (const mode of ["text", "json"] as const) {
	describe(`print ${mode}`, () => {
		test("/diff dirty prints the stat; json writes one stderr record, never session or model context", async ({
			onTestFinished,
		}) => {
			const root = makeTestTempDir(`k3-diff-${mode}-`, onTestFinished);
			repo(root, true);
			const o = await stockScenario(mode, root, ["diff"], ["/diff"]);
			if (mode === "text") {
				expect(o.stdout).toContain("synthetic.txt");
				expect(o.stdout).toContain("?? untracked-synthetic.txt");
				absent("untracked-synthetic.txt", o);
			} else {
				expect(records(o.stderr)).toEqual([
					{
						type: "extension_report",
						customType: "session-kit:diff",
						level: "info",
						content: expect.stringContaining("?? untracked-synthetic.txt"),
					},
				]);
				expect(o.stdout).not.toContain("session-kit:diff");
				absent("untracked-synthetic.txt", o);
			}
		});

		test("/diff clean says no changes", async ({ onTestFinished }) => {
			const root = makeTestTempDir(`k3-diff-clean-${mode}-`, onTestFinished);
			repo(root, false);
			const o = await stockScenario(mode, root, ["diff"], ["/diff"]);
			if (mode === "text") {
				expect(o.stdout).toContain("/diff: no changes");
				absent("/diff: no changes", o);
			} else {
				expect(records(o.stderr)).toMatchObject([{ level: "info", content: "/diff: no changes" }]);
				absent("/diff: no changes", o);
			}
		});

		test("/diff bad ref is an error: stderr in text, error record in json", async ({ onTestFinished }) => {
			const root = makeTestTempDir(`k3-diff-badref-${mode}-`, onTestFinished);
			repo(root, true);
			const o = await stockScenario(mode, root, ["diff"], ["/diff no-such-ref"]);
			if (mode === "text") {
				expect(o.stderr).toContain('bad ref "no-such-ref"');
				expect(o.stdout).not.toContain("bad ref");
				absent("bad ref", o);
			} else {
				expect(records(o.stderr)).toMatchObject([{ level: "error", content: expect.stringContaining("bad ref") }]);
				absent("bad ref", o);
			}
		});

		test("/diff repeat writes one record per run in json", async ({ onTestFinished }) => {
			const root = makeTestTempDir(`k3-diff-repeat-${mode}-`, onTestFinished);
			repo(root, true);
			const o = await stockScenario(mode, root, ["diff"], ["/diff", "/diff"]);
			expect(records(o.stderr)).toHaveLength(mode === "json" ? 2 : 0);
			absent("session-kit:diff", o);
		});

		test("/diff and /stats usage warnings are silent (ui.notify is a no-op without UI)", async ({ onTestFinished }) => {
			const root = makeTestTempDir(`k3-usage-${mode}-`, onTestFinished);
			const o = await stockScenario(mode, root, ["diff", "stats"], ["/diff a b", "/stats x"]);
			expect(o.stderr).not.toContain("usage:");
			expect(o.stdout).not.toContain("usage:");
			absent("usage:", o);
		});

		test("/stats prints the table; json writes one stderr record, never session or model context", async ({
			onTestFinished,
		}) => {
			const root = makeTestTempDir(`k3-stats-${mode}-`, onTestFinished);
			seedUsage(root);
			const o = await stockScenario(mode, root, ["stats"], ["/stats"]);
			if (mode === "text") {
				expect(o.stdout).toContain(STAT);
				absent(STAT, o);
			} else {
				expect(records(o.stderr)).toMatchObject([
					{ customType: "session-kit:stats", content: expect.stringContaining(STAT) },
				]);
				absent(STAT, o);
			}
		});

		test("/stats with no sessions says no usage recorded", async ({ onTestFinished }) => {
			const root = makeTestTempDir(`k3-stats-empty-${mode}-`, onTestFinished);
			const o = await stockScenario(mode, root, ["stats"], ["/stats"]);
			if (mode === "text") expect(o.stdout).toContain("/stats: no usage recorded yet");
			else expect(records(o.stderr)[0]?.content).toContain("/stats: no usage recorded yet");
		});

		test("/stats damage goes to the same single report", async ({ onTestFinished }) => {
			const root = makeTestTempDir(`k3-stats-bad-${mode}-`, onTestFinished);
			seedUsage(root, ["{not json"]);
			const o = await stockScenario(mode, root, ["stats"], ["/stats"]);
			if (mode === "text") expect(o.stdout).toContain("unreadable lines");
			else expect(records(o.stderr)[0]?.content).toContain("unreadable lines");
		});
	});
}

describe("RPC", () => {
	const notified = (needle: string) => (o: { stdout: string }) =>
		o.stdout.includes('"method":"notify"') && o.stdout.includes(needle);

	test("/diff output is a notify request, never a session entry or model input", async ({ onTestFinished }) => {
		const root = makeTestTempDir("k3-rpc-diff-", onTestFinished);
		repo(root, true);
		const o = await runRpc({ root, features: ["diff"], commands: ["/diff"] }, [notified("untracked-synthetic.txt")]);
		expect(o.lines.some((l) => l.method === "notify" && String(l.message).includes("untracked-synthetic.txt"))).toBe(
			true,
		);
		expect(o.lines.some((l) => l.type === "message_end" && JSON.stringify(l).includes("untracked-synthetic.txt"))).toBe(
			false,
		);
		absent("untracked-synthetic.txt", o);
	});

	test("/diff error and usage are notify requests with their level", async ({ onTestFinished }) => {
		const root = makeTestTempDir("k3-rpc-diff-err-", onTestFinished);
		const o = await runRpc({ root, features: ["diff"], commands: ["/diff", "/diff a b"] }, [
			notified("not a git repository"),
			notified("usage: /diff"),
		]);
		const level = (text: string) =>
			o.lines.find((l) => l.method === "notify" && String(l.message).startsWith(text))?.notifyType;
		expect(level("/diff: not a git repository")).toBe("error");
		expect(level("usage: /diff [ref]")).toBe("warning");
		absent("not a git repository", o);
		absent("usage: /diff", o);
	});

	test("/stats table and usage are notify requests; stdout stays protocol-only", async ({ onTestFinished }) => {
		const root = makeTestTempDir("k3-rpc-stats-", onTestFinished);
		seedUsage(root);
		const o = await runRpc({ root, features: ["stats"], commands: ["/stats", "/stats x"] }, [
			notified(STAT),
			notified("usage: /stats"),
		]);
		expect(o.lines.length).toBeGreaterThan(0);
		expect(o.lines.some((l) => l.method === "notify" && String(l.message).includes(STAT))).toBe(true);
		expect(o.lines.some((l) => l.method === "notify" && l.message === "usage: /stats")).toBe(true);
		absent(STAT, o);
		absent("usage: /stats", o);
	});
});
