import { chmodSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, it, vi } from "vitest";
import { ProviderDenialLatch } from "../src/exhaustion.ts";

it("shares an empty durable marker with a new tracker until the owner resets it", ({ onTestFinished }) => {
	const root = makeTestTempDir("router-denial-", onTestFinished);
	const dir = join(root, "markers");
	const source = new ProviderDenialLatch(dir);
	const reopened = new ProviderDenialLatch(dir);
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
		const tracker = new ProviderDenialLatch(dir);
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
	const tracker = new ProviderDenialLatch(dir);
	tracker.deny("example");
	rmSync(dir);
	expect(tracker.isDenied("example")).toBe(true);
});

it("buffers diagnostics until a working surface exists and detaches disposed surfaces", ({ onTestFinished }) => {
	const root = makeTestTempDir("router-denial-", onTestFinished);
	const tracker = new ProviderDenialLatch(join(root, "x".repeat(1024)));
	const store = "subscription-router: denial store unavailable; routing blocked.";
	const marker = "subscription-router: denial marker could not be saved; other processes may not be blocked.";
	const first = vi.fn();
	const second = vi.fn();
	const broken = vi.fn(() => {
		throw new Error("surface closed");
	});

	expect(tracker.isDenied("before-context")).toBe(true);
	expect(tracker.deny("before-context")).toBe(true);
	const detachBroken = tracker.reportTo(broken);
	expect(broken).toHaveBeenCalledWith(store);
	const detachFirst = tracker.reportTo(first);
	expect(first.mock.calls).toEqual([[store], [marker]]);
	const detachSecond = tracker.reportTo(second);
	expect(tracker.deny("live")).toBe(true);
	expect(second).toHaveBeenCalledOnce();
	expect(second).toHaveBeenCalledWith(marker);
	detachSecond();
	expect(tracker.deny("fallback")).toBe(true);
	expect(first.mock.calls).toEqual([[store], [marker], [marker]]);
	detachFirst();
	detachBroken();
	expect(tracker.deny("offline")).toBe(true);
	const later = vi.fn();
	tracker.reportTo(later);
	expect(later.mock.calls).toEqual([[marker]]);
});

it("retains a local latch when a marker cannot be written", ({ onTestFinished }) => {
	const root = makeTestTempDir("router-denial-", onTestFinished);
	const tracker = new ProviderDenialLatch(join(root, "x".repeat(1024)));
	expect(tracker.deny("example")).toBe(true);
	expect(tracker.deny("example")).toBe(false);
	expect(tracker.isDenied("example")).toBe(true);
	// Unknown markers must fail closed when the shared store is unreadable.
	expect(tracker.isDenied("other")).toBe(true);
	expect(tracker.isDenied("another")).toBe(true);
});
