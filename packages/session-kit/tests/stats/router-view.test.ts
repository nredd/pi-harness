import { chmod, copyFile, mkdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, it } from "vitest";
import { readRouterQuota } from "../../src/stats/router-quota.ts";

const NOW = 1_800_000_000_000;
const fixture = new URL("../../../subscription-router/tests/fixtures/router-view.json", import.meta.url);

async function place(root: string): Promise<string> {
	const dir = join(root, "router-state", "v1");
	await mkdir(dir, { recursive: true });
	const path = join(dir, "view.json");
	await copyFile(fixture, path);
	return path;
}

// Both suites exercise the same writer fixture.
it("reads fresh and stale gauges, a meter, and a pool from the router writer fixture", async ({ onTestFinished }) => {
	const root = makeTestTempDir("kit-router-view-", onTestFinished);
	await place(root);
	const rows = await readRouterQuota(root, NOW);
	expect(rows.map(({ label, head, basis, old }) => [label, head, basis, old])).toEqual([
		["Gemini 5h", { kind: "gauge", percent: 35 }, "reported", false],
		["Anthropic five_hour", { kind: "gauge", percent: 25 }, "reported", false],
		["OpenAI 5h (assumed span)", { kind: "gauge", percent: 15 }, "reported", false],
		["Producing collector weekly (stale)", { kind: "gauge", percent: 40 }, "reported", true],
		["Producing collector daily (stale)", { kind: "text", text: "1/5 requests" }, "reported", true],
		["Producing collector paid (stale)", { kind: "text", text: "10 credits balance" }, undefined, true],
	]);
});

it("accepts exactly the 1 MiB the router writer caps at and rejects one byte more", async ({ onTestFinished }) => {
	const root = makeTestTempDir("kit-router-view-", onTestFinished);
	const path = await place(root);
	const row = JSON.stringify([{ provider: "faux", marks: [{ window: "daily", until: NOW + 60_000 }] }]);
	const atLimit = row.padEnd(1024 * 1024, " ");
	await writeFile(path, atLimit);
	expect(await readRouterQuota(root, NOW)).toHaveLength(1);
	await writeFile(path, `${atLimit} `);
	expect(await readRouterQuota(root, NOW)).toEqual([]);
});

