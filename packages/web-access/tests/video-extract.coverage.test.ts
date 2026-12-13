import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import { freshImport, tempDir, withConfig } from "./fixtures/harness.ts";

type Mod = typeof import("../src/video-extract.ts");
type Any = (...args: any[]) => any;

const world: Record<string, any> = {};

beforeEach(() => {
	Object.assign(world, {
		apiKey: "key" as string | null,
		fetch: (() => new Response("{}")) as Any,
		fetchCalls: [] as { url: string; init: any; key: unknown }[],
		queryText: "# Video Title\nbody" as unknown,
		queryError: null as unknown,
		queryOptions: null as any,
		cookies: null as unknown,
		webText: "web text" as unknown,
		webError: null as unknown,
		webOptions: null as any,
		images: false,
		statFails: false,
		exec: (() => Buffer.from("")) as Any,
		execCalls: [] as unknown[][],
		events: [] as unknown[][],
	});
	vi.doMock("node:fs", async (importOriginal) => {
		const actual = await importOriginal<typeof import("node:fs")>();
		return {
			...actual,
			statSync: (...args: Parameters<typeof actual.statSync>) => {
				if (world.statFails) throw new Error("EACCES");
				return actual.statSync(...args);
			},
		};
	});
	vi.doMock("node:child_process", async (importOriginal) => ({
		...(await importOriginal<typeof import("node:child_process")>()),
		execFileSync: (...args: unknown[]) => {
			world.execCalls.push(args);
			return world.exec(...args);
		},
	}));
	vi.doMock("../src/activity.ts", () => ({
		activityMonitor: {
			logStart: (entry: unknown) => {
				world.events.push(["start", entry]);
				return "id1";
			},
			logComplete: (...args: unknown[]) => world.events.push(["complete", ...args]),
			logError: (...args: unknown[]) => world.events.push(["error", ...args]),
		},
	}));
	vi.doMock("../src/feature-config.ts", () => ({ canAttachImages: () => world.images }));
	vi.doMock("../src/gemini-api.ts", () => ({
		getApiKey: async () => world.apiKey,
		getUploadBase: () => "https://up.test/upload/v1",
		getVersionedApiBase: () => "https://api.test/v1",
		rewriteUploadUrlOrigin: (url: string) => url.replace("direct.test", "gw.test"),
		redactGeminiApiResponse: (_res: unknown, text: string) => text.replace("key", "[redacted]"),
		fetchGeminiApi: async (url: string, init: any, key: unknown) => {
			world.fetchCalls.push({ url, init, key });
			return world.fetch(url, init);
		},
		queryGeminiApiWithVideo: async (_prompt: string, uri: string, options: unknown) => {
			world.queryOptions = { uri, options };
			if (world.queryError) throw world.queryError;
			return world.queryText;
		},
	}));
	vi.doMock("../src/gemini-web.ts", () => ({
		isGeminiWebAvailable: async () => world.cookies,
		queryWithCookies: async (_prompt: string, _cookies: unknown, options: unknown) => {
			world.webOptions = options;
			if (world.webError) throw world.webError;
			return world.webText;
		},
	}));
	vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
		fn();
		return 0;
	}) as unknown as typeof setTimeout);
});

afterEach(() => {
	for (const m of ["activity", "feature-config", "gemini-api", "gemini-web"]) vi.doUnmock(`../src/${m}.ts`);
	vi.doUnmock("node:child_process");
	vi.doUnmock("node:fs");
	vi.restoreAllMocks();
});

const load = (config?: unknown) => {
	withConfig(config, {});
	return freshImport<Mod>("video-extract.ts");
};
const lastEvent = () => world.events.at(-1);
const execError = (extra: Record<string, unknown>, message = "failed") => Object.assign(new Error(message), extra);

function makeVideo(name = "clip.mp4", bytes = 10): string {
	const path = join(tempDir("pi-video-"), name);
	writeFileSync(path, Buffer.alloc(bytes, 1));
	return path;
}

const info = (path: string, extra: Record<string, unknown> = {}) => ({
	absolutePath: path,
	mimeType: "video/mp4",
	sizeBytes: 10,
	maxSizeBytes: 100,
	withinUploadLimit: true,
	...extra,
});

/** Script the Files API: upload init, upload, state polling, generate, delete. */
function filesApi(states: string[] = ["ACTIVE"], overrides: Record<string, () => Response> = {}) {
	let polls = 0;
	world.fetch = (url: string, init: any) => {
		if (url === "https://up.test/upload/v1/files") {
			return (
				overrides.init?.() ?? new Response("", { headers: { "x-goog-upload-url": "https://direct.test/upload?id=1" } })
			);
		}
		if (url.startsWith("https://gw.test/upload")) {
			return overrides.upload?.() ?? Response.json({ file: { name: "files/abc", uri: "gs://files/abc" } });
		}
		if (init?.method === "DELETE") return overrides.delete?.() ?? new Response("{}");
		if (url === "https://api.test/v1/files/abc") {
			return overrides.poll?.() ?? Response.json({ state: states[Math.min(polls++, states.length - 1)] });
		}
		throw new Error(`unrouted ${url}`);
	};
}

