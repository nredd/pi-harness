import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { readPDFResponseBuffer } from "../src/extract.ts";
import { runNode } from "./fixtures/run-node.ts";

const pdfModuleUrl = new URL("../src/pdf-extract.ts", import.meta.url).href;

test("pdf.enabled defaults to true and accepts false", async () => {
	assert.equal((await readConfig(undefined)).enabled, true);
	assert.equal((await readConfig({ pdf: { enabled: false } })).enabled, false);
	assert.equal((await readConfig({ pdf: { enabled: "false" } })).enabled, true);
});

test("pdf config reloads after the config file changes", async () => {
	assert.deepEqual(await readConfigSequence([{ pdf: { enabled: false } }, { pdf: { enabled: true } }]), [false, true]);
});

test("pdf.maxSizeMB defaults to 20 and accepts values through 50", async () => {
	assert.equal((await readConfig(undefined)).maxSizeMB, 20);
	assert.equal((await readConfig({ pdf: { maxSizeMB: 30 } })).maxSizeMB, 30);
	assert.equal((await readConfig({ pdf: { maxSizeMB: 50 } })).maxSizeMB, 50);
});

test("pdf.maxSizeMB caps values above 50 and rejects invalid values", async () => {
	assert.equal((await readConfig({ pdf: { maxSizeMB: 80 } })).maxSizeMB, 50);
	assert.equal((await readConfig({ pdf: { maxSizeMB: 0 } })).maxSizeMB, 20);
	assert.equal((await readConfig({ pdf: { maxSizeMB: -1 } })).maxSizeMB, 20);
	assert.equal((await readConfig({ pdf: { maxSizeMB: "50" } })).maxSizeMB, 20);
});

test("pdf.maxPages defaults to 100 and accepts positive integer values", async () => {
	assert.equal((await readConfig(undefined)).maxPages, 100);
	assert.equal((await readConfig({ pdf: { maxPages: 25 } })).maxPages, 25);
	assert.equal((await readConfig({ pdf: { maxPages: 2.8 } })).maxPages, 2);
	assert.equal((await readConfig({ pdf: { maxPages: 0 } })).maxPages, 100);
	assert.equal((await readConfig({ pdf: { maxPages: -1 } })).maxPages, 100);
	assert.equal((await readConfig({ pdf: { maxPages: "25" } })).maxPages, 100);
});

test("pdf.provider defaults to auto and validates explicit providers", async () => {
	assert.equal((await readConfig(undefined)).provider, "auto");
	assert.equal((await readConfig({ pdf: { provider: "gemini" } })).provider, "gemini");
	assert.equal((await readConfig({ pdf: { provider: "datalab" } })).provider, "datalab");
	assert.equal((await readConfig({ pdf: { provider: "unpdf" } })).provider, "unpdf");
	assert.equal((await readConfig({ pdf: { provider: "endpoint" } })).provider, "endpoint");
	assert.equal((await readConfig({ pdf: { provider: "gemini2" } })).provider, "auto");
});

test("pdf.datalabMode defaults to balanced and validates modes", async () => {
	assert.equal((await readConfig(undefined)).datalabMode, "balanced");
	assert.equal((await readConfig({ pdf: { datalabMode: "fast" } })).datalabMode, "fast");
	assert.equal((await readConfig({ pdf: { datalabMode: "accurate" } })).datalabMode, "accurate");
	assert.equal((await readConfig({ pdf: { datalabMode: "ultra" } })).datalabMode, "balanced");
});

test("pdf.datalabTimeoutMs defaults to 120000 and caps at 300000", async () => {
	assert.equal((await readConfig(undefined)).datalabTimeoutMs, 120000);
	assert.equal((await readConfig({ pdf: { datalabTimeoutMs: 5000 } })).datalabTimeoutMs, 5000);
	assert.equal((await readConfig({ pdf: { datalabTimeoutMs: 999999 } })).datalabTimeoutMs, 300000);
	assert.equal((await readConfig({ pdf: { datalabTimeoutMs: -1 } })).datalabTimeoutMs, 120000);
});

test("PDF streamed byte enforcement allows the exact limit", async () => {
	const bytes = Uint8Array.from([1, 2]);
	const maxSizeMB = bytes.byteLength / 1024 / 1024;
	const response = new Response(bytes, {
		headers: { "content-type": "application/pdf" },
	});

	const buffer = await readPDFResponseBuffer(response, maxSizeMB);
	assert.deepEqual(new Uint8Array(buffer), bytes);
});

test("PDF streamed byte enforcement rejects a headerless response above the limit", async () => {
	const maxSizeMB = 2 / 1024 / 1024;
	const response = new Response(Uint8Array.from([1, 2, 3]), {
		headers: { "content-type": "application/pdf" },
	});

	await assert.rejects(readPDFResponseBuffer(response, maxSizeMB), /PDF exceeds configured pdf\.maxSizeMB limit/);
});

async function readConfig(config) {
	return await readConfigSequence([config]);
}

async function readConfigSequence(configs) {
	const configDir = mkdtempSync(join(tmpdir(), "pi-web-access-pdf-config-"));
	try {
		const child = await runNode(["--input-type=module"], {
			input: `
				import { writeFileSync } from "node:fs";
				import { join } from "node:path";
				process.env.PI_CODING_AGENT_DIR = ${JSON.stringify(configDir)};
				delete process.env.DATALAB_MODE;
				const configs = ${JSON.stringify(configs)};
				const { loadPDFConfig } = await import(${JSON.stringify(pdfModuleUrl)});
				const values = [];
				for (const config of configs) {
					if (config !== null) writeFileSync(join(${JSON.stringify(configDir)}, "web-search.json"), JSON.stringify(config));
					values.push(loadPDFConfig().enabled);
				}
				if (configs.length === 1) console.log(JSON.stringify(loadPDFConfig()));
				else console.log(JSON.stringify(values));
			`,
			encoding: "utf8",
			env: { ...process.env, PI_CODING_AGENT_DIR: configDir },
		});
		assert.equal(child.status, 0, child.stderr);
		return JSON.parse(child.stdout.trim());
	} finally {
		rmSync(configDir, { recursive: true, force: true });
	}
}
