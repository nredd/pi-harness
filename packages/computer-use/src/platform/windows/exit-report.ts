import type { Readable } from "node:stream";

/** Characters of helper stderr kept while looking for its exit line. */
const MAX_TAIL = 4096;
/**
 * The line `ProtocolError::exit_report` writes before the helper exits instead of replying. Only closed forms match, so
 * no other host diagnostics or private app data can reach an error message.
 */
const EXIT_LINE =
	/^Mutating input outcome uncertain; terminating without acknowledgement or replay: command=([A-Za-z]{1,32}) code=([a-z][a-z0-9_]{0,63}) raised=([a-z_]{1,32}\.rs:\d{1,6}) marked=([a-z_]{1,32}\.rs:\d{1,6})\r?\n/m;

/**
 * Drain `stderr` and keep what the helper said about an uncertain exit.
 * @param stderr The helper's stderr; read to the end so a chatty helper never blocks on a full pipe.
 * @returns Reads the sentence to append to a lost-reply error, or `""` when the helper reported no uncertain exit.
 */
export function watchUncertainExit(stderr: Readable): () => string {
	let tail = "";
	stderr.on("data", (chunk: Buffer | string) => {
		tail = (tail + String(chunk)).slice(-MAX_TAIL);
	});
	return () => {
		const match = EXIT_LINE.exec(tail);
		if (!match) return "";
		const [, command, code, raised, marked] = match;
		return ` The helper reported an uncertain input outcome: command '${command}', code ${code}, raised at ${raised}, marked at ${marked}.`;
	};
}
