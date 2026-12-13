import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { test } from "vitest";
import { appendDeclaredWebLinks, discoverDeclaredWebLinks } from "../src/declared-web-links.ts";

const BASE = "https://example.com/page";

function discover(header: string | null) {
	return discoverDeclaredWebLinks(null, header, BASE);
}

test("Link header entries without a target are skipped", () => {
	assert.deepEqual(discover('junk; rel="describedby", </ok>; rel=describedby'), [
		{ url: "https://example.com/ok", relations: ["describedby"] },
	]);
});

test("Link header parsing stops after the declared link limit", () => {
	const header = Array.from({ length: 25 }, (_, index) => `</d${index}>; rel=describedby`).join(", ");
	assert.equal(discover(header).length, 20);
});

test("duplicate targets merge relations once and fill a missing type", () => {
	const header =
		'</a>; rel=describedby, </a>; rel="describedby service-doc"; type=text/html, </a>; rel=service-doc; type=x';
	assert.deepEqual(discover(header), [
		{ url: "https://example.com/a", relations: ["describedby", "service-doc"], type: "text/html" },
	]);
});

test("entries with a missing rel are ignored", () => {
	assert.deepEqual(discover("</a>; type=text/html"), []);
});

test("targets are rejected when too long or unparsable", () => {
	assert.deepEqual(discover(`<${"x".repeat(5000)}>; rel=describedby`), []);
	assert.deepEqual(discover(`<${"é".repeat(1400)}>; rel=describedby`), []);
	assert.deepEqual(discover("<http://[>; rel=describedby"), []);
	assert.deepEqual(discover("<ftp://example.com/x>; rel=describedby"), []);
});

test("quoted parameters honor escapes and unbalanced syntax is rejected", () => {
	assert.deepEqual(discover('</a>; rel=describedby; title="a\\"b;c"'), [
		{ url: "https://example.com/a", relations: ["describedby"] },
	]);
	assert.deepEqual(discover("</a>; rel=describedby, <unclosed"), []);
	assert.deepEqual(discover('</a>; rel="describedby'), []);
	assert.deepEqual(discover("</a> junk; rel=describedby"), []);
	assert.deepEqual(discover("</a>; @@@; rel=describedby"), []);
	assert.deepEqual(discover("</a>; anchor=x; rel=describedby"), []);
});

test("duplicate parameters keep the first value and blank types are dropped", () => {
	assert.deepEqual(discover('</a>; rel=describedby; rel=service-doc; type=" "'), [
		{ url: "https://example.com/a", relations: ["describedby"] },
	]);
	assert.deepEqual(discover("</a>; rel=describedby; flag"), [
		{ url: "https://example.com/a", relations: ["describedby"] },
	]);
});

test("document links honor base href and respect the limit left by the header", () => {
	const html = `<html><head><base href="https://cdn.example.net/root/"><link rel="service-doc" href="docs"></head><body>${Array.from(
		{ length: 30 },
		(_, index) => `<a rel="describedby" href="/p${index}">x</a>`,
	).join("")}</body></html>`;
	const { document } = parseHTML(html);
	const links = discoverDeclaredWebLinks(document, null, BASE);
	assert.equal(links.length, 20);
	assert.equal(links[0].url, "https://cdn.example.net/root/docs");
	const full = Array.from({ length: 20 }, (_, index) => `</h${index}>; rel=describedby`).join(", ");
	assert.equal(discoverDeclaredWebLinks(document, full, BASE).length, 20);
});

test("appendDeclaredWebLinks formats links with and without prior content", () => {
	const links = discover('</a>; rel=service-desc; type="a`b"');
	assert.equal(appendDeclaredWebLinks("", discover(null)), "");
	assert.equal(
		appendDeclaredWebLinks("  body ", links),
		"body\n\n## Declared links\n\n- Service description (`service-desc`; `a'b`): <https://example.com/a>",
	);
	assert.equal(appendDeclaredWebLinks("  ", links).startsWith("## Declared links"), true);
});
