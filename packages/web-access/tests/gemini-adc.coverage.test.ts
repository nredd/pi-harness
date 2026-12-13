import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import { freshImport, json, stubFetch, tempDir, withConfig } from "./fixtures/harness.ts";

type Mod = typeof import("../src/gemini-adc.ts");

const world = { biosVendor: null as string | null };
const CLEAN_ENV = {
	GOOGLE_APPLICATION_CREDENTIALS: undefined,
	GOOGLE_CLOUD_PROJECT: undefined,
	GCLOUD_PROJECT: undefined,
	GOOGLE_CLOUD_LOCATION: undefined,
	GOOGLE_GEMINI_BASE_URL: undefined,
	GEMINI_API_KEY: undefined,
	GCE_METADATA_HOST: undefined,
	METADATA_SERVER_DETECTION: "none",
};

beforeEach(() => {
	world.biosVendor = null;
	vi.doMock("node:fs", async (importOriginal) => {
		const actual = await importOriginal<typeof import("node:fs")>();
		return {
			...actual,
			readFileSync: (path: unknown, ...rest: unknown[]) => {
				if (path === "/sys/class/dmi/id/bios_vendor") {
					if (world.biosVendor === null) throw new Error("ENOENT");
					return world.biosVendor;
				}
				return (actual.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
			},
		};
	});
});

afterEach(() => {
	vi.doUnmock("node:fs");
});

/** Fresh module with a config and a home directory that holds no ADC file. */
async function setup(config?: unknown, env: Record<string, string | undefined> = {}) {
	const home = tempDir("pi-adc-home-");
	withConfig(config, { ...CLEAN_ENV, HOME: home, ...env });
	return { home, mod: await freshImport<Mod>("gemini-adc.ts") };
}

function adcFile(content: unknown): string {
	const path = join(tempDir("pi-adc-file-"), "adc.json");
	writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
	return path;
}

const USER_FILE = { type: "authorized_user", client_id: "id", client_secret: "secret", refresh_token: "refresh" };
const token = (access_token = "tok", extra: Record<string, unknown> = {}) => json({ access_token, ...extra });

test("config: missing, invalid and non-object files", async () => {
	assert.equal((await setup()).mod.isAdcAuthSelected(), false);
	const bad = await setup("{nope");
	assert.throws(() => bad.mod.isAdcAuthSelected(), /Failed to parse .*web-search\.json/);
	const array = await setup("[]");
	assert.throws(() => array.mod.isAdcAuthSelected(), /config root must be an object/);
	const nul = await setup("null");
	assert.throws(() => nul.mod.isAdcAuthSelected(), /config root must be an object/);
});

test("config is parsed once", async () => {
	const { mod } = await setup({ geminiAuth: " ADC " });
	assert.equal(mod.isAdcAuthSelected(), true);
	assert.equal(mod.isAdcAuthSelected(), true);
});

test("project and location prefer config, then environment, ignoring blanks", async () => {
	const configured = await setup(
		{ geminiProject: " cfg-proj ", geminiLocation: "cfg-loc" },
		{ GOOGLE_CLOUD_PROJECT: "env-proj", GOOGLE_CLOUD_LOCATION: "env-loc" },
	);
	assert.equal(configured.mod.getAdcProject(), "cfg-proj");
	assert.equal(configured.mod.getAdcLocation(), "cfg-loc");
	const env = await setup(
		{ geminiProject: "  ", geminiLocation: 3 },
		{ GOOGLE_CLOUD_PROJECT: " env-proj ", GOOGLE_CLOUD_LOCATION: " env-loc " },
	);
	assert.equal(env.mod.getAdcProject(), "env-proj");
	assert.equal(env.mod.getAdcLocation(), "env-loc");
	const legacy = await setup({}, { GCLOUD_PROJECT: "legacy" });
	assert.equal(legacy.mod.getAdcProject(), "legacy");
	assert.equal(legacy.mod.getAdcLocation(), null);
	assert.equal((await setup({}, { GOOGLE_CLOUD_PROJECT: "  " })).mod.getAdcProject(), null);
});

test("vertex helpers", async () => {
	const { mod } = await setup();
	assert.equal(
		mod.getVertexApiBase("my proj", "us/east"),
		"https://aiplatform.googleapis.com/v1/projects/my%20proj/locations/us%2Feast/publishers/google",
	);
	assert.equal(mod.isVertexHost("https://aiplatform.googleapis.com"), true);
	assert.equal(mod.isVertexHost("https://example.com"), false);
});

const ADC_CONFIG = { geminiAuth: "adc", geminiProject: "p", geminiLocation: "l" };

test("isGeminiAdcAvailable requires adc selection, project and location, and yields to keys and base urls", async () => {
	const file = adcFile(USER_FILE);
	const env = { GOOGLE_APPLICATION_CREDENTIALS: file };
	assert.equal((await setup({}, env)).mod.isGeminiAdcAvailable(), false);
	assert.equal((await setup({ ...ADC_CONFIG, geminiApiKey: " k " }, env)).mod.isGeminiAdcAvailable(), false);
	assert.equal((await setup({ ...ADC_CONFIG, geminiApiKey: " " }, env)).mod.isGeminiAdcAvailable(), true);
	assert.equal((await setup(ADC_CONFIG, { ...env, GEMINI_API_KEY: "k" })).mod.isGeminiAdcAvailable(), false);
	assert.equal(
		(await setup(ADC_CONFIG, { ...env, GOOGLE_GEMINI_BASE_URL: "https://x" })).mod.isGeminiAdcAvailable(),
		false,
	);
	assert.equal((await setup({ ...ADC_CONFIG, geminiBaseUrl: "https://x" }, env)).mod.isGeminiAdcAvailable(), false);
	assert.equal((await setup({ ...ADC_CONFIG, geminiBaseUrl: " " }, env)).mod.isGeminiAdcAvailable(), true);
	assert.equal((await setup({ ...ADC_CONFIG, geminiBaseUrl: 3 }, env)).mod.isGeminiAdcAvailable(), true);
	assert.equal((await setup({ geminiAuth: "adc", geminiLocation: "l" }, env)).mod.isGeminiAdcAvailable(), false);
	assert.equal((await setup({ geminiAuth: "adc", geminiProject: "p" }, env)).mod.isGeminiAdcAvailable(), false);
});

test("isGeminiAdcAvailable falls back to the metadata server only without an explicit credential path", async () => {
	const missing = join(tempDir("pi-adc-none-"), "nope.json");
	assert.equal(
		(await setup(ADC_CONFIG, { GOOGLE_APPLICATION_CREDENTIALS: missing })).mod.isGeminiAdcAvailable(),
		false,
	);
	assert.equal((await setup(ADC_CONFIG)).mod.isGeminiAdcAvailable(), false);
	assert.equal(
		(
			await setup(ADC_CONFIG, { METADATA_SERVER_DETECTION: undefined, GCE_METADATA_HOST: "meta" })
		).mod.isGeminiAdcAvailable(),
		true,
	);
	world.biosVendor = "Google";
	assert.equal((await setup(ADC_CONFIG, { METADATA_SERVER_DETECTION: undefined })).mod.isGeminiAdcAvailable(), true);
	world.biosVendor = "Other";
	assert.equal((await setup(ADC_CONFIG, { METADATA_SERVER_DETECTION: undefined })).mod.isGeminiAdcAvailable(), false);
	world.biosVendor = null;
	assert.equal((await setup(ADC_CONFIG, { METADATA_SERVER_DETECTION: undefined })).mod.isGeminiAdcAvailable(), false);
	world.biosVendor = "Google";
	assert.equal((await setup(ADC_CONFIG, { METADATA_SERVER_DETECTION: " NONE " })).mod.isGeminiAdcAvailable(), false);
});

test("authorized_user credentials are exchanged for a token that is cached and redacted", async () => {
	const { mod } = await setup(ADC_CONFIG, { GOOGLE_APPLICATION_CREDENTIALS: adcFile(USER_FILE) });
	assert.equal(mod.redactAdcToken("before tok"), "before tok");
	const calls = stubFetch(token("tok", { expires_in: 3600 }));
	const signal = new AbortController().signal;
	assert.equal(await mod.getAdcAccessToken(signal), "tok");
	assert.equal(await mod.getAdcAccessToken(), "tok");
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, "https://oauth2.googleapis.com/token");
	assert.equal(calls[0].init?.signal, signal);
	const body = calls[0].init?.body as URLSearchParams;
	assert.equal(body.get("grant_type"), "refresh_token");
	assert.equal(body.get("client_id"), "id");
	assert.equal(body.get("client_secret"), "secret");
	assert.equal(body.get("refresh_token"), "refresh");
	assert.doesNotMatch(mod.redactAdcToken("value tok end"), /tok/);
	mod.clearAdcTokenCache();
	assert.equal(mod.redactAdcToken("value tok end"), "value tok end");
	await mod.getAdcAccessToken();
	assert.equal(calls.length, 2);
});

