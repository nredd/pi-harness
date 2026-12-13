import { afterEach, vi } from "vitest";

process.env.PI_OFFLINE = "1";

afterEach(() => {
	vi.useRealTimers();
});
