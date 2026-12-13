import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { freshImport, withConfig } from "./fixtures/harness.ts";

type Mod = typeof import("../src/extract.ts");
type Any = (...args: any[]) => any;

const YT = "https://www.youtube.com/watch?v=abcdefghijk";
const VIDEO = "/media/clip.mp4";
const FRAME = { data: "AAAA", mimeType: "image/jpeg" };

/** Behavior of the media and GitHub collaborators for one test. */
const world: Record<string, Any> = {};

function reset(): void {
	for (const key of Object.keys(world)) delete world[key];
	Object.assign(world, {
		image: () => true,
		isVideo: (url: string) => (url === VIDEO ? { absolutePath: "/abs/clip.mp4" } : null),
		duration: async () => 100,
		videoFrame: async () => FRAME,
		extractVideo: async () => null,
		ytEnabled: () => true,
		ytInfo: async () => ({ duration: 100 }),
		ytFrame: async () => FRAME,
		ytFrames: async () => ({ frames: [{ ...FRAME, timestamp: "0:00" }], error: null, duration: 100 }),
		ytExtract: async () => null,
		ghIssue: async () => null,
		gh: async () => null,
	});
}

beforeEach(() => {
	reset();
	vi.doMock("../src/feature-config.ts", async (original) => ({
		...(await original<object>()),
		isImageEnabled: () => world.image(),
	}));
	vi.doMock("../src/video-extract.ts", () => ({
		isVideoFile: (url: string) => world.isVideo(url),
		getLocalVideoDuration: (...args: unknown[]) => world.duration(...args),
		extractVideoFrame: (...args: unknown[]) => world.videoFrame(...args),
		extractVideo: (...args: unknown[]) => world.extractVideo(...args),
	}));
	vi.doMock("../src/youtube-extract.ts", async (original) => ({
		...(await original<object>()),
		isYouTubeEnabled: () => world.ytEnabled(),
		getYouTubeStreamInfo: (...args: unknown[]) => world.ytInfo(...args),
		extractYouTubeFrame: (...args: unknown[]) => world.ytFrame(...args),
		extractYouTubeFrames: (...args: unknown[]) => world.ytFrames(...args),
		extractYouTube: (...args: unknown[]) => world.ytExtract(...args),
	}));
	vi.doMock("../src/github-issue-pr.ts", async (original) => ({
		...(await original<object>()),
		extractGitHubIssuePr: (...args: unknown[]) => world.ghIssue(...args),
	}));
	vi.doMock("../src/github-extract.ts", async (original) => ({
		...(await original<object>()),
		extractGitHub: (...args: unknown[]) => world.gh(...args),
	}));
});

afterEach(() => {
	for (const file of ["feature-config", "video-extract", "youtube-extract", "github-issue-pr", "github-extract"])
		vi.doUnmock(`../src/${file}.ts`);
});

async function load(config?: unknown): Promise<Mod> {
	withConfig(config);
	return await freshImport<Mod>("extract.ts");
}

const run = async (target: string, options: Parameters<Mod["extractContent"]>[2] = {}, signal?: AbortSignal) => {
	const mod = await load();
	return mod.extractContent(target, signal, options);
};

test("frame requests are refused when images are disabled or the gate fails", async () => {
	world.image = () => false;
	assert.match((await run(VIDEO, { frames: 2 })).error ?? "", /Image fetching is disabled by image.enabled/);
	world.image = () => {
		throw new Error("bad image config");
	};
	assert.equal((await run(VIDEO, { timestamp: "5" })).error, "bad image config");
	world.image = () => {
		throw "string config failure";
	};
	assert.equal((await run(VIDEO, { timestamp: "5" })).error, "string config failure");
});

test("frames from YouTube need stream info with a duration", async () => {
	world.ytInfo = async () => ({ error: "no streams" });
	assert.equal((await run(YT, { frames: 3 })).error, "no streams");
	world.ytInfo = async () => ({ duration: null });
	assert.match((await run(YT, { frames: 3 })).error ?? "", /Cannot determine video duration/);
	world.ytInfo = async () => ({ duration: 100 });
	const ok = await run(YT, { frames: 3 });
	assert.equal(ok.error, null);
	assert.equal(ok.duration, 100);
	world.ytFrames = async () => ({ frames: [], error: null, duration: null });
	assert.equal((await run(YT, { frames: 3 })).error, "Frame extraction failed");
	world.ytFrames = async () => ({ frames: [], error: "denied", duration: null });
	assert.equal((await run(YT, { frames: 3 })).error, "denied");
});

