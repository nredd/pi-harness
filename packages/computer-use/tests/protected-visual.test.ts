import { expect, onTestFinished, test } from "vitest";
import { installFakeDesktop, lookPayload } from "./support/fake-desktop.mjs";
import { desktopDetails } from "./support/tool-details.ts";

test.each(["protected_ax_identity_changed", "protected_ax_unconfirmed"])(
	"macOS visual observation reports %s without an image",
	async (reason) => {
		const fake = await installFakeDesktop(onTestFinished, { platform: "macos" });
		fake.lookPayload = () => lookPayload({ image: false, window: { metadata: { visualWithheldReason: reason } } });
		const { result, text } = await fake.observe({ mode: "visual" });
		expect(result.content.map(({ type }: { type: string }) => type)).toEqual(["text"]);
		expect(text).toContain(`Visual output withheld (${reason}).`);
		expect(result.details.imageReason).toBe(reason);
		expect(desktopDetails(result).capture.width).toBe(0);
	},
);

test("macOS observation without a protection refusal still attaches the image", async () => {
	const fake = await installFakeDesktop(onTestFinished, { platform: "macos" });
	fake.lookPayload = () => lookPayload();
	const { result, text } = await fake.observe({ mode: "visual" });
	expect(result.content.map(({ type }: { type: string }) => type)).toEqual(["text", "image"]);
	expect(text).not.toContain("Visual output withheld");
	expect(result.details.imageReason).toBe("fallback_recovery");
});
