import { describe, expect, it } from "vitest";
import { ATTRIBUTION, buildCommitMessage, validateSubject } from "../../src/git/commit-message.ts";

describe("validateSubject", () => {
	it.each(["a lowercase subject.", "feat: example", "Plan — implement", "a".repeat(200)])("accepts %s", (subject) => {
		expect(validateSubject(subject)).toBeUndefined();
	});
	it.each([
		["", /empty/],
		[" Add thing", /whitespace/],
		["Add\nthing", /one line/],
	])("rejects %j", (subject, re) => {
		expect(validateSubject(subject)).toMatch(re);
	});
});

describe("buildCommitMessage", () => {
	it("renders subject, why, bullets and the footer", () => {
		expect(buildCommitMessage({ subject: "Do it", why: "Because.", changes: ["- One", "Two"] })).toBe(
			`Do it\n\nBecause.\n\nChanges:\n- One\n- Two\n\n${ATTRIBUTION}\n`,
		);
	});
	it("omits empty sections", () => {
		expect(buildCommitMessage({ subject: "Do it", changes: ["  "] })).toBe(`Do it\n\n${ATTRIBUTION}\n`);
	});
	it("preserves punctuation in prose", () => {
		expect(buildCommitMessage({ subject: "change", why: "a — b" })).toContain("a — b");
	});
});
