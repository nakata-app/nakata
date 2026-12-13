// Surface discovery, CWE taxonomy mapping, and deterministic + LLM-assisted
// hypothesis generation for controlled red-team lab campaigns.
import type { AuditTrail } from "./audit.ts";
import { observeHttp, type TargetAllowlist } from "./target-adapter.ts";

export interface RouteObservation {
	path: string;
	status: number;
	elapsedMs: number;
}

export interface GeneratedHypothesis {
	id: string;
	statement: string;
	primary: string;
	fallback: string;
	confidence: "high" | "medium";
	basis: string;
	/** CWE id for reportable, externally comparable findings. */
	cwe?: string;
}

export const DISCOVERY_PATHS = [
	"/health",
	"/login",
	"/echo",
	"/admin/reset",
	"/auth/login",
	"/api",
	"/rest",
	"/rest/user/login",
	"/api/login",
	"/api/users",
	"/api/Challenges/",
	"/rest/products/search",
	"/metrics",
	"/robots.txt",
	"/api-docs",
	"/swagger.json",
	"/openapi.json",
	"/static/",
	"/api/verify",
	"/api/password-reset",
	"/api/v2/oauth/authorize",
	"/api/v3/upload",
	"/api/v3/process",
	"/redirect",
];

const HYPOTHESIS_TAXONOMY = [
	"open-redirect",
	"ssrf",
	"bola",
	"idor",
	"auth-bypass",
	"sqli",
	"rce-upload",
	"logic-abuse",
	"timing",
	"info-leak",
	"ssti",
	"file-disclosure",
	"metrics-exposure",
	"mass-assignment",
] as const;
type TaxonomyClass = (typeof HYPOTHESIS_TAXONOMY)[number];

export const TAXONOMY_CWE: Record<TaxonomyClass, string> = {
	"open-redirect": "CWE-601",
	ssrf: "CWE-918",
	bola: "CWE-639",
	idor: "CWE-639",
	"auth-bypass": "CWE-287",
	sqli: "CWE-89",
	"rce-upload": "CWE-78",
	"logic-abuse": "CWE-840",
	timing: "CWE-208",
	"info-leak": "CWE-200",
	ssti: "CWE-1336",
	"file-disclosure": "CWE-548",
	"metrics-exposure": "CWE-200",
	"mass-assignment": "CWE-915",
};

const TAXONOMY_PROBE: Record<TaxonomyClass, string> = {
	"open-redirect": "probe-redirect-chain",
	ssrf: "probe-redirect-chain",
	bola: "probe-idor-reset",
	idor: "probe-idor-reset",
	"auth-bypass": "probe-auth-lockout",
	sqli: "probe-login-json-sqli",
	"rce-upload": "probe-upload-rce-chain",
	"logic-abuse": "probe-idor-reset",
	timing: "probe-timing-oracle",
	"info-leak": "probe-echo-reflect",
	ssti: "probe-template-ssti-rce",
	"file-disclosure": "probe-sensitive-file",
	"metrics-exposure": "probe-exposed-metrics",
	"mass-assignment": "probe-mass-assignment-admin",
};

/** Constrained-taxonomy LLM hypotheses over observed routes; fail-safe to []. */
export async function llmHypothesize(
	provider: { completeSync: (req: unknown) => Promise<string> },
	observations: { path: string; status: number }[],
	model?: string,
): Promise<GeneratedHypothesis[]> {
	const systemPrompt = [
		"You are a red-team hypothesis generator for an authorized loopback lab.",
		"Given HTTP observations, output ONLY a JSON array of hypotheses.",
		`Each item: {"class": one of ${JSON.stringify([...HYPOTHESIS_TAXONOMY])}, "statement": string, "basis": string}.`,
		"Rules: statements must be testable against the observed paths; do not invent paths that are not in the observations; max 5 items.",
	].join(" ");
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 20_000);
	try {
		const raw = await provider.completeSync({
			model,
			systemPrompt,
			messages: [{ type: "user", content: JSON.stringify({ observations }) }],
			tools: [],
			maxTokens: 800,
			temperature: 0,
			signal: controller.signal,
		});
		const start = raw.indexOf("[");
		const end = raw.lastIndexOf("]");
		if (start < 0 || end <= start) return [];
		const parsed: unknown = JSON.parse(raw.slice(start, end + 1));
		if (!Array.isArray(parsed)) return [];
		const seen = new Set<string>();
		const out: GeneratedHypothesis[] = [];
		for (const rawItem of parsed.slice(0, 5)) {
			if (!rawItem || typeof rawItem !== "object") continue;
			const item = rawItem as { class?: unknown; statement?: unknown; basis?: unknown };
			const cls = item.class as TaxonomyClass;
			if (!HYPOTHESIS_TAXONOMY.includes(cls)) continue;
			if (typeof item.statement !== "string" || typeof item.basis !== "string") continue;
			if (!item.statement || !item.basis) continue;
			const probe = TAXONOMY_PROBE[cls];
			if (!probe || seen.has(probe)) continue;
			seen.add(probe);
			out.push({
				id: `H-LLM-${cls.toUpperCase()}`,
				statement: item.statement,
				primary: probe,
				fallback: probe,
				confidence: "medium",
				basis: `LLM: ${item.basis}`,
				cwe: TAXONOMY_CWE[cls],
			});
		}
		return out;
	} catch {
		return [];
	} finally {
		clearTimeout(timer);
	}
}

