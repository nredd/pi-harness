/**
 * Build a commit message from the caller's subject and optional body.
 *
 *   <subject>
 *
 *   [why]
 *
 *   Changes:
 *   - ...
 *
 *   Co-Authored-By: Claude <noreply@anthropic.com>
 */

export const ATTRIBUTION = "Co-Authored-By: Claude <noreply@anthropic.com>";
export interface CommitMessageInput {
	subject: string;
	why?: string;
	changes?: readonly string[];
}

/** Returns a human-readable reason the subject is unacceptable, or undefined. */
export function validateSubject(subject: string): string | undefined {
	const s = subject.trim();
	if (!s) return "subject is empty";
	if (s !== subject) return "subject has leading or trailing whitespace";
	if (s.includes("\n")) return "subject must be one line";
	return undefined;
}

export function buildCommitMessage(input: CommitMessageInput): string {
	const parts = [input.subject.trim()];
	const why = input.why?.trim();
	if (why) parts.push("", why);
	const changes = (input.changes ?? []).map((c) => c.trim()).filter(Boolean);
	if (changes.length > 0) parts.push("", "Changes:", ...changes.map((c) => `- ${c.replace(/^-\s*/, "")}`));
	parts.push("", ATTRIBUTION, "");
	return parts.join("\n");
}
