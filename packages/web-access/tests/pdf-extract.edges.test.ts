import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { expect, test, vi } from "vitest";
import { freshImport, tempDir, withConfig } from "./fixtures/harness.ts";

type Pdf = typeof import("../src/pdf-extract.ts");

const mocks = vi.hoisted(() => ({
	endpointAvailable: vi.fn(),
	endpoint: vi.fn(),
	datalabAvailable: vi.fn(),
	datalab: vi.fn(),
	geminiAvailable: vi.fn(),
	gemini: vi.fn(),
	getDocumentProxy: vi.fn(),
}));

vi.mock("../src/endpoint-pdf-extract.ts", () => ({
	isEndpointApiAvailable: mocks.endpointAvailable,
	extractPDFViaEndpoint: mocks.endpoint,
}));
vi.mock("../src/datalab-pdf-extract.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/datalab-pdf-extract.ts")>()),
	isDatalabApiAvailable: mocks.datalabAvailable,
	extractPDFViaDatalab: mocks.datalab,
}));
vi.mock("../src/gemini-api.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/gemini-api.ts")>()),
	isGeminiApiAvailable: mocks.geminiAvailable,
}));
vi.mock("../src/gemini-pdf-extract.ts", () => ({ extractPDFViaGemini: mocks.gemini }));
vi.mock("unpdf", () => ({ getDocumentProxy: mocks.getDocumentProxy }));
vi.mock("unpdf/pdfjs", () => ({ VerbosityLevel: { ERRORS: 0 } }));

async function load(config?: unknown) {
	withConfig(config, { DATALAB_MODE: undefined });
	return freshImport<Pdf>("pdf-extract.ts");
}

const buffer = new ArrayBuffer(8);
const url = "https://example.com/files/My_Report-final.pdf";

/** A fake pdf.js document whose pages hold the given text items (strings, or arbitrary items). */
function document(pages: unknown[][], info?: unknown) {
	return {
		numPages: pages.length,
		getMetadata: async () => ({ info }),
		getPage: async (index: number) => ({ getTextContent: async () => ({ items: pages[index - 1] }) }),
	};
}
const item = (str?: string) => ({ str });

test("PDF config falls back to defaults for unusable roots and sections", async () => {
	assert.equal((await load()).loadPDFConfig().datalabTimeoutMs, 120_000);
	await assert.rejects(async () => (await load("{nope")).loadPDFConfig(), /Failed to parse/);
	for (const config of ['"text"', "null", "5", { pdf: "no" }, { pdf: null }]) {
		const loaded = (await load(config)).loadPDFConfig();
		assert.equal(loaded.provider, "auto", JSON.stringify(config));
		assert.equal(loaded.maxPages, 100);
	}
});

test("titles come from URLs, with arxiv ids and fallbacks", async () => {
	const pdf = await load();
	const dir = tempDir("pi-pdf-");
	mocks.getDocumentProxy.mockResolvedValue(document([[item("text")]]));
	const run = (target: string, filename?: string) =>
		pdf.extractPDFToMarkdown(buffer, target, { outputDir: dir, filename });
	assert.equal((await run("https://arxiv.org/pdf/2401.12345v2")).title, "arxiv 2401.12345");
	assert.equal((await run("https://arxiv.org/list/cs/new")).title, "new");
	assert.equal((await run("not a url")).title, "document");
	assert.equal((await run("https://example.com/")).title, "document");
	const named = await run("https://example.com/!!!.pdf");
	assert.match(named.outputPath, /document\.md$/);
	assert.match((await run(url, "custom.md")).outputPath, /custom\.md$/);
	assert.match((await run(url)).outputPath, /my-report-final\.md$/);
	assert.equal(pdf.isPDF("not a url"), false);
	assert.equal(pdf.isPDF("https://e.com/a.PDF"), true);
	assert.equal(pdf.isPDF("https://e.com/a", "application/pdf"), true);
});