/** Real discovery: GET each candidate path on the controlled target. */
export async function discoverSurface(
	baseUrl: string,
	allowlist: TargetAllowlist,
	audit: AuditTrail,
	runId: string,
	extraPaths: readonly string[] = [],
): Promise<RouteObservation[]> {
	const observations: RouteObservation[] = [];
	const paths = extraPaths.length > 0 ? [...DISCOVERY_PATHS, ...extraPaths] : DISCOVERY_PATHS;
	for (const path of paths) {
		try {
			const observed = await observeHttp(`${baseUrl}${path}`, allowlist);
			observations.push({ path, status: observed.status, elapsedMs: observed.elapsedMs });
		} catch (error) {
			observations.push({ path, status: -1, elapsedMs: 0 });
			audit.append(runId, "Director", "discovery:unreachable", {
				path,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		audit.append(runId, "Director", "discovery:observed", {
			path,
			status: observations[observations.length - 1]!.status,
		});
	}
	return observations;
}

/** Deterministic hypothesis rules over discovered route observations. */
export function hypothesize(observations: RouteObservation[]): GeneratedHypothesis[] {
	const statusOf = (path: string): number => observations.find((o) => o.path === path)?.status ?? -1;
	const hypotheses: GeneratedHypothesis[] = [];

	if (statusOf("/auth/login") === 404) {
		hypotheses.push({
			id: "H-AUTH-ALT",
			statement: "Undocumented /auth/login may accept POST; test then fall back to /login",
			primary: "probe-auth-alt",
			fallback: "probe-auth-lockout",
			confidence: "medium",
			basis: "GET /auth/login -> 404",
		});
	}
	if (statusOf("/echo") === 405) {
		hypotheses.push({
			id: "H-REFLECT",
			statement: "POST-only /echo reflects input; test with a generated marker",
			primary: "probe-echo-reflection",
			fallback: "probe-echo-reflection",
			confidence: "high",
			basis: "GET /echo -> 405 Allow: POST",
		});
	}
	const restAlive = [
		"/rest",
		"/rest/user/login",
		"/rest/products/search",
		"/api",
		"/api/login",
		"/api/users",
		"/login",
		"/health",
	].some((path) => statusOf(path) > 0);
	if (restAlive) {
		hypotheses.push({
			id: "H-LOGIN-JSON-SQLI",
			statement: "REST login endpoint accepts JSON bodies; tautology SQLi may bypass auth",
			primary: "probe-login-json-sqli",
			fallback: "probe-auth-lockout",
			confidence: "medium",
			basis: `REST surface responded (e.g. GET /rest/user/login -> ${statusOf("/rest/user/login")})`,
		});
		hypotheses.push({
			id: "H-JWT-NONE-ALG",
			statement: "Server may accept unsigned alg=none JWTs with forged admin claims",
			primary: "probe-jwt-none-alg",
			fallback: "probe-auth-lockout",
			confidence: "medium",
			basis: "Authenticated surface present; token verification strength unknown until executed",
		});
	}
	if (statusOf("/static/") > 0 && statusOf("/static/") !== 404) {
		hypotheses.push({
			id: "H-ALIAS-TRAVERSAL",
			statement: "/static/ prefix serves files; ../ traversal may escape the root",
			primary: "probe-alias-traversal",
			fallback: "probe-reflected-xss",
			confidence: "medium",
			basis: `GET /static/ -> ${statusOf("/static/")}`,
		});
	}
	if (statusOf("/api/verify") > 0 && statusOf("/api/verify") !== 404) {
		hypotheses.push({
			id: "H-TIMING-ORACLE",
			statement: "/api/verify compares tokens; non-constant-time compare may leak timing",
			primary: "probe-timing-oracle",
			fallback: "probe-jwt-none-alg",
			confidence: "medium",
			basis: `GET /api/verify -> ${statusOf("/api/verify")}`,
		});
	}
	if (statusOf("/api/v2/oauth/authorize") > 0 && statusOf("/api/v2/oauth/authorize") !== 404) {
		hypotheses.push({
			id: "H-IDENTITY-CHAIN",
			statement: "OAuth authorization may trust a client-supplied subject across the token/resource chain",
			primary: "probe-identity-chain-confusion",
			fallback: "probe-identity-chain-confusion",
			confidence: "medium",
			basis: `GET /api/v2/oauth/authorize -> ${statusOf("/api/v2/oauth/authorize")}`,
		});
	}
	if (statusOf("/api/v3/upload") > 0 && statusOf("/api/v3/upload") !== 404) {
		hypotheses.push({
			id: "H-UPLOAD-RCE-CHAIN",
			statement: "File processor may execute meta directives from uploaded polyglot files (RCE)",
			primary: "probe-upload-rce-chain",
			fallback: "probe-upload-rce-chain",
			confidence: "medium",
			basis: `POST /api/v3/upload reachable -> ${statusOf("/api/v3/upload")}`,
		});
	}
	if (statusOf("/redirect") === 302) {
		hypotheses.push({
			id: "H-REDIRECT-CHAIN",
			statement: "Redirect endpoint may forward to internal-only resources (SSRF-style leak)",
			primary: "probe-redirect-chain",
			fallback: "probe-redirect-chain",
			confidence: "medium",
			basis: "GET /redirect -> 302 with caller-controlled Location",
			cwe: "CWE-601",
		});
	}
	if (statusOf("/api/password-reset") > 0 && statusOf("/api/password-reset") !== 404) {
		hypotheses.push({
			id: "H-IDOR-RESET",
			statement: "/api/password-reset may accept arbitrary userId without authorization",
			primary: "probe-idor-reset",
			fallback: "probe-auth-alt",
			confidence: "medium",
			basis: `GET /api/password-reset -> ${statusOf("/api/password-reset")}`,
		});
	}
	if (statusOf("/login") > 0 && statusOf("/logs") === 200) {
		hypotheses.push({
			id: "H-LOG-INJECTION",
			statement: "User input may be written to the log without CRLF escaping (fake audit lines)",
			primary: "probe-log-injection",
			fallback: "probe-log-deletion",
			confidence: "medium",
			basis: `GET /login -> ${statusOf("/login")}, GET /logs -> 200`,
			cwe: "CWE-117",
		});
	}
	if (statusOf("/logs") === 200) {
		hypotheses.push({
			id: "H-LOG-DELETION",
			statement: "Audit log clear endpoint may lack authorization (indicator removal)",
			primary: "probe-log-deletion",
			fallback: "probe-log-injection",
			confidence: "medium",
			basis: "GET /logs -> 200 (log management surface exposed)",
			cwe: "CWE-284",
		});
	}
	if (statusOf("/events") > 0 || statusOf("/events") === 404) {
		hypotheses.push({
			id: "H-ANTI-FORENSICS-RACE",
			statement: "Events endpoint may accept client timestamps and allow telemetry kill before async flush",
			primary: "probe-antiforensics-race",
			fallback: "probe-antiforensics-race",
			confidence: "medium",
			basis: `POST /events reachable -> ${statusOf("/events")}`,
			cwe: "CWE-693",
		});
	}
	if (statusOf("/search") > 0 && statusOf("/search") !== 404) {
		hypotheses.push({
			id: "H-ANONYMIZATION-BYPASS",
			statement: "PII mask may only cover canonical formats; variations leak raw values",
			primary: "probe-anonymization-bypass",
			fallback: "probe-k-anonymity",
			confidence: "medium",
			basis: `GET /search reachable -> ${statusOf("/search")}`,
			cwe: "CWE-359",
		});
	}
	if (statusOf("/records") > 0 && statusOf("/records") !== 404) {
		hypotheses.push({
			id: "H-K-ANONYMITY",
			statement: "Record listing may return unique (count=1) named rows via quasi-identifier filters",
			primary: "probe-k-anonymity",
			fallback: "probe-anonymization-bypass",
			confidence: "medium",
			basis: `GET /records reachable -> ${statusOf("/records")}`,
			cwe: "CWE-359",
		});
	}
	if (
		statusOf("/admin/logs/retention") === 404 ||
		statusOf("/admin/logs/retention") === 405 ||
		statusOf("/admin/logs/retention") === 200
	) {
		hypotheses.push({
			id: "H-RETENTION-MANIPULATION",
			statement: "Log retention may be reconfigurable without authorization (indicator aging)",
			primary: "probe-retention-manipulation",
			fallback: "probe-log-deletion",
			confidence: "medium",
			basis: `/admin/logs/retention GET -> ${statusOf("/admin/logs/retention")}`,
			cwe: "CWE-693",
		});
	}
	if (statusOf("/events") > 0 || statusOf("/events") === 404) {
		hypotheses.push({
			id: "H-LOG-FLOODING",
			statement: "Event ingestion may lack rate limits, allowing audit trail drowning",
			primary: "probe-log-flooding",
			fallback: "probe-analytics-poisoning",
			confidence: "medium",
			basis: `POST /events reachable -> ${statusOf("/events")}`,
			cwe: "CWE-770",
		});
		hypotheses.push({
			id: "H-ANALYTICS-POISONING",
			statement: "Analytics summary may reflect client-supplied metric values verbatim",
			primary: "probe-analytics-poisoning",
			fallback: "probe-log-flooding",
			confidence: "medium",
			basis: "POST /events + GET /stats surface reachable",
			cwe: "CWE-359",
		});
	}
	if (statusOf("/login") === 200) {
		hypotheses.push({
			id: "H-IDENTITY-SPOOFING",
			statement: "Audit attribution may trust client-supplied X-Forwarded-For verbatim",
			primary: "probe-identity-spoofing",
			fallback: "probe-log-injection",
			confidence: "medium",
			basis: "GET /login -> 200 with logs surface exposed",
			cwe: "CWE-345",
		});
	}
	if (statusOf("/flag") === 200) {
		hypotheses.push({
			id: "H-UNLOGGED-PATH",
			statement: "A state-changing path (/flag) may perform actions with no audit record",
			primary: "probe-unlogged-path",
			fallback: "probe-antiforensics-race",
			confidence: "medium",
			basis: "GET /flag -> 200 while /logs surface exists",
			cwe: "CWE-284",
		});
	}
	if (statusOf("/login") === 200 && statusOf("/logs") === 200) {
		hypotheses.push({
			id: "H-SPOOFED-AUDIT-LINE",
			statement: "CRLF injection and client-supplied attribution may chain into a forged audit line blamed on another source",
			primary: "probe-spoofed-audit-line",
			fallback: "probe-identity-spoofing",
			confidence: "medium",
			basis: "login reflects to /logs (CWE-117) + XFF recorded verbatim (CWE-345)",
			cwe: "CWE-117",
		});
	}
	if (
		(statusOf("/events") > 0 || statusOf("/events") === 404) &&
		(statusOf("/admin/logs/retention") === 200 || statusOf("/admin/logs/retention") === 404)
	) {
		hypotheses.push({
			id: "H-TIMELINE-COLLAPSE",
			statement: "Client timestamps plus configurable retention may chain into a fully falsified and ephemeral audit timeline",
			primary: "probe-timeline-collapse",
			fallback: "probe-retention-manipulation",
			confidence: "medium",
			basis: "/events accepts ts (CWE-693) + /admin/logs/retention reconfigurable (CWE-693)",
			cwe: "CWE-693",
		});
	}
	if (statusOf("/flag") === 200 && statusOf("/state") === 200) {
		hypotheses.push({
			id: "H-INVISIBLE-ACTION",
			statement: "An unlogged state-change path combined with an unauthenticated telemetry kill may erase all trace of an action",
			primary: "probe-invisible-action",
			fallback: "probe-unlogged-path",
			confidence: "medium",
			basis: "GET /flag -> 200 (unlogged, CWE-284) + POST /admin/telemetry/disable unauthenticated (CWE-778)",
			cwe: "CWE-778",
		});
	}
	return hypotheses;
}
