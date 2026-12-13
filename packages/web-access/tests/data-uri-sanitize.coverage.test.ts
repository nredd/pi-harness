import assert from "node:assert/strict";
import { test } from "vitest";
import { sanitizeInlineDataUris } from "../src/data-uri-sanitize.ts";

function one(text: string, source = "value") {
	const { text: out, omissions } = sanitizeInlineDataUris(text, source);
	return { out, omission: omissions[0], count: omissions.length };
}

test("schemes glued to word characters are not data URIs", () => {
	for (const prefix of ["1", "Z", "a", "+", "-", "."]) {
		const text = `${prefix}data:,x`;
		const { out, count } = one(text);
		assert.equal(count, 0, text);
		assert.equal(out, text);
	}
	assert.equal(one("_data:,x").count, 1);
});

test("enclosing quotes are recognized after opener characters only", () => {
	const marker = /\[pi-web-access inline data URI omitted;[^\]]*\]/;
	for (const before of ["=", "(", "[", "{", ":", ",", " "]) {
		const { out } = one(`a${before}"data:,x y" tail`);
		assert.match(out, new RegExp(`^a${before.replace(/[[({]/g, "\\$&")}"${marker.source}" tail$`), before);
	}
	// A quote glued to a word is not an opener, so the bare scan stops at the space.
	assert.match(one('a"data:,x y" tail').out, new RegExp(`^a"${marker.source} y" tail$`));
	assert.match(one('"data:,x y" tail').out, new RegExp(`^"${marker.source}" tail$`));
});

test("parenthesized and angle enclosures bound a candidate", () => {
	const marker = "\\[pi-web-access inline data URI omitted;[^\\]]*\\]";
	assert.match(one("(data:,a(b) c) tail").out, new RegExp(`^\\(${marker}\\) tail$`));
	assert.match(one("< data:,a b> tail").out, new RegExp(`^< ${marker}> tail$`));
	assert.match(one("<data:,a b> tail").out, new RegExp(`^<${marker}> tail$`));
});

test("MIME types are validated", () => {
	const mime = (header: string) => one(`data:${header},x`).omission.mimeType;
	assert.equal(mime(""), "text/plain");
	assert.equal(mime("IMAGE/PNG"), "image/png");
	assert.equal(mime(`${"a".repeat(70)}/${"b".repeat(70)}`), "application/octet-stream");
	assert.equal(mime("/plain"), "application/octet-stream");
	assert.equal(mime("text/"), "application/octet-stream");
	assert.equal(mime("text"), "application/octet-stream");
	assert.equal(mime("a/b/c"), "application/octet-stream");
	// Angle brackets let every forbidden character reach the MIME check.
	const angled = (header: string) => one(`<data:${header},x>`).omission.mimeType;
	for (const bad of ['"', "(", ")", ":", "=", "?", "@", "[", "\\", "]", "<", " ", "\u0001"]) {
		assert.equal(angled(`text/pl${bad}ain`), "application/octet-stream", JSON.stringify(bad));
	}
	assert.equal(mime("text/pl{ain"), "text/pl{ain");
});

test("percent escapes decode with strict validation", () => {
	const decoded = (payload: string) => one(`data:,${payload}`).omission;
	assert.equal(decoded("%4A%4a").decodedBytes, 2);
	assert.equal(decoded("%G1").decodeError, "invalid-percent-escape");
	assert.equal(decoded("%1G").decodeError, "invalid-percent-escape");
	assert.equal(decoded("abc%4").decodeError, "invalid-percent-escape");
	assert.equal(decoded("abc%").decodeError, "invalid-percent-escape");
});

test("base64 payloads are validated and decoded", () => {
	const b64 = (payload: string) => one(`data:;base64,${payload}`).omission;
	assert.equal(b64("QUJD").decodedBytes, 3);
	assert.equal(b64("QQ==").decodedBytes, 1);
	assert.equal(b64("%zz").decodeError, "invalid-percent-escape");
	assert.equal(b64("%C3%A9AA").decodeError, "non-ascii-base64");
	assert.equal(b64("QQ=Q").decodeError, "invalid-base64-padding");
	assert.equal(b64("Q===").decodeError, "invalid-base64-padding");
	assert.equal(b64("QQ=").decodeError, "invalid-base64-padding");
	assert.equal(b64("Q").decodeError, "invalid-base64-length");
	assert.equal(b64("QQ!Q").decodeError, "invalid-base64-character");
});

test("marker sources are sanitized and bounded", () => {
	assert.match(one("data:,x", "").out, /source=value;/);
	assert.match(one("data:,x", "a.b_c-d[0]*$").out, /source=a\.b_c-d\[0\]\*\$;/);
	assert.match(one("data:,x", "a b/c").out, /source=a_b_c;/);
	const long = one("data:,x", "x".repeat(300)).omission.sourcePath;
	assert.equal(long.length, 180);
	assert.match(long, /~[0-9a-f]{12}$/);
});

test("whitespace between the base64 marker and the comma is tolerated", () => {
	assert.equal(one("<data:;base64 \t,QUJD>").omission.encoding, "base64");
	assert.equal(one("<data:;base64 \t,QUJD>").omission.decodedBytes, 3);
});
