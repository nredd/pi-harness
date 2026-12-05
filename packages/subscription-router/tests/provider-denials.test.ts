import { chmodSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, it } from "vitest";
import { ExhaustionTracker } from "../src/exhaustion.ts";

it("shares an empty durable marker with a new tracker until the owner resets it", ({ onTestFinished }) => {
	const root = makeTestTempDir("router-denial-", onTestFinished);
	const dir = join(root, "markers");
	const source = new ExhaustionTracker(() => 0, undefined, dir);
	const reopened = new ExhaustionTracker(() => Number.MAX_SAFE_INTEGER, undefined, dir);
	expect(reopened.isDenied("example")).toBe(false);
	expect(source.deny("example")).toBe(true);
	expect(reopened.deny("example")).toBe(false);
	expect(reopened.isDenied("example")).toBe(true);
	expect(reopened.isDenied("other")).toBe(false);
	const files = readdirSync(dir);
	expect(files).toHaveLength(1);
	expect(statSync(join(dir, files[0] as string)).size).toBe(0);
	reopened.clear();
	expect(source.isDenied("example")).toBe(true);
	source.clear();
	expect(source.isDenied("example")).toBe(false);
});

it("retains the denial when marker creation is not permitted", ({ onTestFinished }) => {
	const root = makeTestTempDir("router-denial-", onTestFinished);
	const dir = join(root, "markers");
	mkdirSync(dir);
	chmodSync(dir, 0o500);
	try {
		const tracker = new ExhaustionTracker(Date.now, undefined, dir);
		expect(tracker.deny("example")).toBe(true);
		expect(tracker.isDenied("example")).toBe(true);
	} finally {
		chmodSync(dir, 0o700);
	}
});

it("retains the denial if a file occupies the marker directory", ({ onTestFinished }) => {
	const root = makeTestTempDir("router-denial-", onTestFinished);
	const dir = join(root, "markers");
	writeFileSync(dir, "obstruction");
	const tracker = new ExhaustionTracker(Date.now, undefined, dir);
	tracker.deny("example");
	rmSync(dir);
	expect(tracker.isDenied("example")).toBe(true);
});

it("retains a local latch when a marker cannot be written", ({ onTestFinished }) => {
	const root = makeTestTempDir("router-denial-", onTestFinished);
	const tracker = new ExhaustionTracker(Date.now, undefined, join(root, "x".repeat(1024)));
	expect(tracker.deny("example")).toBe(true);
	expect(tracker.deny("example")).toBe(false);
	expect(tracker.isDenied("example")).toBe(true);
	// Unknown markers must fail closed when the shared store is unreadable.
	expect(tracker.isDenied("other")).toBe(true);
	expect(tracker.isDenied("another")).toBe(true);
});
