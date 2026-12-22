/** Fixed diagnostic for a router-blocked provider; never carries a provider response. */
export const PROVIDER_BLOCKED = "Provider route blocked.";

const LEADING_STATUS = /^(?:HTTP(?:\/\d(?:\.\d)?)?\s+)?([45]\d{2})(?=$|\s|:)(?!\s+(?:tokens?|bytes?|requests?)\b)/i;
// Core's `formatProviderError` wrappers, `<prefix> (<status>): <body>`: chat providers use
// `<provider> API error` (`OpenAI`, `Azure OpenAI`, `Mistral`, `System One API`); the classifier
// transports use the fixed labels `OpenAI Decisions error` and `llama.cpp error`. Any other
// parenthesized number is prose, so it can neither invent a status nor outrank the body's structured one.
// Unlisted labels are ignored by design (`Gateway error (503): ...` is prose): a new core wrapper
// label must be added here.
const PREFIXED_STATUS = /^(?:[^{}()\r\n]* API|OpenAI Decisions|llama\.cpp) error \(([45]\d{2})\): /;
// Require an affirmative statement about service for the credential, not a request, model or permission.
const SERVICE_DENIAL =
	/^(?:forbidden:\s*)?(?:(?:(?:the )?service(?: access)?|access to (?:the )?service) (?:is |has been )?(?:(?:permanently|indefinitely) )?(?:disabled|denied) for (?:this |the |your |the supplied )?(?:api (?:key|credentials?)|credentials?)|(?:this |the |your )(?:api (?:key|credentials?)|credentials?) (?:is |has been )?(?:(?:permanently|indefinitely) )?(?:disabled|denied access to (?:the )?service))(?: until further notice)?(?:[.!;](?=\s|$)|$)/i;
