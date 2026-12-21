import { expect, test, vi } from "vitest";
import { captureStream } from "../src/capture.ts";

test("captureStream records writes and invokes either callback overload", () => {
	const chunks: string[] = [];
	const write = captureStream((text) => chunks.push(text));
	const callback = vi.fn();
	expect(write("one")).toBe(true);
	expect(write(Buffer.from("two"), callback)).toBe(true);
	expect(write("three", "utf8", callback)).toBe(true);
	expect(chunks).toEqual(["one", "two", "three"]);
	expect(callback).toHaveBeenCalledTimes(2);
	expect(callback).toHaveBeenCalledWith();
});
