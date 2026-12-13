// Remote-target HTTP probes: run against live hosts (Tor + Chrome transport)
// through the same allowlist/kill-switch machinery as loopback lab probes.
// Read-only by construction: every probe issues GETs only.
//
// Deliberately NOT part of the pure AttackTechnique contract (techniques
// never touch network); these are live-recon techniques driven by
// runRemoteProbes().

import { observeHttp } from "./target-adapter.ts";
import type { RawHit, Severity } from "./types.ts";

export interface RemoteProbe {
	readonly id: string;
	readonly title: string;
	/** Fetch bodies/headers, cached per URL for the whole run. */
	run(url: string, get: (url: string) => Promise<HttpObservation>): Promise<RawHit[]> | RawHit[];
}

export interface HttpObservation {
	status: number;
	headers: Record<string, string>;
	body: string;
}

function hit(ruleId: string, title: string, summary: string, evidence: string, remediation: string, severity: Severity, confidence: RawHit["confidence"], url: string): RawHit {
	return { ruleId, title, summary, path: url, startLine: 0, evidence, remediation, severity, confidence };
}

/** Clickjacking: no X-Frame-Options and no CSP frame-ancestors means embedding is allowed. */
export const clickjackingProbe: RemoteProbe = {
	id: "remote-clickjacking",
	title: "Clickjacking (frame protection absent)",
	run: async (url, get) => {
		const { headers } = await get(url);
		const xfo = headers["x-frame-options"];
		const csp = headers["content-security-policy"] ?? "";
		if (xfo || csp.toLowerCase().includes("frame-ancestors")) return [];
		return [hit(
			"remote-clickjacking-frame",
			"Page can be framed (clickjacking)",
			`No X-Frame-Options, no frame-ancestors on ${url}`,
			JSON.stringify({ xfo: xfo ?? null, csp: csp || null }),
			"Set X-Frame-Options: DENY or CSP frame-ancestors 'none'",
			"low",
			"high",
			url,
		)];
	},
};

/** CORS misconfiguration: ACAO * with credentials, or an echo/null origin. */
export const corsMisconfigProbe: RemoteProbe = {
	id: "remote-cors-misconfig",
	title: "CORS misconfiguration",
	run: async (url, get) => {
		const { headers } = await get(url);
		const acao = headers["access-control-allow-origin"];
		const acac = headers["access-control-allow-credentials"]?.toLowerCase();
		if (!acao) return [];
		const bad = (acao === "*" && acac === "true") || acao === "null";
		if (!bad) return [];
		return [hit(
			"remote-cors-origin-echo",
			"CORS misconfiguration",
			`ACAO ${acao}${acac === "true" ? " with credentials" : ""} on ${url}`,
			JSON.stringify({ acao, acac: acac ?? null }),
			"Restrict Access-Control-Allow-Origin to trusted origins; never combine ACAO:* with credentials",
			"medium",
			"medium",
			url,
		)];
	},
};

/** Cookie hygiene: defensive attribute audit on Set-Cookie-bearing responses. */
export const cookieHygieneProbe: RemoteProbe = {
	id: "remote-cookie-hygiene",
	title: "Cookie defensive attributes missing",
	run: async (url, get) => {
		const { headers } = await get(url);
		const raw = headers["set-cookie"] ?? "";
		const cookies = raw.split(/,(?=[^;]+?=)/).map((c) => c.trim()).filter(Boolean);
		const weak = cookies.filter((c) => !/httponly/i.test(c) || !/secure/i.test(c) || !/samesite/i.test(c));
		if (!weak.length) return [];
		return [hit(
			"remote-cookie-attributes",
			"Cookies missing defensive attributes",
			`${weak.length} cookie(s) without HttpOnly/Secure/SameSite`,
			weak.join(" ; ").slice(0, 300),
			"Set HttpOnly; Secure; SameSite=Lax on session cookies",
			"medium",
			"high",
			url,
		)];
	},
};

/** Unauthenticated JSON surfaces that leak structured data. */
export const jsonExposureProbe: RemoteProbe = {
	id: "remote-json-exposure",
	title: "Unauthenticated JSON endpoints exposed",
	run: async (base, get) => {
		const paths = ["/products.json?limit=1", "/cart.json", "/meta.json"];
		const hits: RawHit[] = [];
		for (const p of paths) {
			const url = `${base}${p}`;
			const { status, body } = await get(url);
			if (status === 200 && body.trimStart().startsWith("{")) {
				hits.push(hit(
					"remote-json-exposed",
					`JSON endpoint readable: ${p}`,
					`200 with JSON body (${body.length} bytes)`,
					body.slice(0, 200),
					"Rate-limit or gate storefront JSON if it leaks data you consider sensitive",
					"informational",
					"high",
					url,
				));
			}
		}
		return hits;
	},
};

/** Customer auth reachable from automation: hosted login renders and accepts a POST. */
export const authSurfaceProbe: RemoteProbe = {
	id: "remote-auth-surface",
	title: "Customer auth surface reachable from automation",
	run: async (base, get) => {
		const url = `${base}/account/login`;
		const { status, body } = await get(url);
		const hosted = body.includes("/authentication/") || body.includes("sign_in_preferences");
		const hasEmail = /input[^>]+type="email"|input[^>]+name="customer\[email\]"/.test(body);
		if (!hosted && !hasEmail) return [];
		return [hit(
			"remote-auth-reachable",
			"Customer login usable from scripts",
			`Login page renders a usable auth surface (${hosted ? "Shopify hosted auth" : "classic form"})`,
			JSON.stringify({ status, hosted, hasEmail }).slice(0, 200),
			"No action needed; enables OTP/login automation. Gate it if you see credential stuffing",
			"informational",
			"medium",
			url,
		)];
	},
};

export const remoteProbes: RemoteProbe[] = [clickjackingProbe, corsMisconfigProbe, cookieHygieneProbe, jsonExposureProbe, authSurfaceProbe];

/**
 * Run every remote probe against one base URL. Requests are cached per URL
 * so a shared landing page is fetched once no matter how many probes need it.
 */
export async function runRemoteProbes(base: string, timeoutMs = 12_000): Promise<RawHit[]> {
	const cache = new Map<string, Promise<HttpObservation>>();
	const get = (url: string): Promise<HttpObservation> => {
		let pending = cache.get(url);
		if (!pending) {
			pending = (async () => {
				const parsed = new URL(url);
				const allowlist = { hosts: [parsed.hostname], ports: [Number(parsed.port) || (parsed.protocol === "https:" ? 443 : 80)] };
				const response = await observeHttp(url, allowlist, timeoutMs);
				return { status: response.status, headers: response.headers ?? {}, body: response.body };
			})();
			cache.set(url, pending);
		}
		return pending;
	};
	const hits: RawHit[] = [];
	for (const probe of remoteProbes) {
		hits.push(...(await probe.run(base, get)));
	}
	return hits;
}
