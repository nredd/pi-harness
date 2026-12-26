import assert from "node:assert/strict";
import { lookup } from "node:dns/promises";
import { createServer } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { expect, test } from "vitest";
import { validateRemoteUrl } from "../src/ssrf-protection.ts";
import { assertNoRefusedLookups, PUBLIC_ADDRESS } from "./fixtures/dns-guard.ts";

test("the SSRF check gets a fixed public address, and an .invalid name fails", async () => {
	assert.deepEqual(await lookup("example.com", { all: true }), [{ address: PUBLIC_ADDRESS, family: 4 }]);
	assert.equal((await validateRemoteUrl("https://example.com/a")).hostname, "example.com");
	await assert.rejects(
		validateRemoteUrl("https://missing.invalid/"),
		/Failed to resolve missing\.invalid: getaddrinfo ENOTFOUND missing\.invalid/,
	);
	assertNoRefusedLookups();
});

test("an unstubbed request to a public name fails and names the host", async () => {
	await assert.rejects(fetch("https://fetch.example.com/"), (error: Error) => {
		assert.match(String(error.cause), /DNS GUARD: .*'fetch\.example\.com'/);
		return true;
	});
	const error = await new Promise<Error>((resolve) => connect(443, "socket.example.com").once("error", resolve));
	assert.match(error.message, /DNS GUARD: .*'socket\.example\.com'/);
	// The code under test may swallow both errors, so the hook in `setup.ts` fails the test as well.
	assert.throws(assertNoRefusedLookups, /'fetch\.example\.com', 'socket\.example\.com'/);
	assertNoRefusedLookups();
});

test("loopback names and addresses still connect", async ({ onTestFinished }) => {
	const server = createServer((_request, response) => response.end("local"));
	onTestFinished(() => void server.close());
	await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
	const { port } = server.address() as AddressInfo;
	expect(await (await fetch(`http://localhost:${port}/`)).text()).toBe("local");
});
