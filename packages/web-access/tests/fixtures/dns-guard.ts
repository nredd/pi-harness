/**
 * Guards the DNS paths used by these tests on Node and Bun.
 * It does not see `dns.resolve*`, `dns.promises.lookup` outside the mock, redirects followed by Bun,
 * or child processes.
 *
 * The SSRF check asks `node:dns/promises`, which `setup.ts` mocks with {@link lookup}: a fixed public address
 * for every name. The guarded paths (`net`, `http`, and the initial URL of an unstubbed `fetch`) refuse public
 * names and fail the test that tried them. A test that needs a failing lookup uses a name under `.invalid`.
 */
import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
import { isIP } from "node:net";

/** The address every planned lookup answers with. */
export const PUBLIC_ADDRESS = "93.184.216.34";

const refused: string[] = [];

function notFound(host: string, message = `getaddrinfo ENOTFOUND ${host}`): Error {
	return Object.assign(new Error(message), { code: "ENOTFOUND", syscall: "getaddrinfo", hostname: host });
}

/** `lookup` of `node:dns/promises` for the code under test. */
export async function lookup(host: string): Promise<dns.LookupAddress[]> {
	if (host.endsWith(".invalid")) throw notFound(host);
	return [{ address: PUBLIC_ADDRESS, family: 4 }];
}

/** The error for a public name, or undefined for an address or a loopback name, which need no DNS. */
function refuse(host: string): Error | undefined {
	const name = host.replace(/^\[|\]$/g, "");
	if (!name || isIP(name) || name === "localhost" || name.endsWith(".localhost")) return undefined;
	if (name.endsWith(".invalid")) return notFound(name);
	refused.push(name);
	return notFound(name, `DNS GUARD: a test asked the real resolver for '${name}'. Stub the request instead.`);
}

/** Refuse public names in `dns.lookup`, which `net`, `http` and Node's `fetch` use, and in Bun's native `fetch`. */
export function installDnsGuard(): void {
	const realLookup = dns.lookup as (...args: unknown[]) => void;
	dns.lookup = ((host: string, ...rest: unknown[]) => {
		const error = refuse(String(host ?? ""));
		if (!error) return realLookup(host, ...rest);
		process.nextTick(rest.at(-1) as (error: Error) => void, error);
	}) as typeof dns.lookup;
	syncBuiltinESMExports();
	if (!process.versions.bun) return;
	const realFetch = globalThis.fetch;
	globalThis.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
		const [input, init] = args;
		const error = refuse(new URL(input instanceof Request ? input.url : input).hostname);
		if (error) throw Object.assign(new TypeError("fetch failed"), { cause: error });
		return realFetch(input, init);
	}, realFetch);
}

/** Fail when a public name was refused since the last call, even if the code under test swallowed the error. */
export function assertNoRefusedLookups(): void {
	const hosts = refused.splice(0);
	if (hosts.length > 0)
		throw new Error(`DNS GUARD: a test asked the real resolver for ${hosts.map((host) => `'${host}'`).join(", ")}`);
}
