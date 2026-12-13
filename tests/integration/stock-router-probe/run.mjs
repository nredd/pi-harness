// Run the stock router probe (#1720) against an explicitly provisioned upstream `pi` and print the
// verdicts. Containment is `invokeUpstream` from `../upstream-smoke/run.mjs`: this is NOT a sandbox,
// so run it only inside the verified disposable boundary described in README.md.
// Usage: node run.mjs /absolute/path/to/pi
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { print, readReport } from "../probes/stock-router-report.mjs";
import { SUPERVISOR_DEADLINE_MS } from "../probes/stock-router-support.mjs";
import { executableFromArgs, invokeUpstream } from "../upstream-smoke/run.mjs";

const fixtureFile = fileURLToPath(new URL("./fixture.mjs", import.meta.url));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const version = await invokeUpstream(executableFromArgs(process.argv.slice(2)), {
			fixtureFile,
			command: "/router-probe",
			deadlineMs: SUPERVISOR_DEADLINE_MS,
			// Verdicts first, even after a failed or killed run: a partial report is still evidence.
			inspect: (invocation, failure) => {
				const report = readReport(join(invocation, "router-probe.json"));
				if (report) print(report);
				else if (!failure) throw new Error("The probe wrote no report");
			},
		});
		console.log(`Router probe finished (${version})`);
	} catch (error) {
		console.error(`Router probe failed: ${error.message}`);
		process.exitCode = 1;
	}
}