test("frames from local videos", async () => {
	world.isVideo = () => {
		throw new Error("bad path");
	};
	assert.equal((await run(VIDEO, { frames: 3 })).error, "bad path");
	world.isVideo = () => {
		throw new Error("bad path");
	};
	assert.equal((await run(VIDEO, { timestamp: "5" })).error, "bad path");
	assert.equal((await run(VIDEO, { timestamp: "5", frames: 2 })).error, "bad path");
	assert.equal((await run(VIDEO)).error, "bad path");
	reset();
	world.duration = async () => ({ error: "ffprobe missing" });
	assert.equal((await run(VIDEO, { frames: 3 })).error, "ffprobe missing");
	world.duration = async () => 30.7;
	const ok = await run(VIDEO, { frames: 3 });
	assert.equal(ok.frames?.length, 3);
	assert.equal(ok.duration, 30.7);
	world.videoFrame = async (_path: string, t: number) => (t === 0 ? FRAME : { error: "decode failed" });
	assert.equal((await run(VIDEO, { frames: 3 })).frames?.length, 1);
	world.videoFrame = async () => ({ error: "decode failed" });
	assert.equal((await run(VIDEO, { frames: 3 })).error, "decode failed");
	assert.match((await run("/media/notes.txt", { frames: 3 })).error ?? "", /only works with YouTube and local video/);
});

test("timestamps are parsed in every accepted format", async () => {
	for (const timestamp of ["bogus", "1:2:3:4", "-5", "5-", "20-10", "a:b"]) {
		assert.match((await run(VIDEO, { timestamp })).error ?? "", /Invalid timestamp format/, timestamp);
	}
	const seconds: string[] = [];
	world.videoFrame = async (_path: string, t: number) => {
		seconds.push(String(t));
		return FRAME;
	};
	for (const timestamp of ["85", "1:25", "0:01:25", "1:00-1:10"]) {
		const result = await run(VIDEO, { timestamp });
		assert.equal(result.error, null, timestamp);
	}
	assert.ok(seconds.includes("85"));
	assert.ok(seconds.includes("60") && seconds.includes("70"));
});

test("timestamps on local videos", async () => {
	const frames = await run(VIDEO, { timestamp: "10-40" });
	assert.equal(frames.frames?.length, 6);
	assert.equal((await run(VIDEO, { timestamp: "10-40", frames: 2 })).frames?.length, 2);
	assert.equal((await run(VIDEO, { timestamp: "10", frames: 3 })).frames?.length, 3);
	assert.equal((await run(VIDEO, { timestamp: "10", frames: 1 })).frames?.length, 1);
	assert.equal((await run(VIDEO, { timestamp: "10-12", frames: 4 })).frames?.length, 1);
	const single = await run(VIDEO, { timestamp: "10" });
	assert.equal(single.thumbnail?.data, "AAAA");
	world.videoFrame = async () => ({ error: "cannot seek" });
	assert.equal((await run(VIDEO, { timestamp: "10" })).error, "cannot seek");
	assert.equal((await run(VIDEO, { timestamp: "10-40" })).error, "cannot seek");
	assert.match(
		(await run("/media/notes.txt", { timestamp: "10" })).error ?? "",
		/only works with YouTube and local video/,
	);
});

test("timestamps on YouTube videos", async () => {
	world.ytInfo = async () => ({ error: "no streams" });
	for (const options of [{ timestamp: "10-40" }, { timestamp: "10", frames: 2 }, { timestamp: "10" }]) {
		const result = await run(YT, options);
		assert.equal(result.error, "no streams");
	}
	world.ytInfo = async () => ({ duration: 50 });
	assert.match((await run(YT, { timestamp: "10-90" })).error ?? "", /exceeds video duration \(0:50\)/);
	assert.match((await run(YT, { timestamp: "10", frames: 30 })).error ?? "", /exceeds video duration/);
	assert.match((await run(YT, { timestamp: "60" })).error ?? "", /exceeds video duration/);
	world.ytFrames = async () => ({ frames: [{ ...FRAME, timestamp: "0:10" }], error: null, duration: null });
	assert.equal((await run(YT, { timestamp: "10-40" })).error, null);
	assert.equal((await run(YT, { timestamp: "10-40", frames: 3 })).error, null);
	assert.equal((await run(YT, { timestamp: "10", frames: 3 })).error, null);
	world.ytInfo = async () => ({ duration: null });
	assert.equal((await run(YT, { timestamp: "9000-9100" })).error, null);
	assert.equal((await run(YT, { timestamp: "9000", frames: 2 })).error, null);
	const single = await run(YT, { timestamp: "9000" });
	assert.equal(single.mimeType, "image/jpeg");
	world.ytFrame = async () => ({ error: "frame failed" });
	assert.equal((await run(YT, { timestamp: "9000" })).error, "frame failed");
});

