import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	INSPECTOR_OPEN_EVENT,
	type InspectorHandle,
	type InspectorOpenPayload,
	openInspector,
} from "../src/inspector-client.ts";

const report = { title: "Settings", body: "Synthetic settings" };
const handle: InspectorHandle = { update() {}, close() {}, closed: Promise.resolve() };

function host(listener?: (event: string, payload: InspectorOpenPayload) => void): ExtensionAPI {
	return { events: { emit: listener ?? (() => {}) } } as unknown as ExtensionAPI;
}

function context(hasUI: boolean, mode?: string): ExtensionContext {
	return { hasUI, mode, sessionManager: { getSessionId: () => "synthetic-session" } } as unknown as ExtensionContext;
}

describe("inspector client", () => {
	it("keeps headless and RPC reports on their existing fallback", () => {
		const pi = host(() => {
			throw new Error("unexpected event");
		});
		expect(openInspector(pi, context(false), report)).toBeUndefined();
		expect(openInspector(pi, context(true, "rpc"), report)).toBeUndefined();
	});

	it("emits the report and preserves the first synchronous claim", () => {
		const other: InspectorHandle = { ...handle };
		const pi = host((event, payload) => {
			expect(event).toBe(INSPECTOR_OPEN_EVENT);
			expect(payload).toMatchObject({ ...report, version: 1, sessionId: "synthetic-session" });
			payload.claim(handle);
			payload.claim(other);
		});
		expect(openInspector(pi, context(true), report)).toBe(handle);
		expect(openInspector(host(), context(true), report)).toBeUndefined();
	});
});
