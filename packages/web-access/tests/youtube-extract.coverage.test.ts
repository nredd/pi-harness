import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { freshImport, stubFetch, withConfig } from "./fixtures/harness.ts";

type Mod = typeof import("../src/youtube-extract.ts");
type Any = (...args: any[]) => any;

const world: Record<string, any> = {};
const ID = "abcdefghijk";

beforeEach(() => {
	Object.assign(world, {
		cookies: null as unknown,
		webText: "# Web Title\nbody" as unknown,
		webError: null as unknown,
		webOptions: null as any,
		apiAvailable: false,
		apiText: "api text" as unknown,
		apiError: null as unknown,
		apiOptions: null as any,
		perplexity: false,
		perplexityAnswer: "pplx answer" as unknown,
		perplexityError: null as unknown,
		perplexityQuery: "",
		images: true,
		imagesThrow: false,
		exec: (() => "") as Any,
		execCalls: [] as unknown[][],
		events: [] as unknown[][],
		webCalled: 0,
		onWeb: null as null | (() => void),
		onApi: null as null | (() => void),
		onPerplexity: null as null | (() => void),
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
	vi.doMock("../src/feature-config.ts", () => ({
		canAttachImages: () => world.images,
	}));
	vi.doMock("../src/gemini-api.ts", () => ({
		isGeminiApiAvailableWithVideo: () => world.apiAvailable,
		queryGeminiApiWithVideo: async (_prompt: string, _url: string, options: unknown) => {
			world.apiOptions = options;
			world.onApi?.();
			if (world.apiError) throw world.apiError;
			return world.apiText;
		},
	}));
	vi.doMock("../src/gemini-web.ts", () => ({
		isGeminiWebAvailable: async () => world.cookies,
		queryWithCookies: async (_prompt: string, _cookies: unknown, options: unknown) => {
			world.webCalled++;
			world.webOptions = options;
			world.onWeb?.();
			if (world.webError) throw world.webError;
			return world.webText;
		},
	}));
	vi.doMock("../src/perplexity.ts", () => ({
		isPerplexityAvailable: () => world.perplexity,
		askPerplexity: async (query: string) => {
			world.perplexityQuery = query;
			world.onPerplexity?.();
			if (world.perplexityError) throw world.perplexityError;
			return world.perplexityAnswer;
		},
	}));
});

afterEach(() => {
	for (const m of ["activity", "feature-config", "gemini-api", "gemini-web", "perplexity"]) {
		vi.doUnmock(`../src/${m}.ts`);
	}
	vi.doUnmock("node:child_process");
});

const load = (config?: unknown) => {
	withConfig(config, {});
	return freshImport<Mod>("youtube-extract.ts");
};
const lastEvent = () => world.events.at(-1);
const THUMB = new Response(new Uint8Array([1, 2, 3]));

test("config defaults, overrides and normalization", async () => {
	const missing = await load();
	assert.equal(missing.isYouTubeEnabled(), true);
	assert.equal((await load({})).isYouTubeEnabled(), true);
	assert.equal((await load({ youtube: { enabled: false } })).isYouTubeEnabled(), false);
	assert.equal((await load({ youtube: { enabled: "no" } })).isYouTubeEnabled(), true);
	const bad = await load("{nope");
	assert.throws(() => bad.isYouTubeEnabled(), /Failed to parse/);
});

test("isYouTubeURL recognises video urls and rejects playlists and other hosts", async () => {
	const { isYouTubeURL } = await load();
	assert.deepEqual(isYouTubeURL(`https://www.youtube.com/watch?v=${ID}`), { isYouTube: true, videoId: ID });
	assert.deepEqual(isYouTubeURL(`https://youtu.be/${ID}`), { isYouTube: true, videoId: ID });
	assert.deepEqual(isYouTubeURL(`https://youtube.com/shorts/${ID}`), { isYouTube: true, videoId: ID });
	assert.deepEqual(isYouTubeURL(`youtube.com/watch?v=${ID}`), { isYouTube: true, videoId: ID });
	assert.deepEqual(isYouTubeURL(`https://www.youtube.com/playlist?list=${ID}`), { isYouTube: false, videoId: null });
	assert.deepEqual(isYouTubeURL("https://example.com/x"), { isYouTube: false, videoId: null });
});

test("extract prefers Gemini Web, canonicalizes the url and attaches a thumbnail", async () => {
	const { extractYouTube } = await load();
	world.cookies = { c: "1" };
	const fetches = stubFetch(THUMB);
	const signal = new AbortController().signal;
	const result = await extractYouTube(`https://youtu.be/${ID}?t=5`, signal);
	assert.equal(result?.title, "Web Title");
	assert.equal(result?.url, `https://youtu.be/${ID}?t=5`);
	assert.deepEqual(result?.thumbnail, { data: Buffer.from([1, 2, 3]).toString("base64"), mimeType: "image/jpeg" });
	assert.equal(world.webOptions.youtubeUrl, `https://www.youtube.com/watch?v=${ID}`);
	assert.equal("model" in world.webOptions, false);
	assert.equal(world.webOptions.signal, signal);
	assert.equal(fetches[0].url, `https://img.youtube.com/vi/${ID}/hqdefault.jpg`);
	assert.deepEqual(lastEvent(), ["complete", "id1", 200]);
	assert.deepEqual(world.events[0], ["start", { type: "fetch", url: `youtube.com/${ID}` }]);
});

test("extract forwards a custom model and prompt, and falls back to a default title", async () => {
	const { extractYouTube } = await load({ youtube: { preferredModel: " pref-model " } });
	world.cookies = { c: 1 };
	world.webText = "no heading here";
	world.images = false;
	const result = await extractYouTube(`https://www.youtube.com/watch?v=${ID}`);
	assert.equal(result?.title, "YouTube Video");
	assert.equal(world.webOptions.model, "pref-model");
	assert.equal(result && "thumbnail" in result, false);
	await extractYouTube(`https://www.youtube.com/watch?v=${ID}`, undefined, "custom prompt", "explicit-model");
	assert.equal(world.webOptions.model, "explicit-model");
});

test("a blank preferred model falls back to the default", async () => {
	const { extractYouTube } = await load({ youtube: { preferredModel: "  " } });
	world.cookies = { c: 1 };
	world.images = false;
	await extractYouTube(`https://www.youtube.com/watch?v=${ID}`);
	assert.equal("model" in world.webOptions, false);
	const numeric = await load({ youtube: { preferredModel: 5 } });
	await numeric.extractYouTube(`https://www.youtube.com/watch?v=${ID}`);
	assert.equal("model" in world.webOptions, false);
});

test("a thumbnail failure leaves the result intact, and a non-video url has no thumbnail", async () => {
	const { extractYouTube } = await load();
	world.cookies = { c: 1 };
	stubFetch(new Response("", { status: 404 }));
	assert.equal((await extractYouTube(`https://youtu.be/${ID}`))?.thumbnail, undefined);
	stubFetch(new Response(new Uint8Array()));
	assert.equal((await extractYouTube(`https://youtu.be/${ID}`))?.thumbnail, undefined);
	stubFetch(new Error("offline"));
	assert.equal((await extractYouTube(`https://youtu.be/${ID}`))?.thumbnail, undefined);
	const calls = stubFetch(THUMB);
	const result = await extractYouTube("https://example.com/not-youtube");
	assert.equal(result?.thumbnail, undefined);
	assert.equal(calls.length, 0);
	assert.deepEqual(
		world.events.find((e) => e[0] === "start" && (e[1] as any).url === "youtube.com/video"),
		["start", { type: "fetch", url: "youtube.com/video" }],
	);
});

test("fetchYouTubeThumbnail returns image data directly", async () => {
	const { fetchYouTubeThumbnail } = await load();
	stubFetch(new Response(new Uint8Array([9])));
	assert.deepEqual(await fetchYouTubeThumbnail(ID), { data: "CQ==", mimeType: "image/jpeg" });
});

test("extract falls through Gemini Web, Gemini API and Perplexity in order", async () => {
	const { extractYouTube } = await load();
	world.images = false;
	world.cookies = { c: 1 };
	world.webError = new Error("web  \n down");
	world.apiAvailable = true;
	world.apiError = new Error("api down");
	world.perplexity = true;
	let result = await extractYouTube(`https://youtu.be/${ID}`);
	assert.equal(result?.title, "Video Summary (via Perplexity)");
	assert.match(result?.content ?? "", /pplx answer/);
	assert.equal(world.perplexityQuery, `Summarize this YouTube video in detail: https://youtu.be/${ID}`);
	world.webError = null;
	world.webText = "web ok";
	assert.equal((await extractYouTube(`https://youtu.be/${ID}`))?.content, "web ok");
	world.cookies = null;
	world.apiError = null;
	result = await extractYouTube(`https://youtu.be/${ID}`, undefined, "my prompt", "m3");
	assert.equal(result?.content, "api text");
	assert.equal(result?.title, "YouTube Video");
	assert.deepEqual(world.apiOptions, { model: "m3", signal: undefined, timeoutMs: 120000 });
	world.apiAvailable = false;
	world.cookies = null;
	await extractYouTube(`https://youtu.be/${ID}`, undefined, "my prompt");
	assert.equal(world.perplexityQuery, `my prompt YouTube video: https://youtu.be/${ID}`);
});

test("a result is an error when every provider fails, listing each attempt", async () => {
	const { extractYouTube } = await load();
	world.cookies = { c: 1 };
	world.webError = new Error("web  down");
	world.apiAvailable = true;
	world.apiError = "api string error";
	world.perplexity = true;
	world.perplexityError = new Error("   ");
	const result = await extractYouTube(`https://youtu.be/${ID}`);
	assert.equal(
		result?.error,
		"Could not extract YouTube video content.\n\n- Gemini Web: web down\n- Gemini API: api string error",
	);
	assert.deepEqual(lastEvent(), ["error", "id1", result?.error]);
	assert.deepEqual({ ...result, error: null }, { url: `https://youtu.be/${ID}`, title: "", content: "", error: null });
});

test("no providers configured yields the setup hint, and empty answers fall through", async () => {
	const { extractYouTube } = await load();
	let result = await extractYouTube(`https://youtu.be/${ID}`);
	assert.match(result?.error ?? "", /Sign into Google in a supported Chromium browser/);
	world.perplexity = true;
	world.perplexityAnswer = "";
	result = await extractYouTube(`https://youtu.be/${ID}`);
	assert.match(result?.error ?? "", /Sign into Google/);
});

test("an aborted signal skips providers and ends quietly", async () => {
	const { extractYouTube } = await load();
	world.cookies = { c: 1 };
	world.apiAvailable = true;
	world.perplexity = true;
	const controller = new AbortController();
	controller.abort();
	assert.equal(await extractYouTube(`https://youtu.be/${ID}`, controller.signal), null);
	assert.equal(world.webCalled, 0);
	assert.deepEqual(lastEvent(), ["complete", "id1", 0]);
});

test("provider failures after an abort are not recorded", async () => {
	const { extractYouTube } = await load();
	const controller = new AbortController();
	world.cookies = { c: 1 };
	world.apiAvailable = true;
	world.perplexity = true;
	world.webError = new Error("web");
	world.apiError = new Error("api");
	world.perplexityError = new Error("pplx");
	world.webCalled = 0;
	world.onWeb = () => controller.abort();
	assert.equal(await extractYouTube(`https://youtu.be/${ID}`, controller.signal), null);
	assert.deepEqual(lastEvent(), ["complete", "id1", 0]);
});

test("api and perplexity failures after an abort are not recorded either", async () => {
	const { extractYouTube } = await load();
	const controller = new AbortController();
	world.apiAvailable = true;
	world.perplexity = true;
	world.apiError = new Error("api");
	world.perplexityError = new Error("pplx");
	world.onApi = () => controller.abort();
	assert.equal(await extractYouTube(`https://youtu.be/${ID}`, controller.signal), null);
	const second = new AbortController();
	world.apiAvailable = false;
	world.onPerplexity = () => second.abort();
	assert.equal(await extractYouTube(`https://youtu.be/${ID}`, second.signal), null);
	assert.deepEqual(lastEvent(), ["complete", "id1", 0]);
});

test("config parse failures from providers are rethrown", async () => {
	const { extractYouTube } = await load();
	world.cookies = { c: 1 };
	world.webError = new Error("Failed to parse /x/web-search.json: bad");
	await assert.rejects(extractYouTube(`https://youtu.be/${ID}`), /Failed to parse/);
	world.cookies = null;
	world.apiAvailable = true;
	world.apiError = new Error("Failed to parse /x: bad");
	await assert.rejects(extractYouTube(`https://youtu.be/${ID}`), /Failed to parse/);
	world.apiAvailable = false;
	world.perplexity = true;
	world.perplexityError = new Error("Failed to parse /x: bad");
	await assert.rejects(extractYouTube(`https://youtu.be/${ID}`), /Failed to parse/);
});

const execError = (extra: Record<string, unknown>, message = "failed") => Object.assign(new Error(message), extra);

test("stream info parses duration and url", async () => {
	const { getYouTubeStreamInfo } = await load();
	world.exec = () => "120.5\nhttps://stream/x\n";
	assert.deepEqual(await getYouTubeStreamInfo(ID), { streamUrl: "https://stream/x", duration: 120.5 });
	const [cmd, args, options] = world.execCalls[0];
	assert.equal(cmd, "yt-dlp");
	assert.deepEqual(args.slice(0, 3), ["--print", "duration", "-g"]);
	assert.equal(options.timeout, 15000);
	world.exec = () => "NA\r\nhttps://stream/y";
	assert.deepEqual(await getYouTubeStreamInfo(ID), { streamUrl: "https://stream/y", duration: null });
	world.exec = () => "";
	assert.deepEqual(await getYouTubeStreamInfo(ID), { error: "yt-dlp failed: missing stream URL" });
	world.exec = () => "garbage\nhttps://stream/w";
	assert.deepEqual(await getYouTubeStreamInfo(ID), { streamUrl: "https://stream/w", duration: null });
	world.exec = () => "10";
	assert.deepEqual(await getYouTubeStreamInfo(ID), { error: "yt-dlp failed: missing stream URL" });
});

test("yt-dlp failures are mapped to guidance", async () => {
	const { getYouTubeStreamInfo } = await load();
	const cases: [unknown, string][] = [
		[execError({ code: "ENOENT" }), "yt-dlp is not installed. Install with: brew install yt-dlp"],
		[execError({ killed: true }), "yt-dlp timed out fetching video info"],
		[execError({ stderr: "ERROR: Private video" }), "Video is private or unavailable"],
		[execError({ stderr: Buffer.from("Sign in to confirm") }), "Video is age-restricted and requires authentication"],
		[execError({ stderr: "Video not available" }), "Video is unavailable in your region or has been removed"],
		[execError({ stderr: "This live event" }), "Cannot extract frames from a live stream"],
		[execError({ stderr: "weird   stderr" }), "yt-dlp failed: weird stderr"],
		[execError({}, "message only"), "yt-dlp failed: message only"],
		[execError({}, ""), "yt-dlp failed"],
		["string failure", "yt-dlp failed: string failure"],
	];
	for (const [thrown, expected] of cases) {
		world.exec = () => {
			throw thrown;
		};
		assert.deepEqual(await getYouTubeStreamInfo(ID), { error: expected });
	}
});

test("frame extraction uses supplied or fetched stream info and maps ffmpeg failures", async () => {
	const { extractYouTubeFrame } = await load();
	world.exec = (cmd: string) => (cmd === "yt-dlp" ? "30\nhttps://stream/f" : Buffer.from("jpeg"));
	assert.deepEqual(await extractYouTubeFrame(ID, 7), {
		data: Buffer.from("jpeg").toString("base64"),
		mimeType: "image/jpeg",
	});
	const ffmpeg = world.execCalls.find((c: unknown[]) => c[0] === "ffmpeg");
	assert.deepEqual(ffmpeg?.[1].slice(0, 4), ["-ss", "7", "-i", "https://stream/f"]);
	world.execCalls.length = 0;
	await extractYouTubeFrame(ID, 1, { streamUrl: "https://stream/given", duration: null });
	assert.deepEqual(
		world.execCalls.map((c: unknown[]) => c[0]),
		["ffmpeg"],
	);
	world.exec = () => Buffer.alloc(0);
	assert.deepEqual(await extractYouTubeFrame(ID, 1, { streamUrl: "u", duration: 1 }), {
		error: "ffmpeg failed: empty output",
	});
	world.exec = () => {
		throw execError({ code: "ENOENT" });
	};
	assert.match(
		((await extractYouTubeFrame(ID, 1, { streamUrl: "u", duration: 1 })) as any).error,
		/ffmpeg is not installed/,
	);
	world.exec = () => {
		throw execError({ stderr: "boom" });
	};
	assert.deepEqual(await extractYouTubeFrame(ID, 1), { error: "yt-dlp failed: boom" });
});

test("frame batches report partial success, total failure and stream errors", async () => {
	const { extractYouTubeFrames } = await load();
	const info = { streamUrl: "https://stream/b", duration: 3700 };
	world.exec = () => Buffer.from("jpeg");
	const ok = await extractYouTubeFrames(ID, [5, 3661], info);
	assert.equal(ok.error, null);
	assert.equal(ok.duration, 3700);
	assert.deepEqual(
		ok.frames.map((f) => f.timestamp),
		["0:05", "1:01:01"],
	);
	let calls = 0;
	world.exec = () => {
		if (calls++ === 0) throw execError({ stderr: "first failed" });
		return Buffer.from("jpeg");
	};
	const partial = await extractYouTubeFrames(ID, [1, 2], info);
	assert.equal(partial.frames.length, 1);
	assert.equal(partial.error, null);
	world.exec = () => {
		throw execError({ stderr: "always failed" });
	};
	const failed = await extractYouTubeFrames(ID, [1], info);
	assert.deepEqual(failed, { frames: [], duration: 3700, error: "ffmpeg failed: always failed" });
	assert.deepEqual(await extractYouTubeFrames(ID, [], info), { frames: [], duration: 3700, error: null });
	world.exec = () => {
		throw execError({ code: "ENOENT" });
	};
	assert.deepEqual(await extractYouTubeFrames(ID, [1]), {
		frames: [],
		duration: null,
		error: "yt-dlp is not installed. Install with: brew install yt-dlp",
	});
});
