// The test lock extends the byte-pinned upstream install lock with Pi digests. Only `pi-coding-agent`'s is
// tied to the reviewed release pin; the other seven are checked for consistency with the lock, not provenance.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const directory = new URL("../fixtures/stock-pi/", import.meta.url);
const read = (name) => readFileSync(new URL(name, directory));
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const digests = {
	"pi-agent-core":
		"56f9c83723045bebd80fde157a80876d23dde04133c86efc8d5f8640c63f039be7949b833fa0e71836b4b5e92cc1727a73895048c3aea21abbbea49a5dec1dff",
	"pi-ai":
		"f4a09b2a85efe9aefd6c1bad2d77c7d2a4a1364a55a351f81d2258b76bddd634ef8bc51951bf53a42a33cbd932767f896c0296d9ee902792c2174bdec8fcdda9",
	"pi-codemode":
		"0163eebc205728542fa10218634a3e9f1dbff45e6faaf7aa79eb5197dcea2d8b2c22a6484ecd5860b7c12979d805379ba7fa5b1c4fee085efc15b668493f4040",
	"pi-coding-agent":
		"92d1374739183e32a8c4900e53a72d8518c4f41b51984be1101f4b08f0b24018d97d081f95c04b08757a6dff9df8d8364719b9ae0f9b918b919260dc8011f8a0",
	"pi-mcp":
		"636537dea5f7f7cae1bc0841e04a2451894e19391bab6a4d1deeed6c8766d685fabc6416d83fd713919c5f813ca996807b14047b76430530552cb96a47825103",
	"pi-schema":
		"28a61ba0d587b95d17e3b079bd223efcbe59d34c6fc3e42ffc610c5fe2f0cc384fc99480dae5625b9529f30f62367eaacac99c3e4bec485f68c0d39630da688f",
	"pi-telemetry":
		"309830db53cb717465d86bb5ccb4a0218f3324806e9bbf3e2b9e3cfaa6394c85ee1438eb224f48c8c88b92c6e91ab034b22b7de1114f01250295ff10487461c0",
	"pi-tui":
		"fb9bf7b34053bf3fef66c99c6069a866a8c756b819a0288ca1e8165391a6b2ddb0defa1183094ffc411df0b6d1ebe128eb10642e15ae48bc036f970cf70169ab",
};

test("stock test lock preserves the pinned upstream graph and its recorded Pi digests", () => {
	const pin = JSON.parse(readFileSync(new URL("../../../release/upstream/pi-1.9.0.json", import.meta.url)));
	assert.equal(sha256(read("package.json")), pin.assets["pi-coding-agent-install-package.json"].sha256);
	assert.equal(
		sha256(read("upstream-package-lock.json")),
		pin.assets["pi-coding-agent-install-package-lock.json"].sha256,
	);
	assert.equal(digests["pi-coding-agent"], pin.npm.sha512);
	const upstream = JSON.parse(read("upstream-package-lock.json"));
	const actual = JSON.parse(read("package-lock.json"));
	for (const [name, digest] of Object.entries(digests)) {
		const entry = upstream.packages[`node_modules/@earendil-works/${name}`];
		assert.equal(entry.version, "1.9.0");
		assert.equal(entry.resolved, `https://registry.npmjs.org/@earendil-works/${name}/-/${name}-1.9.0.tgz`);
		assert.equal(entry.integrity, undefined);
		entry.integrity = `sha512-${Buffer.from(digest, "hex").toString("base64")}`;
	}
	// Root manifest edits (npm alias dependency, root override) must break the byte pin npm reads.
	const manifestPinned = (bytes) => sha256(bytes) === pin.assets["pi-coding-agent-install-package.json"].sha256;
	assert.ok(manifestPinned(read("package.json")));
	const manifest = JSON.parse(read("package.json"));
	const serialize = (value) => Buffer.from(`${JSON.stringify(value, null, "\t")}\n`);
	assert.ok(manifestPinned(serialize(manifest)), "serialization control must reproduce the pinned bytes");
	const aliased = structuredClone(manifest);
	aliased.dependencies["@earendil-works/pi-coding-agent"] = "npm:@fork-example/pi-coding-agent@1.9.0";
	assert.ok(!manifestPinned(serialize(aliased)));
	const overridden = structuredClone(manifest);
	overridden.overrides["@earendil-works/pi-ai"] = "npm:@fork-example/pi-ai@1.9.0";
	assert.ok(!manifestPinned(serialize(overridden)));
	const validate = (candidate) => assert.deepEqual(candidate, upstream);
	validate(actual);
	// Lockfile drift: a foreign tarball URL, and a lockfile-root overrides entry.
	const foreignUrl = structuredClone(actual);
	foreignUrl.packages["node_modules/@earendil-works/pi-ai"].resolved = "https://fork.example.invalid/pi-ai.tgz";
	assert.throws(() => validate(foreignUrl));
	const lockOverride = structuredClone(actual);
	lockOverride.packages[""].overrides = { "@earendil-works/pi-ai": "https://fork.example.invalid/pi-ai.tgz" };
	assert.throws(() => validate(lockOverride));
});
