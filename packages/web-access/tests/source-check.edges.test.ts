import assert from "node:assert/strict";
import { test } from "vitest";
import {
	buildPassages,
	buildResearchArtifact,
	classifySource,
	getResearchArtifact,
	storeResearchArtifact,
} from "../src/source-check.ts";
import { generateId, storeResult } from "../src/storage.ts";
import { withConfig } from "./fixtures/harness.ts";

test("classifySource covers every quality class and unparseable URLs", () => {
	assert.equal(classifySource("not a url"), "unknown");
	assert.equal(classifySource("https://github.com/o/r/issues/1"), "repo_issue");
	assert.equal(classifySource("https://docs.example.com/x"), "official_docs");
	assert.equal(classifySource("https://example.com/documentation/x"), "vendor_docs");
	assert.equal(classifySource("https://www.reuters.com/a"), "news");
	assert.equal(classifySource("https://example.com/news/a"), "news");
	assert.equal(classifySource("https://stackoverflow.com/q"), "forum");
	assert.equal(classifySource("https://example.com/forum/t"), "forum");
	assert.equal(classifySource("https://medium.com/p"), "blog");
	assert.equal(classifySource("https://example.com/blog/p"), "blog");
	assert.equal(classifySource("https://example.com/plain"), "unknown");
});

test("buildPassages skips oversize sentences and empty hints, and ranks by score then position", () => {
	const source = { rank: 1, url: "https://e.com/a", title: "t", snippet: "", quality: "unknown" as const };
	const long = `${"word ".repeat(100)}streaming.`;
	const content = `${long} Streaming works. Retries streaming responses too. Streaming retries responses. Nothing here.`;
	const page = { url: source.url, title: "t", content, error: null };
	const passages = buildPassages([source], [page], "streaming responses retries");
	assert.deepEqual(
		passages.map((p) => p.text),
		["Retries streaming responses too.", "Streaming retries responses.", "Streaming works."],
	);
	// A hint with no term longer than three characters yields no spans.
	assert.deepEqual(buildPassages([source], [page], "a an"), []);
	assert.deepEqual(buildPassages([{ ...source, snippet: undefined as never }], [page], "a an"), []);
});

test("buildResearchArtifact deduplicates urls, keeps provided ranks and splits domain filters", () => {
	const artifact = buildResearchArtifact({
		query: "q",
		results: [
			{ url: "https://e.com/a", title: "A", snippet: "s", rank: 7 },
			{ url: "https://e.com/a", title: "dup", snippet: "s", rank: 8 },
			{ url: "https://e.com/b", title: "B", snippet: "" },
		],
		fetched: [{ url: "https://e.com/b", title: "B", content: "", error: "boom" }],
		recency: "week",
		domainFilter: ["e.com", "-bad.com"],
	});
	assert.deepEqual(
		artifact.sources.map((s) => [s.url, s.rank, s.fetch_error]),
		[
			["https://e.com/a", 7, undefined],
			["https://e.com/b", 3, "boom"],
		],
	);
	assert.deepEqual(artifact.filters, { recency: "week", domain_include: ["e.com"], domain_exclude: ["bad.com"] });
});

test("research artifacts need an id and round-trip only as research entries", () => {
	withConfig();
	const artifact = buildResearchArtifact({ query: "q", results: [] });
	assert.throws(() => storeResearchArtifact({ ...artifact, id: "" }), /id must not be empty/);
	storeResearchArtifact(artifact);
	assert.equal(getResearchArtifact(artifact.id)?.query, "q");
	assert.equal(getResearchArtifact("missing"), null);

	const other = generateId();
	storeResult(other, { id: other, type: "fetch", timestamp: 1, urls: [] });
	assert.equal(getResearchArtifact(other), null);
	const malformed = generateId();
	storeResult(malformed, { id: malformed, type: "research", timestamp: 1 } as never);
	assert.equal(getResearchArtifact(malformed), null);
});
