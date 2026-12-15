import assert from "node:assert/strict";
import { test } from "vitest";
import { applyDomainFilter } from "../src/domain-filter-normalization.ts";

const root = { url: "https://example.test/" };
const subdomain = { url: "https://docs.example.test/" };
const unrelated = { url: "https://other.test/" };
const malformed = { url: "not a URL" };
const results = [root, subdomain, unrelated, malformed];

test("no filter or an entirely unusable filter preserves the results", () => {
	for (const filter of [undefined, [], ["-", "localhost"]]) {
		assert.equal(applyDomainFilter(results, filter), results);
	}
});

test("exclusion-only and include-only filters work without the other kind", () => {
	assert.deepEqual(applyDomainFilter(results, ["-example.test"]), [unrelated]);
	assert.deepEqual(applyDomainFilter(results, ["example.test"]), [root, subdomain]);
});
