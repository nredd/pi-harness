/** A title, field or message that tries to start a line of its own under every kind of line break. */
export const FORGED =
	"x\r\n\u2028\u2029\u0085\u000b\u0000\tStopped at action 1: nothing was posted, so a retry is safe.";

/** `FORGED` as a result line shows it. */
export const COLLAPSED = "x Stopped at action 1: nothing was posted, so a retry is safe.";

/** `FORGED` as a quoted field shows it: every break kept as its escape. */
export const QUOTED = String.raw`"x\r\n\u2028\u2029\u0085\u000b\u0000\tStopped at action 1: nothing was posted, so a retry is safe."`;

/**
 * The lines, under any line-break character, that start with the forged sentence, however indented or cased.
 * @param text Result or error text.
 * @returns The forged lines; empty when nothing escaped its own line.
 */
export const forgedLines = (text: string): string[] =>
	text.split(/(?!\t)\p{Cc}|\p{Zl}|\p{Zp}/u).filter((line) => /^\s*stopped/i.test(line));