test("a credential file without a type is authorized_user", async () => {
	const { type: _type, ...untyped } = USER_FILE;
	const { mod } = await setup(ADC_CONFIG, { GOOGLE_APPLICATION_CREDENTIALS: adcFile(untyped) });
	stubFetch(token("tok2", { expires_in: 1 }));
	assert.equal(await mod.getAdcAccessToken(), "tok2");
	// A tiny lifetime is clamped to the 60s floor, so the token is still cached.
	const calls = stubFetch(token("other"));
	assert.equal(await mod.getAdcAccessToken(), "tok2");
	assert.equal(calls.length, 0);
});

test("service account credentials sign a JWT assertion", async () => {
	const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
	const file = adcFile({ type: "service_account", client_email: "sa@example.test", private_key: pem });
	const { mod } = await setup(ADC_CONFIG, { GOOGLE_APPLICATION_CREDENTIALS: file });
	const calls = stubFetch(token("sa-token"));
	assert.equal(await mod.getAdcAccessToken(), "sa-token");
	assert.equal(calls[0].url, "https://oauth2.googleapis.com/token");
	const body = calls[0].init?.body as URLSearchParams;
	assert.equal(body.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
	const [header, claims, signature] = (body.get("assertion") as string).split(".");
	assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), { alg: "RS256", typ: "JWT" });
	const parsed = JSON.parse(Buffer.from(claims, "base64url").toString());
	assert.equal(parsed.iss, "sa@example.test");
	assert.equal(parsed.exp - parsed.iat, 3600);
	assert.ok(signature.length > 0);
});