test("unpdf extraction joins pages, marks page breaks and reports truncation", async () => {
	const pdf = await load({ pdf: { provider: "unpdf" } });
	const dir = tempDir("pi-pdf-");
	mocks.getDocumentProxy.mockResolvedValue(
		document(
			[
				[item("first  page"), item(), { notAString: 1 }],
				[item("   ")],
				[item("third"), item("page")],
				[item("fourth")],
			],
			{
				Title: "  Real Title ",
				Author: "An Author",
			},
		),
	);
	const out = await pdf.extractPDFToMarkdown(buffer, url, { outputDir: dir, maxPages: 3 });
	assert.equal(out.title, "Real Title");
	// @ts-expect-error -- untyped upstream test double
	assert.equal(out.pages, 4);
	assert.match(out.content, /> Pages: 4 \(extracted first 3\)/);
	assert.match(out.content, /> Author: An Author/);
	assert.match(out.content, /first page\n\n<!-- Page 3 -->\n\nthird page/);
	assert.match(out.content, /\*\[Truncated: Only first 3 of 4 pages extracted\]\*/);
	assert.equal(await readFile(out.outputPath, "utf8"), out.content);

	for (const info of [undefined, null, "string", { Title: 5, Author: 6 }]) {
		mocks.getDocumentProxy.mockResolvedValue(document([[item("x")]], info));
		const plain = await pdf.extractPDFToMarkdown(buffer, url, { outputDir: dir });
		assert.equal(plain.title, "My Report final");
		assert.doesNotMatch(plain.content, /Author:|Truncated/);
	}
	mocks.getDocumentProxy.mockResolvedValue(document([]));
	const empty = await pdf.extractPDFToMarkdown(buffer, url, { outputDir: dir, maxPages: Number.NaN });
	assert.doesNotMatch(empty.content, /> Pages:/);
	mocks.getDocumentProxy.mockResolvedValue(document([[item("x")], [item("y")]]));
	const fractional = await pdf.extractPDFToMarkdown(buffer, url, { outputDir: dir, maxPages: 1.9 });
	assert.match(fractional.content, /extracted first 1/);
	expect(mocks.getDocumentProxy).toHaveBeenCalled();
});

test("the endpoint, Datalab and Gemini providers run in order and pass options through", async () => {
	const pdf = await load();
	const dir = tempDir("pi-pdf-");
	const signal = new AbortController().signal;
	mocks.endpointAvailable.mockReturnValue(true);
	mocks.endpoint.mockResolvedValue({ markdown: "A\n<!-- Page 1 -->\nB\n<!-- Page 2 -->", pages: undefined });
	const viaEndpoint = await pdf.extractPDFToMarkdown(buffer, url, { outputDir: dir, signal });
	// @ts-expect-error -- untyped upstream test double
	assert.equal(viaEndpoint.pages, 2);
	expect(mocks.endpoint).toHaveBeenCalledWith(buffer, expect.objectContaining({ signal }));
	mocks.endpoint.mockResolvedValue({ markdown: "A", pages: 7 });
	// @ts-expect-error -- untyped upstream test double
	assert.equal((await pdf.extractPDFToMarkdown(buffer, url, { outputDir: dir })).pages, 7);

	mocks.endpointAvailable.mockReturnValue(false);
	mocks.datalabAvailable.mockReturnValue(true);
	mocks.datalab.mockResolvedValue({ markdown: "D", pages: 3 });
	const viaDatalab = await pdf.extractPDFToMarkdown(buffer, url, { outputDir: dir, signal });
	// @ts-expect-error -- untyped upstream test double
	assert.equal(viaDatalab.pages, 3);
	expect(mocks.datalab).toHaveBeenCalledWith(buffer, expect.objectContaining({ signal }));
	await pdf.extractPDFToMarkdown(buffer, url, { outputDir: dir });

	mocks.datalabAvailable.mockReturnValue(false);
	mocks.geminiAvailable.mockReturnValue(true);
	mocks.gemini.mockResolvedValue("G\n<!-- Page 1 -->");
	const viaGemini = await pdf.extractPDFToMarkdown(buffer, url, { outputDir: dir, signal, geminiTimeoutMs: 5 });
	// @ts-expect-error -- untyped upstream test double
	assert.equal(viaGemini.pages, 1);
	expect(mocks.gemini).toHaveBeenCalledWith(buffer, expect.objectContaining({ signal, timeoutMs: 5 }));
	await pdf.extractPDFToMarkdown(buffer, url, { outputDir: dir });
	expect(mocks.gemini).toHaveBeenLastCalledWith(buffer, expect.not.objectContaining({ timeoutMs: expect.anything() }));
});

