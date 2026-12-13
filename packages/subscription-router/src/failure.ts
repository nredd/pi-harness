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
	/^(?:forbidden:\s*)?(?:(?:(?:the )?service(?: access)?|access to (?:the )?service) (?:is |has been )?(?:disabled|denied) for (?:this |the |your |the supplied )?(?:api (?:key|credentials?)|credentials?)|(?:this |the |your )(?:api (?:key|credentials?)|credentials?) (?:is |has been )?(?:disabled|denied access to (?:the )?service))(?:[.!](?=\s|$)|$)/i;
const TEMPORARY_DENIAL =
	/\b(?:temporar(?:y|ily)|transient|try again|retry|resum(?:es?|ing)|restor(?:ed|es?)|re-enabled|restriction lifts|wait|cool-?down|until|later|shortly|soon|expires?|(?:seconds?|minutes?|hours?|days?))\b/i;
const JSON_TOKEN =
	/\s*(?:"(?:[^"\\\r\n]|\\.)*"|[{}[\],:]|true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?(?![\w.+-]))/y;
const CUT_MESSAGE = /^\s*,?\s*"message"\s*:\s*"(?:[^"\\\r\n]|\\.)*$/;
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

// Complete the longest token prefix we can close. JSON.parse checks the recovered
// structure; RPC fields still have to pass the same path and type checks as full JSON.
function recoverBody(text: string): Record<string, unknown> {
	const closers: string[] = [];
	let end = 0;
	let suffix = "";
	let pending = "";
	JSON_TOKEN.lastIndex = 0;
	for (let match = JSON_TOKEN.exec(text); match; match = JSON_TOKEN.exec(text)) {
		const token = match[0].trimStart();
		if (token === "{" || token === "[") closers.unshift(token === "{" ? "}" : "]");
		if ((token === "}" || token === "]") && closers.shift() !== token) break;
		if (token !== "," && token !== ":" && !(token.startsWith('"') && closers[0] === "}" && pending !== ":")) {
			end = JSON_TOKEN.lastIndex;
			suffix = closers.join("");
		}
		if (!closers.length) break;
		pending = token;
	}
	// Only top-level/error message prose may be partial. Quote completion here
	// cannot manufacture a quotaId, retryDelay or type from a cut string.
	// By construction both candidates below are valid JSON: a token prefix plus its closers, or a cut message completed in place.
	const json = CUT_MESSAGE.test(text.slice(end)) ? `${text}"${suffix}` : `${text.slice(0, end)}${suffix}`;
	return parseJson(json) as Record<string, unknown>;
}

function parseBody(text: string): Record<string, unknown> {
	const start = text.indexOf("{");
	if (start < 0) return {};
	const body = text.slice(start);
	return parseJson(body) ?? recoverBody(body);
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

/** Whether `errorMessage` is an affirmative, non-temporary denial of service for the credential (HTTP 403). */
export function isProviderDenied(errorMessage: string | undefined): boolean {
	const text = (errorMessage ?? "").trim();
	const leading = LEADING_STATUS.exec(text) ?? PREFIXED_STATUS.exec(text);
	const { status, codes, prose, delays } = rpcSignals(parseBody(text));
	const http = leading ? Number(leading[1]) : status;
	if (http !== 403 || (typeof status === "number" && status !== 403)) return false;
	const rawBody = text
		.slice(leading?.[0].length ?? 0)
		.replace(/^\s*:\s*/, "")
		.trim();
	const jsonStart = rawBody.indexOf("{");
	const complete = jsonStart < 0 || (jsonStart === 0 && parseJson(rawBody) !== undefined);
	const body = jsonStart === 0 ? prose : rawBody;
	return (
		complete &&
		SERVICE_DENIAL.test(body) &&
		!TEMPORARY_DENIAL.test(body) &&
		delays.length === 0 &&
		!codes.some((code) => code === "UNAVAILABLE" || code === "SAFETY" || code === "UNAUTHENTICATED")
	);
}