test("config defaults, overrides and malformed files", async () => {
	const path = makeVideo();
	const missing = await load();
	assert.equal(missing.isVideoFile(path)?.maxSizeBytes, 50 * 1024 * 1024);
	assert.equal((await load({ video: { enabled: false } })).isVideoFile(path), null);
	assert.equal((await load({ video: { enabled: "no" } })).isVideoFile(path)?.mimeType, "video/mp4");
	assert.equal((await load({ video: { maxSizeMB: 2 } })).isVideoFile(path)?.maxSizeBytes, 2 * 1024 * 1024);
	for (const maxSizeMB of ["2", Number.POSITIVE_INFINITY, 0, -1]) {
		assert.equal((await load({ video: { maxSizeMB } })).isVideoFile(path)?.maxSizeBytes, 50 * 1024 * 1024);
	}
	assert.equal((await load({})).isVideoFile(path)?.mimeType, "video/mp4");
	for (const preferredModel of ["  ", 5]) {
		const blank = await load({ video: { preferredModel } });
		filesApi();
		await blank.extractVideo(info(path));
		assert.equal(world.queryOptions.options.model, "gemini-3.6-flash");
	}
	const bad = await load("{nope");
	assert.throws(() => bad.isVideoFile(path), /Failed to parse/);
});

test("isVideoFile only accepts existing video files given as paths", async () => {
	const { isVideoFile } = await load({ video: { maxSizeMB: 1 } });
	const path = makeVideo("Movie.MOV", 5);
	assert.deepEqual(isVideoFile(path), {
		absolutePath: path,
		mimeType: "video/quicktime",
		sizeBytes: 5,
		maxSizeBytes: 1024 * 1024,
		withinUploadLimit: true,
	});
	assert.equal(isVideoFile(`file://${path}`)?.absolutePath, path);
	assert.equal(isVideoFile("clip.mp4"), null);
	assert.equal(isVideoFile("https://example.com/clip.mp4"), null);
	assert.equal(isVideoFile("file://%zz/clip.mp4"), null);
	assert.equal(isVideoFile("file://"), null);
	assert.equal(isVideoFile(path.replace(".MOV", ".txt")), null);
	assert.equal(isVideoFile(join(tempDir("pi-video-"), "missing.mp4")), null);
	const dir = tempDir("pi-video-");
	mkdirSync(join(dir, "folder.mp4"));
	assert.equal(isVideoFile(join(dir, "folder.mp4")), null);
	assert.equal(isVideoFile(`./${join("..", "..", "nonexistent-dir-xyz", "a.mp4")}`), null);
	const big = await load({ video: { maxSizeMB: 0.000001 } });
	assert.equal(big.isVideoFile(path)?.withinUploadLimit, false);
});

test("paths that differ only by unusual space characters still resolve", async () => {
	const { isVideoFile } = await load();
	const dir = tempDir("pi-video-");
	const real = join(dir, "My\u202fVideo.mp4");
	writeFileSync(real, "x");
	assert.equal(isVideoFile(join(dir, "My Video.mp4"))?.absolutePath, real);
	assert.equal(isVideoFile(join(dir, "Other Video.mp4")), null);
});

test("a video path under a non-directory does not resolve", async () => {
	const { isVideoFile } = await load();
	const file = makeVideo("plain.mp4");
	assert.equal(isVideoFile(join(file, "inner.mp4")), null);
});

test("a file that cannot be stat'ed is not a video", async () => {
	const { isVideoFile } = await load();
	const path = makeVideo();
	world.statFails = true;
	assert.equal(isVideoFile(path), null);
});

test("oversized videos return an explanatory error without touching providers", async () => {
	const { extractVideo } = await load();
	const result = await extractVideo(
		info("/x/big.mp4", { withinUploadLimit: false, sizeBytes: 3 * 1048576, maxSizeBytes: 1048576 }),
	);
	assert.equal(result?.title, "big.mp4");
	assert.match(result?.error ?? "", /big\.mp4 is 3\.0 MiB, above configured video\.maxSizeMB \(1\.0 MiB\)/);
	assert.equal(result?.content, result?.error);
	assert.deepEqual(world.events, []);
});