test("provider failures fall back unless they are cancellations, credential errors or config errors", async () => {
	const pdf = await load();
	// Same module graph as the extractor, so `instanceof` sees the same class.
	const { CredentialResolutionError } = await import("../src/credential-source.ts");
	const dir = tempDir("pi-pdf-");
	mocks.getDocumentProxy.mockResolvedValue(document([[item("fallback text")]]));
	for (const available of [mocks.endpointAvailable, mocks.datalabAvailable, mocks.geminiAvailable])
		available.mockReturnValue(true);
	const failures: unknown[] = [new Error("boom"), "plain string", new Error("other")];
	for (const failure of failures) {
		for (const fn of [mocks.endpoint, mocks.datalab, mocks.gemini]) fn.mockRejectedValue(failure);
		const out = await pdf.extractPDFToMarkdown(buffer, url, { outputDir: dir });
		assert.match(out.content, /fallback text/);
	}
	const fatal: unknown[] = [
		new CredentialResolutionError("Datalab", "environment-empty"),
		new Error("Failed to parse /x/web-search.json: bad"),
	];
	for (const [fn, name] of [
		[mocks.endpoint, "endpoint"],
		[mocks.datalab, "datalab"],
		[mocks.gemini, "gemini"],
	] as const) {
		for (const failure of fatal) {
			for (const other of [mocks.endpoint, mocks.datalab, mocks.gemini]) other.mockRejectedValue(new Error("later"));
			for (const other of [mocks.endpointAvailable, mocks.datalabAvailable, mocks.geminiAvailable])
				other.mockReturnValue(false);
			({ endpoint: mocks.endpointAvailable, datalab: mocks.datalabAvailable, gemini: mocks.geminiAvailable })[
				name
			].mockReturnValue(true);
			fn.mockRejectedValue(failure);
			await assert.rejects(pdf.extractPDFToMarkdown(buffer, url, { outputDir: dir }), failure as Error);
		}
	}
	// A caller abort always wins, whatever the provider reported.
	for (const available of [mocks.endpointAvailable, mocks.datalabAvailable, mocks.geminiAvailable])
		available.mockReturnValue(true);
	const controller = new AbortController();
	controller.abort();
	for (const fn of [mocks.endpoint, mocks.datalab, mocks.gemini]) fn.mockRejectedValue(new Error("aborted"));
	await assert.rejects(pdf.extractPDFToMarkdown(buffer, url, { outputDir: dir, signal: controller.signal }), /aborted/);
});

test("provider endpoint without a configured endpoint is a clear error", async () => {
	const pdf = await load({ pdf: { provider: "endpoint" } });
	mocks.endpointAvailable.mockReturnValue(false);
	await assert.rejects(
		pdf.extractPDFToMarkdown(buffer, url, { outputDir: tempDir("pi-pdf-") }),
		/requires a configured pdf\.endpointUrl/,
	);
});

test("extraction defaults to the managed temp directory and shims a missing Promise.try", async () => {
	const tmp = tempDir("pi-pdf-tmp-");
	const savedTmp = process.env.TMPDIR;
	const descriptor = Object.getOwnPropertyDescriptor(Promise, "try");
	process.env.TMPDIR = tmp;
	Reflect.deleteProperty(Promise, "try");
	try {
		const pdf = await load({ pdf: { provider: "unpdf" } });
		mocks.getDocumentProxy.mockResolvedValue(document([[item("shimmed")]]));
		const out = await pdf.extractPDFToMarkdown(buffer, url);
		assert.ok(out.outputPath.startsWith(tmp));
		assert.equal(typeof (Promise as PromiseConstructor & { try?: unknown }).try, "function");
	} finally {
		if (savedTmp === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = savedTmp;
		if (descriptor) Object.defineProperty(Promise, "try", descriptor);
		else Reflect.deleteProperty(Promise, "try");
	}
});
