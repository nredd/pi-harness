import { beforeEach } from "vitest";
import { __resetStepsState } from "../src/store.ts";

beforeEach(() => {
	__resetStepsState();
});