test("the Files API path uploads, polls, queries and cleans up", async () => {
	const { extractVideo } = await load({ video: { preferredModel: "pref" } });
	const path = makeVideo();
	filesApi(["PROCESSING", "ACTIVE"]);
	const signal = new AbortController().signal;
	const result = await extractVideo(info(path), signal);
	assert.deepEqual(result, { url: path, title: "Video Title", content: "# Video Title\nbody", error: null });
	assert.deepEqual(world.queryOptions.uri, "gs://files/abc");
	assert.equal(world.queryOptions.options.model, "pref");
	assert.equal(world.queryOptions.options.mimeType, "video/mp4");
	const [init, upload, , , remove] = world.fetchCalls;
	assert.equal(init.init.headers["X-Goog-Upload-Header-Content-Length"], "10");
	assert.deepEqual(JSON.parse(init.init.body), { file: { display_name: "clip.mp4" } });
	assert.equal(upload.url, "https://gw.test/upload?id=1");
	assert.equal(upload.init.method, "PUT");
	assert.equal(remove.init.method, "DELETE");
	assert.equal(world.fetchCalls.length, 5);
	assert.deepEqual(lastEvent(), ["complete", "id1", 200]);
});

test("a thumbnail is attached when images are enabled and ffmpeg works", async () => {
	const { extractVideo } = await load();
	const path = makeVideo();
	filesApi();
	world.images = true;
	world.exec = () => Buffer.from("jpeg");
	const result = await extractVideo(info(path), undefined, { prompt: "p", model: "m" });
	assert.deepEqual(result?.thumbnail, { data: Buffer.from("jpeg").toString("base64"), mimeType: "image/jpeg" });
	assert.equal(world.queryOptions.options.model, "m");
	world.exec = () => {
		throw execError({ code: "ENOENT" });
	};
	assert.equal((await extractVideo(info(path)))?.thumbnail, undefined);
});

test("title falls back to the file name without a heading", async () => {
	const { extractVideo } = await load();
	const path = makeVideo("talk.webm");
	filesApi();
	world.queryText = "plain answer";
	assert.equal((await extractVideo(info(path)))?.title, "talk");
});

test("Files API failures fall back to Gemini Web, then to a logged failure", async () => {
	const { extractVideo } = await load();
	const path = makeVideo();
	filesApi(["ACTIVE"], { init: () => new Response("key rejected", { status: 500 }) });
	world.cookies = { c: 1 };
	const signal = new AbortController().signal;
	const result = await extractVideo(info(path), signal, { model: "other-model" });
	assert.equal(result?.content, "web text");
	assert.equal(result?.title, "clip");
	assert.deepEqual(world.webOptions.files, [{ path, mimeType: "video/mp4" }]);
	assert.equal(world.webOptions.model, "other-model");
	assert.equal(world.webOptions.timeoutMs, 180000);
	world.cookies = null;
	assert.equal(await extractVideo(info(path)), null);
	assert.deepEqual(lastEvent(), ["error", "id1", "all video extraction paths failed"]);
});

test("the default model is not forwarded to Gemini Web", async () => {
	const { extractVideo } = await load();
	world.apiKey = null;
	world.cookies = { c: 1 };
	await extractVideo(info(makeVideo()));
	assert.equal("model" in world.webOptions, false);
});

test("an aborted signal skips both providers", async () => {
	const { extractVideo } = await load();
	const controller = new AbortController();
	controller.abort();
	world.cookies = { c: 1 };
	assert.equal(await extractVideo(info(makeVideo()), controller.signal), null);
	assert.deepEqual(lastEvent(), ["complete", "id1", 0]);
	assert.equal(world.webOptions, null);
});

test("Gemini Web failures are swallowed unless they are config parse errors", async () => {
	const { extractVideo } = await load();
	world.apiKey = null;
	world.cookies = { c: 1 };
	world.webError = new Error("boom");
	assert.equal(await extractVideo(info(makeVideo())), null);
	world.webError = "string boom";
	assert.equal(await extractVideo(info(makeVideo())), null);
	world.webError = new Error("Failed to parse /x/web-search.json: bad");
	await assert.rejects(extractVideo(info(makeVideo())), /Failed to parse/);
});

test("Files API failures are swallowed unless they are config parse errors, and files are still deleted", async () => {
	const { extractVideo } = await load();
	const path = makeVideo();
	filesApi();
	world.queryError = new Error("query failed");
	assert.equal(await extractVideo(info(path)), null);
	assert.equal(world.fetchCalls.at(-1).init.method, "DELETE");
	world.queryError = new Error("Failed to parse /x: bad");
	await assert.rejects(extractVideo(info(path)), /Failed to parse/);
});