const HOUR = 60 * 60_000;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}.0.json`;
const reading = (provider: string, usedPercent: number, status = "available", retrievedAt = NOW) => ({
	provider,
	snapshot: {
		status,
		retrievedAt,
		expiresAt: retrievedAt + HOUR,
		windows: [{ name: "weekly", usedPercent }],
	},
});

async function sidecars(root: string): Promise<string> {
	const dir = join(root, "router-state", "v1", "views");
	await mkdir(dir, { recursive: true });
	return dir;
}

it("keeps a good reading over a newer failed read and skips damaged sidecars", async ({ onTestFinished }) => {
	const root = makeTestTempDir("kit-router-view-", onTestFinished);
	await place(root);
	const dir = await sidecars(root);
	const write = async (n: number, content: unknown, age = 0) => {
		const path = join(dir, id(n));
		await writeFile(path, typeof content === "string" ? content : JSON.stringify(content));
		const at = new Date(NOW - age);
		await utimes(path, at, at);
	};
	await write(1, { rows: [reading("p", 1, "error", NOW)] }, 0);
	await write(2, { rows: [reading("p", 2, "stale", NOW - HOUR)] }, 1000);
	await write(3, { rows: [reading("p", 3, "error", NOW)] }, 2000);
	await write(4, "{", 3000);
	await write(5, " ".repeat(1024 * 1024 + 1025), 4000);
	await symlink(join(root, "router-state", "v1", "view.json"), join(dir, id(6)));
	expect((await readRouterQuota(root, NOW)).map(({ label, head }) => [label, head])).toEqual([
		["p weekly (stale)", { kind: "gauge", percent: 2 }],
	]);
});

it("bounds the bytes and entries it reads and says so", async ({ onTestFinished }) => {
	const root = makeTestTempDir("kit-router-view-", onTestFinished);
	const dir = await sidecars(root);
	const padded = JSON.stringify({ rows: [reading("p", 2)] }).padEnd(1024 * 1024, " ");
	for (let n = 0; n < 9; n++) await writeFile(join(dir, id(n)), padded);
	const unread = "some publisher files not read (scan budget)";
	const labels = async () =>
		(await readRouterQuota(root, NOW)).map(({ label, head }) => (head.kind === "text" ? head.text : label));
	expect(await labels()).toEqual(["p weekly", unread]);
	await rm(dir, { recursive: true });
	await sidecars(root);
	await Promise.all(Array.from({ length: 1025 }, (_, n) => writeFile(join(dir, `.view-${n}.tmp`), "")));
	await place(root);
	expect(await labels()).toEqual([unread]);
});

it("falls back past a non-directory but not past an unreadable sidecar directory", async ({ onTestFinished }) => {
	const root = makeTestTempDir("kit-router-view-", onTestFinished);
	await place(root);
	const views = join(root, "router-state", "v1", "views");
	await writeFile(views, "");
	expect(await readRouterQuota(root, NOW)).not.toEqual([]);
	await rm(views);
	await sidecars(root);
	await writeFile(join(views, id(1)), JSON.stringify({ rows: [reading("p", 1)] }));
	onTestFinished(() => chmod(views, 0o700));
	// Unlistable, then listable but unreadable entries: a writer file may exist, so no fallback.
	for (const mode of [0o000, 0o400]) {
		await chmod(views, mode);
		expect(await readRouterQuota(root, NOW)).toEqual([]);
	}
	await chmod(views, 0o700);
	const parent = join(root, "router-state", "v1");
	await chmod(parent, 0o000);
	onTestFinished(() => chmod(parent, 0o700));
	expect(await readRouterQuota(root, NOW)).toEqual([]);
});

it("uses the shared view for an empty sidecar directory and reports retained omissions", async ({ onTestFinished }) => {
	const root = makeTestTempDir("kit-router-view-", onTestFinished);
	await place(root);
	const dir = await sidecars(root);
	expect(await readRouterQuota(root, NOW)).not.toEqual([]);
	const content = {
		omitted: { count: 2, retrievedAt: NOW },
		rows: [{ snapshot: {} }, reading("expired", 1, "available", NOW - 25 * HOUR)],
	};
	await writeFile(join(dir, id(1)), JSON.stringify(content));
	expect((await readRouterQuota(root, NOW)).map(({ head }) => head)).toEqual([
		{ kind: "text", text: "at least 2 provider reading(s) omitted (file budget)" },
	]);
});

it("reads nothing through a symlinked state directory, as the writer publishes nothing there", async ({
	onTestFinished,
}) => {
	for (const depth of [["router-state"], ["router-state", "v1"]]) {
		const target = makeTestTempDir("kit-router-view-", onTestFinished);
		await place(target);
		const root = makeTestTempDir("kit-router-view-", onTestFinished);
		await mkdir(join(root, ...depth.slice(0, -1)), { recursive: true });
		await symlink(join(target, ...depth), join(root, ...depth));
		expect(await readRouterQuota(root, NOW)).toEqual([]);
		const dir = await sidecars(target);
		await writeFile(join(dir, id(1)), JSON.stringify({ rows: [reading("p", 1)] }));
		expect(await readRouterQuota(root, NOW)).toEqual([]);
	}
});

it("reads only each writer's latest generation, so a cleared row stays cleared", async ({ onTestFinished }) => {
	const root = makeTestTempDir("kit-router-view-", onTestFinished);
	const dir = await sidecars(root);
	const write = (name: string, rows: unknown[]) => writeFile(join(dir, name), JSON.stringify({ rows }));
	const generation = (writer: number, seq: number) => id(writer).replace(".0.", `.${seq}.`);
	// Old generations overlap briefly; 10 sorts first as text but is newer.
	for (let seq = 0; seq < 10; seq++) await write(generation(1, seq), [reading("cleared", 1)]);
	await write(generation(1, 10), []);
	await write(generation(2, 0), [reading("other", 3)]);
	expect((await readRouterQuota(root, NOW)).map(({ label }) => label)).toEqual(["other weekly"]);
});