test("service account exchange failures are classified like user exchanges", async () => {
	const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
	const file = adcFile({ type: "service_account", client_email: "sa@example.test", private_key: pem });
	const { mod } = await setup(ADC_CONFIG, { GOOGLE_APPLICATION_CREDENTIALS: file });
	stubFetch(new Response("denied", { status: 401 }));
	await assert.rejects(mod.getAdcAccessToken(), (error: Error) => error.name === "CredentialResolutionError");
	stubFetch(new Response("busy", { status: 503 }));
	await assert.rejects(mod.getAdcAccessToken(), /token exchange failed \(503\): busy/);
});

test("service account honours a custom token_uri", async () => {
	const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
	const file = adcFile({
		type: "service_account",
		client_email: "sa@example.test",
		private_key: pem,
		private_key_id: "kid",
		token_uri: "https://token.example.test/t",
		universe_domain: "googleapis.com",
	});
	const { mod } = await setup(ADC_CONFIG, { GOOGLE_APPLICATION_CREDENTIALS: file });
	const calls = stubFetch(token());
	await mod.getAdcAccessToken();
	assert.equal(calls[0].url, "https://token.example.test/t");
});

test("credential files are validated", async () => {
	const cases: [string | unknown, RegExp][] = [
		["{nope", /Failed to parse Google Application Default Credentials file at .*: /],
		["[]", /credential root must be an object/],
		["null", /credential root must be an object/],
		[{ ...USER_FILE, client_secret: " " }, /authorized_user file is missing client_secret/],
		[{ ...USER_FILE, client_id: 3 }, /missing client_id/],
		[{ type: "service_account", client_email: "e" }, /service_account file is missing private_key/],
		[{ type: "external_account" }, /unsupported credential type "external_account"/],
	];
	for (const [content, pattern] of cases) {
		const { mod } = await setup(ADC_CONFIG, { GOOGLE_APPLICATION_CREDENTIALS: adcFile(content) });
		await assert.rejects(mod.getAdcAccessToken(), pattern);
	}
	const missing = join(tempDir("pi-adc-none-"), "nope.json");
	const { mod } = await setup(ADC_CONFIG, { GOOGLE_APPLICATION_CREDENTIALS: missing });
	await assert.rejects(mod.getAdcAccessToken(), /file not found at/);
});

