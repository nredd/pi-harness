/** The boilerplate every hosted search provider shares: config loading, credentials, transport and HTTP failures. */
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test, vi } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./harness.ts";

/** What one provider exposes to the shared checks. */
export interface ProviderContract {
	/** Module file below `src/`. */
	file: string;
	/** Exported search function, called as `search("q", { signal? })` unless `call` is given. */
	search: string;
	/** Exported `is<Provider>Available` function; it is what forces the config to load. */
	available: string;
	/** Config key and environment variable that carry the credential. */
	configKey: string;
	envKey: string;
	/** A JSON body the provider accepts as a successful response. */
	ok: unknown;
	/** Message patterns; a check is skipped when its pattern is absent. */
	missingKey?: RegExp;
	httpError?: RegExp;
	invalidJson?: RegExp;
	/** The provider works without a key, so config problems only surface when a search runs. */
	keyless?: boolean;
	/** The provider accepts any parseable config document, so a JSON array is not an error. */
	lenientConfig?: boolean;
	/** Extra config merged under the credential, for providers that need an endpoint or zone. */
	config?: Record<string, unknown>;
	/** Skip the generic transport-failure check for providers that classify transport errors themselves. */
	customTransport?: boolean;
	/** For providers that report a caller abort as `Aborted` and their own timeout as this message. */
	timedOut?: RegExp;
	/** Extra environment for every check. */
	env?: Record<string, string>;
	/** Custom invocation, when the search function takes more than a query. */
	call?: (mod: Record<string, any>, signal?: AbortSignal) => Promise<unknown>;
}

const KEY = "secret-key-123";

/** Register the shared checks for one provider. */
export function defineProviderContract(contract: ProviderContract): void {
	const { file, search, available, configKey, envKey } = contract;
	const invoke = (mod: Record<string, any>, signal?: AbortSignal) =>
		contract.call ? contract.call(mod, signal) : mod[search]("q", { signal });
	const load = async (key: string | null = KEY) => {
		withConfig(contract.config ?? {}, { ...contract.env, [envKey]: key ?? undefined });
		return freshImport(file);
	};

	if (contract.keyless) {
		test(`${file}: config problems surface when a search runs`, async () => {
			withConfig(undefined, contract.env);
			stubFetch(json(contract.ok));
			assert.ok(await invoke(await freshImport(file)));
			withConfig("{nope", contract.env);
			await assert.rejects(invoke(await freshImport(file)), /Failed to parse .*web-search\.json/);
			withConfig("[1]", contract.env);
			await assert.rejects(invoke(await freshImport(file)), /expected a JSON object/);
			const dir = withConfig({ ...contract.config }, contract.env);
			const mod = await freshImport(file);
			await invoke(mod);
			rmSync(`${dir}/web-search.json`);
			await invoke(mod);
		});
	} else
		test(`${file}: config is absent, malformed, not an object, or cached`, async () => {
			withConfig(undefined, contract.env);
			assert.equal((await freshImport(file))[available](), false);
			withConfig("{nope", contract.env);
			const malformed = await freshImport(file);
			assert.throws(() => malformed[available](), /Failed to parse .*web-search\.json/);
			if (!contract.lenientConfig) {
				withConfig("[1]", contract.env);
				const array = await freshImport(file);
				assert.throws(() => array[available](), /expected a JSON object/);
			}
			const dir = withConfig({ ...contract.config, [configKey]: "cfg-key" }, contract.env);
			const ok = await freshImport(file);
			assert.equal(ok[available](), true);
			rmSync(`${dir}/web-search.json`);
			assert.equal(ok[available](), true);
		});

	if (contract.missingKey) {
		test(`${file}: a missing key explains where to set it`, async () => {
			const mod = await load(null);
			await assert.rejects(invoke(mod), contract.missingKey as RegExp);
		});
	}

	test(`${file}: a successful response resolves, with and without a caller signal`, async () => {
		const mod = await load();
		stubFetch(json(contract.ok));
		await invoke(mod);
		await invoke(mod, new AbortController().signal);
		// Without options at all, so the default argument is taken.
		if (!contract.call) await mod[search]("q");
	});

	if (!contract.customTransport)
		test(`${file}: transport failures are rethrown, redacted and classified`, async () => {
			const mod = await load();
			const plain = new Error("socket hang up");
			stubFetch(plain);
			await assert.rejects(invoke(mod), (error) => error === plain);
			stubFetch(new Error(`leaked ${KEY} here`));
			await assert.rejects(invoke(mod), (error: Error) => !error.message.includes(KEY) && error.name === "Error");
			stubFetch(new DOMException(`The operation was aborted: ${KEY}`, "AbortError"));
			await assert.rejects(invoke(mod), (error: Error) => error.name === "AbortError" && !error.message.includes(KEY));
			stubFetch(() => {
				throw `text ${KEY}`;
			});
			await assert.rejects(invoke(mod), (error: Error) => error instanceof Error && !error.message.includes(KEY));
		});

	if (contract.httpError) {
		test(`${file}: HTTP errors keep the status and drop the credential`, async () => {
			const mod = await load();
			stubFetch(new Response(`denied ${KEY} token`, { status: 401 }));
			await assert.rejects(invoke(mod), (error: Error) => {
				assert.match(error.message, contract.httpError as RegExp);
				assert.doesNotMatch(error.message, new RegExp(KEY));
				return true;
			});
		});
	}

	if (contract.invalidJson) {
		test(`${file}: a non-JSON body is reported as invalid JSON`, async () => {
			const mod = await load();
			stubFetch(new Response("not json", { status: 200 }));
			await assert.rejects(invoke(mod), contract.invalidJson as RegExp);
		});
	}
}

/** The transport checks of providers that turn a caller abort into `Aborted` and a timeout into their own message. */
export function defineClassifiedTransportContract(contract: ProviderContract & { timedOut: RegExp }): void {
	const { file, search, envKey } = contract;
	const invoke = (mod: Record<string, any>, signal?: AbortSignal) =>
		contract.call ? contract.call(mod, signal) : mod[search]("q", { signal });
	const load = async () => {
		withConfig(contract.config ?? {}, { ...contract.env, [envKey]: KEY });
		return freshImport(file);
	};
	test(`${file}: transport failures are rethrown, redacted and attributed to the caller or the timeout`, async () => {
		const mod = await load();
		const plain = new Error("socket hang up");
		stubFetch(plain);
		await assert.rejects(invoke(mod), (error) => error === plain);
		stubFetch(new Error(`leaked ${KEY} here`));
		await assert.rejects(invoke(mod), (error: Error) => !error.message.includes(KEY) && error.name === "Error");
		stubFetch(() => {
			throw `text ${KEY}`;
		});
		await assert.rejects(invoke(mod), (error: Error) => error instanceof Error && !error.message.includes(KEY));
		const controller = new AbortController();
		stubFetch(() => {
			controller.abort();
			throw new DOMException("aborted", "AbortError");
		});
		await assert.rejects(invoke(mod, controller.signal), /^Error: Aborted$/);
		stubFetch(new DOMException("timed out", "TimeoutError"));
		await assert.rejects(invoke(mod), contract.timedOut);
		stubFetch(() =>
			Object.assign(new Response("{}", { status: 200 }), {
				json: async () => {
					throw new DOMException("body timed out", "TimeoutError");
				},
			}),
		);
		await assert.rejects(invoke(mod), contract.timedOut);
	});

	test(`${file}: a provider timeout that already fired is reported as a timeout`, async () => {
		const mod = await load();
		vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
		stubFetch(new Error("generic"));
		await assert.rejects(invoke(mod), contract.timedOut);
	});
}
