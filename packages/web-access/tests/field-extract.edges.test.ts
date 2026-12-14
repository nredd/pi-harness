import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { extractPageFields, formatPageExtraction, parseExtractFields } from "../src/field-extract.ts";
import { stubFetch } from "./fixtures/harness.ts";

const modelRegistry = {
	async getProviderAuth(provider: string) {
		return provider === "cloudflare-workers-ai"
			? { auth: { apiKey: "synthetic-key" }, env: { CLOUDFLARE_ACCOUNT_ID: "synthetic-account" } }
			: undefined;
	},
};

test("rejects unsupported field names, values, sizes and types before extraction", () => {
	for (const [input, expected] of [
		[null, /must be an object/],
		[{}, /1 to 16 fields/],
		[Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`f${index}`, "text"])), /1 to 16 fields/],
		[{ "bad key": "text" }, /must be 1 to 64/],
		[{ foo: 42 }, /must be a string/],
		[{ foo: "duration.days.extra" }, /unknown type/],
	] as const)
		assert.throws(() => parseExtractFields(input), expected);
});

test("validates date-times, offsets and list elements without treating guesses as evidence", async () => {
	const values = [
		"2028-02-29T23:59:59-08:30",
		"2027-02-29T23:59",
		"2028-02-29T24:00",
		"2028-02-29T12:00+24:00",
		123,
		"2028-02-29T23:59Z",
	];
	const names = ["validOffset", "invalidDate", "invalidTime", "invalidOffset", "wrongType", "validZ"];
	const specs = parseExtractFields({
		...Object.fromEntries(names.map((name) => [name, "datetime"])),
		wrongList: "list.number",
		validList: "list.date",
	});
	const answers: Record<string, { value: unknown; confidence: number }> = Object.fromEntries(
		names.map((name, index) => [name, { value: values[index], confidence: 1 }]),
	);
	answers.wrongList = { value: [1, "2"], confidence: 1 };
	answers.validList = { value: ["2028-02-29"], confidence: 1 };
	stubFetch(Response.json({ success: true, result: { answers, truncated: true } }));
	const extracted = await extractPageFields("page", specs, { modelRegistry });
	assert.ok("fields" in extracted);
	assert.equal(extracted.cut, true);
	assert.deepEqual(
		Object.values(extracted.fields).map(({ status }) => status),
		["extracted", "uncertain", "uncertain", "uncertain", "uncertain", "extracted", "uncertain", "extracted"],
	);
});

test("cites normalized punctuation, signed currency and windows of long lines", async () => {
	const wide = "wide ".repeat(43).trimEnd();
	const marked = `a\u{1D165}`;
	const specs = parseExtractFields({
		absent: "text",
		lead: "text",
		middle: "text",
		end: "text",
		wide: "text",
		debit: "number",
		adjacent: "number",
	});
	const answers = Object.fromEntries(
		Object.entries({ lead: '"lead"', middle: marked, end: "end", wide, debit: -42, adjacent: 17 }).map(
			([name, value]) => [name, { value, confidence: 1 }],
		),
	);
	stubFetch(
		Response.json({ success: true, result: { answers: { ...answers, absent: { p_null: 1 } }, truncated: true } }),
	);
	const page = `“lead” ${"z".repeat(250)}\n${"x".repeat(210)} ${marked} ${"y".repeat(230)}\n${"q".repeat(250)} end\n${wide}\n−€42\nrevision-17\n17`;
	const extracted = await extractPageFields(page, specs, { modelRegistry });
	assert.ok("fields" in extracted);
	assert.equal(extracted.fields.absent.status, "null");
	const formatted = formatPageExtraction(extracted);
	for (const text of ["“lead” z", ` ${marked} `, " end", "−€42", "revision-17", "Only the first part"])
		assert.ok(formatted.includes(text), text);
});

test("reports unavailable auth, invalid provider JSON and deadlines", async () => {
	const specs = parseExtractFields({ value: "text" });
	assert.deepEqual(await extractPageFields("page", specs, {}), { error: "extract mode runs only inside Pi" });
	assert.deepEqual(await extractPageFields("page", specs, { modelRegistry: {} as typeof modelRegistry }), {
		error: "this Pi version cannot supply the Cloudflare credential; update Pi",
	});
	for (const [reply, expected] of [
		[new Response("", { status: 502 }), /returned HTTP 502\n$/],
		[new Response("{"), /it is not JSON/],
		[Response.json({ success: false }), /unsuccessful response/],
		[Response.json({ success: true, result: {} }), /answers are missing/],
		[Response.json({ success: true, result: { answers: {} } }), /field answer is missing/],
	] as const) {
		stubFetch(reply);
		const result = await extractPageFields("page", specs, { modelRegistry });
		assert.match(formatPageExtraction(result), expected);
	}
	stubFetch(() => {
		throw "failed synthetic-key";
	});
	assert.deepEqual(await extractPageFields("page", specs, { modelRegistry }), { error: "failed [redacted]" });
	assert.deepEqual(
		await extractPageFields("page", specs, {
			modelRegistry: {
				getProviderAuth: async () => {
					throw "auth unavailable";
				},
			},
		}),
		{ error: "auth unavailable" },
	);
	const deadline = new AbortController();
	vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
	stubFetch(() => {
		deadline.abort();
		throw deadline.signal.reason;
	});
	assert.deepEqual(await extractPageFields("page", specs, { modelRegistry }), { error: "timed out after 30 s" });
});