test("the default credential path lives under the home directory", async () => {
	const { home, mod } = await setup(ADC_CONFIG);
	await assert.rejects(mod.getAdcAccessToken(), (error: Error) =>
		error.message.includes(join(home, ".config", "gcloud")),
	);
});

test("token exchange failures separate rejected credentials from transient errors", async () => {
	const { CredentialResolutionError } = await import("../src/credential-source.ts");
	const { mod } = await setup(ADC_CONFIG, { GOOGLE_APPLICATION_CREDENTIALS: adcFile(USER_FILE) });
	const { CredentialResolutionError: Fresh } = await import("../src/credential-source.ts");
	for (const status of [400, 401, 403]) {
		stubFetch(new Response("denied", { status }));
		await assert.rejects(mod.getAdcAccessToken(), (error: Error) => error.name === "CredentialResolutionError");
	}
	stubFetch(new Response("x".repeat(500), { status: 500 }));
	await assert.rejects(mod.getAdcAccessToken(), (error: Error) => {
		assert.match(error.message, /^Gemini ADC token exchange failed \(500\): x{300}$/);
		return !(error instanceof CredentialResolutionError) && !(error instanceof Fresh);
	});
});

test("token responses are validated", async () => {
	const { mod } = await setup(ADC_CONFIG, { GOOGLE_APPLICATION_CREDENTIALS: adcFile(USER_FILE) });
	const cases: [Response, RegExp][] = [
		[new Response("{nope"), /returned invalid JSON/],
		[new Response("[]"), /returned a non-object response/],
		[json({}), /returned no access_token/],
		[json({ access_token: "  " }), /returned no access_token/],
		[json({ access_token: "t", expires_in: "soon" }), /returned invalid expires_in/],
	];
	for (const [reply, pattern] of cases) {
		stubFetch(reply);
		await assert.rejects(mod.getAdcAccessToken(), pattern);
	}
});

test("on GCP without a credential file the metadata server supplies the token", async () => {
	const { mod } = await setup(ADC_CONFIG, {
		METADATA_SERVER_DETECTION: undefined,
		GCE_METADATA_HOST: "http://meta.test///",
	});
	const calls = stubFetch(token("meta-token"));
	assert.equal(await mod.getAdcAccessToken(), "meta-token");
	assert.equal(calls[0].url, "http://meta.test/computeMetadata/v1/instance/service-accounts/default/token");
	assert.deepEqual(calls[0].init?.headers, { "Metadata-Flavor": "Google" });
	assert.equal(calls[0].init?.redirect, "error");
});

test("the default metadata host is used when none is configured", async () => {
	world.biosVendor = "Google LLC";
	const { mod } = await setup(ADC_CONFIG, { METADATA_SERVER_DETECTION: undefined });
	const calls = stubFetch(token());
	await mod.getAdcAccessToken();
	assert.match(calls[0].url, /^http:\/\/metadata\.google\.internal\/computeMetadata/);
});

test("metadata server failures", async () => {
	const { mod } = await setup(ADC_CONFIG, { METADATA_SERVER_DETECTION: undefined, GCE_METADATA_HOST: "meta" });
	stubFetch(new Error("offline"));
	await assert.rejects(mod.getAdcAccessToken(), /metadata server token request failed: offline/);
	stubFetch(Object.assign(new Error("x"), { message: "" }));
	await assert.rejects(mod.getAdcAccessToken(), /metadata server token request failed: $/);
	for (const status of [401, 403]) {
		stubFetch(new Response("no", { status }));
		await assert.rejects(mod.getAdcAccessToken(), (error: Error) => error.name === "CredentialResolutionError");
	}
	stubFetch(new Response("y".repeat(400), { status: 500 }));
	await assert.rejects(mod.getAdcAccessToken(), /\(HTTP 500\): y{300}$/);
});

test("metadata fetch rejections that are not Errors are stringified", async () => {
	const { mod } = await setup(ADC_CONFIG, { METADATA_SERVER_DETECTION: undefined, GCE_METADATA_HOST: "meta" });
	vi.stubGlobal("fetch", async () => {
		throw "plain failure";
	});
	await assert.rejects(mod.getAdcAccessToken(), /metadata server token request failed: plain failure/);
});
