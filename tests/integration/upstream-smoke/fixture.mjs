import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export default function (pi) {
	pi.registerCommand("upstream-smoke", {
		description: "Exercise the isolated upstream extension command",
		handler: async () => {
			await writeFile(join(process.cwd(), "invoked"), "upstream-smoke\n", { flag: "wx" });
		},
	});
}