test("upload failures are reported by stage", async () => {
	const { extractVideo } = await load();
	const path = makeVideo();
	const failures: Record<string, () => Response> = {
		init: () => new Response("no", { status: 500 }),
		upload: () => new Response("key bad", { status: 400 }),
	};
	for (const stage of ["init", "upload"]) {
		filesApi(["ACTIVE"], { [stage]: failures[stage] });
		assert.equal(await extractVideo(info(path)), null);
	}
	filesApi(["ACTIVE"], { init: () => new Response("", {}) });
	assert.equal(await extractVideo(info(path)), null);
	assert.equal(
		world.fetchCalls.some((c: any) => c.init?.method === "DELETE"),
		false,
	);
});

test("file state polling handles failure, errors, aborts and timeouts", async () => {
	const { extractVideo } = await load();
	const path = makeVideo();
	filesApi(["FAILED"]);
	assert.equal(await extractVideo(info(path)), null);
	filesApi(["ACTIVE"], { poll: () => new Response("", { status: 503 }) });
	assert.equal(await extractVideo(info(path)), null);
	const controller = new AbortController();
	world.apiKey = "key";
	filesApi(["PROCESSING"]);
	const originalFetch = world.fetch;
	world.fetch = (url: string, init: any) => {
		if (url === "https://api.test/v1/files/abc" && !init?.method) controller.abort();
		return originalFetch(url, init);
	};
	world.cookies = null;
	assert.equal(await extractVideo(info(path), controller.signal), null);
});

test("file state polling gives up after its deadline", async () => {
	const { extractVideo } = await load();
	const path = makeVideo();
	filesApi(["PROCESSING"]);
	const start = 1_000_000;
	let calls = 0;
	vi.spyOn(Date, "now").mockImplementation(() => start + (calls++ > 4 ? 200_000 : 0));
	assert.equal(await extractVideo(info(path)), null);
	assert.ok(world.fetchCalls.length >= 4);
});

test("a failed cleanup request is logged, not thrown", async () => {
	const { extractVideo } = await load();
	const path = makeVideo();
	filesApi();
	const spy = vi.spyOn(console, "error").mockImplementation(() => {});
	const original = world.fetch;
	world.fetch = (url: string, init: any) => {
		if (init?.method === "DELETE") throw new Error("delete failed");
		return original(url, init);
	};
	assert.ok(await extractVideo(info(path)));
	await vi.waitFor(() => assert.ok(spy.mock.calls.length > 0));
	assert.match(String(spy.mock.calls[0][0]), /Failed to delete Gemini file files\/abc: delete failed/);
	world.fetch = (url: string, init: any) => {
		if (init?.method === "DELETE") throw "plain delete failure";
		return original(url, init);
	};
	await extractVideo(info(path));
	await vi.waitFor(() => assert.equal(spy.mock.calls.length, 2));
	assert.match(String(spy.mock.calls[1][0]), /: plain delete failure/);
});

test("extractVideoFrame runs ffmpeg and reports its failures", async () => {
	const { extractVideoFrame } = await load();
	world.exec = () => Buffer.from("jpeg");
	assert.deepEqual(await extractVideoFrame("/v.mp4"), {
		data: Buffer.from("jpeg").toString("base64"),
		mimeType: "image/jpeg",
	});
	assert.deepEqual(world.execCalls[0][1].slice(0, 4), ["-ss", "1", "-i", "/v.mp4"]);
	await extractVideoFrame("/v.mp4", 9);
	assert.equal(world.execCalls[1][1][1], "9");
	world.exec = () => Buffer.alloc(0);
	assert.deepEqual(await extractVideoFrame("/v.mp4"), { error: "ffmpeg failed: empty output" });
	world.exec = () => {
		throw execError({ stderr: "bad input" });
	};
	assert.deepEqual(await extractVideoFrame("/v.mp4"), { error: "ffmpeg failed: bad input" });
});

test("getLocalVideoDuration parses ffprobe output and maps failures", async () => {
	const { getLocalVideoDuration } = await load();
	world.exec = () => " 12.5\n";
	assert.equal(await getLocalVideoDuration("/v.mp4"), 12.5);
	world.exec = () => "N/A";
	assert.deepEqual(await getLocalVideoDuration("/v.mp4"), { error: "ffprobe failed: invalid duration output" });
	const cases: [unknown, string][] = [
		[execError({ code: "ENOENT" }), "ffprobe is not installed. Install ffmpeg which includes ffprobe"],
		[execError({ stderr: "moov  atom\nmissing" }), "ffprobe failed: moov atom missing"],
		[execError({}, "just message"), "ffprobe failed: just message"],
		[execError({}, ""), "ffprobe failed"],
	];
	for (const [thrown, expected] of cases) {
		world.exec = () => {
			throw thrown;
		};
		assert.deepEqual(await getLocalVideoDuration("/v.mp4"), { error: expected });
	}
});
