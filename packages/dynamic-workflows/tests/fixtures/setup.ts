import { afterEach, vi } from "vitest";
import { measureSkillExamples } from "./example-coverage.ts";

process.env.PI_OFFLINE = "1";
measureSkillExamples();

afterEach(() => {
	vi.useRealTimers();
});