const TERMINAL_WORDING = /\b(?:do not retry|don't retry|until further notice)\b/gi;
const TEMPORARY_DENIAL =
	/\b(?:temporar(?:y|ily)|transient|try again|retry|resum(?:es?|ing)|restor(?:ed|es?)|re-enabled|restriction lifts|wait|cool-?down|until|before|after|today|tomorrow|later|shortly|soon|expires?|duration|seconds?|minutes?|hours?|days?|weeks?|months?)\b|\b\d+(?:\.\d+)?\s*[smhdw](?=\d|\b)/i;
const ALLOWANCE_EXHAUSTION =
	/\b(?:reached (?:your (?:monthly|weekly|daily|session|\d+[- ]hours?|five[- ]hour)|today's) [^\n]*?(?:allowance|limit|quota)|monthly google ai ultra allowance reached|(?:monthly|weekly|daily|session|\d+[- ]hours?|five[- ]hour) (?:usage )?(?:quota|allowance|limit) (?:reached|exceeded|exhausted)|(?:tokens|requests|usage|allowance) per (?:month|week|day))\b/i;
const PER_MINUTE_LIMIT = /\b(?:per minute|requests per minute|tokens per minute|rpm|tpm)\b/i;
const MODEL_NOT_ON_PLAN =
	/\bnot available on the .+? plan\b|\blimit:\s*0\s+(?:requests|tokens|usage|allowance) per (?:day|week|month)\b/i;
const RESET_IN = /\bresets in (?:(\d+)d(?:\s+(\d+)h)?|(\d+)h(?:\s+(\d+)m)?|(\d+)m)\b/i;
const MIN_RESET_MS = 60_000;
const MAX_RESET_MS = 31 * 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
// The period word of the wording `ALLOWANCE_EXHAUSTION` matched, first one wins. `session` names no length.
const PERIOD =
	/\b(?:(month)(?:ly)?|(week)(?:ly)?|(daily|day|today's)|(\d+)[- ]hours?|(five)[- ]hour|session)(?![\w-])/i;
// The unit the matched wording says ran out. `usage` and `allowance` name none, and neither does a period alone.
const UNIT = /\b(tokens|requests) per (?:month|week|day)\b/i;
function record(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function string(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function list(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function parseJson(text: string): Record<string, unknown> | undefined {
	try {
		return record(JSON.parse(text));
	} catch {
		return undefined;
	}
}

function parseBody(text: string): Record<string, unknown> {
	const start = text.indexOf("{");
	if (start < 0) return {};
	const body = text.slice(start);
	return parseJson(body) ?? {};
}

function rpcSignals(body: Record<string, unknown>) {
	const error = record(body.error ?? body);
	const codes = [error.status, error.type, error.code].map(string);
	const delays: string[] = [];
	for (const value of list(error.details)) {
		const detail = record(value);
		const type = string(detail["@type"]);
		if (/^(?:type\.googleapis\.com\/google\.rpc\.|google\.rpc\.)?RetryInfo$/.test(type)) {
			delays.push(string(detail.retryDelay));
		} else if (/^(?:type\.googleapis\.com\/google\.rpc\.|google\.rpc\.)?ErrorInfo$/.test(type)) {
			codes.push(string(detail.reason));
		}
	}
	return { status: error.code, codes, prose: string(error.message), delays };
}

function inspectError(errorMessage: string | undefined) {
	const text = (errorMessage ?? "").trim();
	const leading = LEADING_STATUS.exec(text) ?? PREFIXED_STATUS.exec(text);
	const { status, codes, prose, delays } = rpcSignals(parseBody(text));
	const http = leading ? Number(leading[1]) : status;
	const rawBody = text
		.slice(leading?.[0].length ?? 0)
		.replace(/^\s*:\s*/, "")
		.trim();
	const jsonStart = rawBody.indexOf("{");
	const complete = jsonStart < 0 || (jsonStart === 0 && parseJson(rawBody) !== undefined);
	const body = jsonStart === 0 ? prose : rawBody;
	return { http, status, codes, delays, complete, body };
}

/** Whether `errorMessage` is an affirmative, non-temporary denial of service for the credential (HTTP 403). */
export function isProviderDenied(errorMessage: string | undefined): boolean {
	const { http, status, codes, delays, complete, body } = inspectError(errorMessage);
	if (http !== 403 || (typeof status === "number" && status !== 403)) return false;
	return (
		complete &&
		SERVICE_DENIAL.test(body) &&
		!TEMPORARY_DENIAL.test(body.replace(TERMINAL_WORDING, "")) &&
		delays.length === 0 &&
		!codes.some((code) => code === "UNAVAILABLE" || code === "SAFETY" || code === "UNAUTHENTICATED")
	);
}

/** The length of the period an allowance wording names: 30 d, 7 d, 24 h or its stated hours; none for `session`. */
function periodOf(wording: string): number | undefined {
	// Every wording `ALLOWANCE_EXHAUSTION` matches holds one of these words.
	const [, month, week, day, hours, five] = PERIOD.exec(wording) as RegExpExecArray;
	if (month) return 30 * 24 * HOUR_MS;
	if (week) return 7 * 24 * HOUR_MS;
	if (day) return 24 * HOUR_MS;
	const count = five ? 5 : Number(hours ?? 0);
	return count > 0 ? count * HOUR_MS : undefined;
}

/** What `parseAllowanceExhaustion` read from a quota refusal. */
export interface AllowanceExhaustion {
	/** When the allowance is back, from a valid `resets in ...` duration. */
	resetAt?: number;
	/** Length of the period the matched wording names; absent when it names none (`session`). */
	periodMs?: number;
	/** The unit the matched wording says ran out (`tokens per day`); absent when it names none. */
	unit?: "requests" | "tokens";
}

/**
 * Parse a terminal monthly/daily allowance 429 on an unmeasured provider (not a per-minute limit). Returns
 * `undefined` for anything else. Every field comes from the wording already matched: nothing is recognised for
 * its period or its unit alone.
 */
export function parseAllowanceExhaustion(
	errorMessage: string | undefined,
	now: number,
): AllowanceExhaustion | undefined {
	const { http, status, complete, body } = inspectError(errorMessage);
	if (http !== 429 || (typeof status === "number" && status !== 429) || !complete) return undefined;
	const wording = ALLOWANCE_EXHAUSTION.exec(body);
	if (!wording || PER_MINUTE_LIMIT.test(body) || MODEL_NOT_ON_PLAN.test(body)) return undefined;
	const periodMs = periodOf(wording[0]);
	const unit = UNIT.exec(wording[0])?.[1]?.toLowerCase() as AllowanceExhaustion["unit"];
	const period = { ...(periodMs === undefined ? {} : { periodMs }), ...(unit ? { unit } : {}) };
	const match = RESET_IN.exec(body);
	if (!match) return period;
	const [, days, dayHours, hours, hourMinutes, minutes] = match;
	const durationMs =
		((Number(days ?? 0) * 24 + Number(dayHours ?? hours ?? 0)) * 60 + Number(hourMinutes ?? minutes ?? 0)) * 60_000;
	return durationMs >= MIN_RESET_MS && durationMs <= MAX_RESET_MS ? { resetAt: now + durationMs, ...period } : period;
}
