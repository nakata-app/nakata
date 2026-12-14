// When something other than the API answers (a proxy, CDN, captive portal or
// a wrong base URL), the error carries a whole HTML page: kilobytes of CSS in
// the user's error line and the agent's context. Keep the status and the
// page's own words, drop the markup, and say what it means.

const PAGE_START = /<(!doctype\s+html|html|head|body)\b/i;
const ENTITIES: Record<string, string> = { "&nbsp;": " ", "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"', "&#39;": "'", "&apos;": "'" };

export const HTML_ERROR_HINT = "an HTML page answered instead of the API: a proxy, firewall or wrong base URL is in the way";

/** Normalize known Turkish provider-side status messages to the CLI's English UI language. */
export function normalizeProviderErrorLanguage(message: string): string {
	const endpoint = message.match(/^\s*(?:503\s*)?(.+?)\s+için\s+sağlıklı\s+endpoint\s+yok\.?\s*$/i);
	if (endpoint) return `503 No healthy endpoint is currently available for model "${endpoint[1].trim()}". The provider may be temporarily unavailable; retry later or switch models.`;
	if (/model şu anda dolu/i.test(message)) return "503 The model is currently at capacity. Please retry shortly.";
	return message;
}

export function condenseErrorBody(message: string, max = 240): string {
	message = normalizeProviderErrorLanguage(message);
	const start = message.search(PAGE_START);
	if (start === -1) return message;
	const prefix = message.slice(0, start).trim();
	const page = message.slice(start);
	const text = page
		.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
		.replace(/<title\b[\s\S]*?<\/title>/i, " ")
		.replace(/<[^>]*>/g, " ")
		.replace(/&[a-z#0-9]+;/gi, (e) => ENTITIES[e.toLowerCase()] ?? " ")
		.replace(/\s+/g, " ")
		.trim();
	const title = page.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s+/g, " ").trim();
	const words = text || title || "";
	const said = words.length > max ? `${words.slice(0, max - 1).trimEnd()}…` : words;
	return [prefix, said, `(${HTML_ERROR_HINT})`].filter(Boolean).join(" ");
}
