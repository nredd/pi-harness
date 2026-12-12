import { writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Register `/upstream-smoke`, which writes `upstream-smoke\n` to `invoked` in the cwd once. */
export default function (pi) {
	pi.registerCommand("upstream-smoke", {
		description: "Exercise the isolated upstream extension command",
		handler: async () => {
			await writeFile(join(process.cwd(), "invoked"), "upstream-smoke\n", { flag: "wx" });
		},
	});
}
