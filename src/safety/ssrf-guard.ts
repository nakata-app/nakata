import { isIP } from "node:net";

export interface OutboundUrlVerdict {
	verdict: "ALLOW" | "BLOCK";
	reason: string;
}

const deny = (reason: string): OutboundUrlVerdict => ({ verdict: "BLOCK", reason });
const allow = (reason: string): OutboundUrlVerdict => ({ verdict: "ALLOW", reason });
const unsafe = /[\u0000-\u0020\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/u;
const metadata = new Set(["metadata.google.internal", "metadata.azure.internal", "metadata", "instance-data", "instance-data.ec2.internal"]);

function blockedV4(host: string): boolean {
	const [a = 0, b = 0] = host.split(".").map(Number);
	return a === 0 || a === 10 || a === 127 || a === 169 && b === 254 ||
		a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 ||
		a === 100 && b >= 64 && b <= 127 || a >= 224 ||
		a === 198 && (b === 18 || b === 19);
}

function blockedV6(host: string): boolean {
	const [left = "", right = ""] = host.split("::");
	const a = left ? left.split(":") : [];
	const b = right ? right.split(":") : [];
	const words = (host.includes("::") ? [...a, ...Array<string>(8 - a.length - b.length).fill("0"), ...b] : a).map(s => Number.parseInt(s, 16));
	const first = words[0] ?? 0;
	// Reject all mapped/compatible forms, even when the embedded IPv4 is public.
	return words.slice(0, 5).every(n => n === 0) && (words[5] === 0 || words[5] === 0xffff) ||
		(first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 ||
		(first & 0xffc0) === 0xfec0 || (first & 0xff00) === 0xff00;
}

function hostname(value: URL): string {
	return value.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
}

/** Offline lexical policy only: DNS resolution, redirects and connection pinning belong to the transport. */
export function evaluateOutboundUrlSafety(input: string, allowedHosts: readonly string[] = []): OutboundUrlVerdict {
	if (typeof input !== "string" || !input || input.length > 8192 || unsafe.test(input) || input.includes("\\")) return deny("unsafe URL characters");
	try {
		if (unsafe.test(decodeURIComponent(input).replace(/ /g, ""))) return deny("encoded control characters");
	} catch { return deny("invalid URL encoding"); }
	const authority = /^https?:\/\/([^/?#]+)/i.exec(input)?.[1];
	if (!authority) return deny("HTTP(S) URL required");
	if (authority.includes("@")) return deny("URL userinfo forbidden");
	let url: URL;
	try { url = new URL(input); } catch { return deny("invalid URL"); }
	if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return deny("scheme or userinfo forbidden");
	const host = hostname(url);
	if (!host) return deny("missing hostname");
	// Exact canonical host only; no wildcard, suffix or implicit model approval.
	if (allowedHosts.some(entry => entry.toLowerCase() === host)) return allow("explicit host allowlist");
	if (metadata.has(host) || host.endsWith(".localhost") || host === "localhost" || host.endsWith(".local") || !host.includes(".") && isIP(host) === 0) return deny("local or metadata host");
	const ip = isIP(host);
	if (ip === 4) {
		const raw = authority.replace(/:\d+$/, "").replace(/\.$/, "").toLowerCase();
		if (raw !== host || blockedV4(host)) return deny("restricted or noncanonical IPv4");
	}
	if (ip === 6 && blockedV6(host)) return deny("restricted IPv6");
	return allow("lexically public HTTP(S) URL");
}
