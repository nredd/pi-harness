import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, expect, it, onTestFinished } from "vitest";
import { enterpriseCases, materializeEnterpriseCase } from "../../../test-lib/src/enterprise-corpus.ts";
import { loadModelAliases } from "../../src/titles/aliases.ts";

/** The subagents reader runs the same conformance cases. */
describe.skipIf(process.platform === "win32")("enterprise.local.json conformance corpus (aliases)", () => {
	// This reader consumes only `subagents.modelAliases`; every non-valid case must yield none.
	it.each(enterpriseCases())("$name -> aliases for a $verdict manifest", (entry) => {
		const agentDir = makeTestTempDir("kit-enterprise-corpus-", onTestFinished);
		materializeEnterpriseCase(entry, agentDir);
		expect(loadModelAliases(agentDir)).toEqual(entry.aliases);
	});
});