test("local video analysis", async () => {
	world.isVideo = (url: string) => {
		if (url === "bad") throw new Error("bad path");
		return { absolutePath: "/abs/clip.mp4" };
	};
	assert.equal((await run("bad")).error, "bad path");
	assert.match((await run(VIDEO)).error ?? "", /Video analysis requires Gemini access/);
	world.extractVideo = async () => ({ url: VIDEO, title: "v", content: "analysis", error: null });
	assert.equal((await run(VIDEO)).content, "analysis");
	const controller = new AbortController();
	world.extractVideo = async () => {
		controller.abort();
		return { url: VIDEO, title: "v", content: "late", error: null };
	};
	assert.equal((await run(VIDEO, {}, controller.signal)).error, "Aborted");
	world.extractVideo = async () => {
		throw new Error("This operation was aborted");
	};
	assert.equal((await run(VIDEO)).error, "Aborted");
	world.extractVideo = async () => {
		throw new Error("gemini exploded");
	};
	assert.equal((await run(VIDEO)).error, "gemini exploded");
});

test("GitHub extraction results, aborts and configuration errors", async () => {
	const target = "https://github.com/owner/repo";
	const hit = { url: target, title: "t", content: "gh", error: null };
	world.ghIssue = async () => hit;
	assert.equal((await run(target)).content, "gh");
	const controller = new AbortController();
	world.ghIssue = async () => {
		controller.abort();
		return null;
	};
	assert.equal((await run(target, {}, controller.signal)).error, "Aborted");
	for (const key of ["ghIssue", "gh"]) {
		reset();
		world[key] = async () => {
			throw new Error("This operation was aborted");
		};
		assert.equal((await run(target)).error, "Aborted", key);
		world[key] = async () => {
			throw new Error("Failed to parse config");
		};
		assert.equal((await run(target)).error, "Failed to parse config", key);
		world[key] = async () => {
			throw new Error("clone failed");
		};
		assert.doesNotMatch((await run("ftp://files.example/x")).error ?? "", /clone failed/, key);
	}
	reset();
	world.gh = async () => hit;
	assert.equal((await run(target)).content, "gh");
	const second = new AbortController();
	world.gh = async () => {
		second.abort();
		return null;
	};
	assert.equal((await run(target, {}, second.signal)).error, "Aborted");
	assert.match((await run("not a url")).error ?? "", /Invalid URL/);
});

test("YouTube extraction results, aborts and failures", async () => {
	world.ytEnabled = () => {
		throw new Error("bad youtube config");
	};
	assert.equal((await run(YT)).error, "bad youtube config");
	reset();
	world.ytExtract = async () => ({ url: YT, title: "yt", content: "transcript", error: null });
	assert.equal((await run(YT)).content, "transcript");
	world.ytExtract = async () => null;
	assert.match((await run(YT)).error ?? "", /Could not extract YouTube video content/);
	const controller = new AbortController();
	world.ytExtract = async () => {
		controller.abort();
		return null;
	};
	assert.equal((await run(YT, {}, controller.signal)).error, "Aborted");
	world.ytExtract = async () => {
		throw new Error("This operation was aborted");
	};
	assert.equal((await run(YT)).error, "Aborted");
	world.ytExtract = async () => {
		throw new Error("quota exceeded");
	};
	assert.equal((await run(YT)).error, "quota exceeded");
});

test("pre-aborted and mid-route aborts return the aborted result", async () => {
	const mod = await load({ fetchRouting: { providers: ["http"] } });
	const controller = new AbortController();
	controller.abort();
	assert.equal((await mod.extractContent("https://93.184.216.34/x", controller.signal)).error, "Aborted");
	const late = new AbortController();
	world.ghIssue = async () => {
		late.abort();
		return null;
	};
	assert.equal((await mod.extractContent("https://example.com/plain", late.signal)).error, "Aborted");
});
