// Svelka security-review orchestration: builds a brief that audits the PENDING
// CHANGES on the current branch for exploitable security vulnerabilities. No
// network, no model calls, pure and deterministic, like /ultracode and /workflow.
//
// By default it reviews the branch diff;
// an optional argument narrows the scope (a path or a focus). The brief hands the
// Director a fixed vulnerability taxonomy, a severity rubric, and review rules,
// and lets it dispatch Zeus workers (verifier to capture the diff, scout/reviewer
// to read the touched code) the same way the other orchestration commands do.
//
// Honesty is structural here: the rules forbid fabricating a finding, and "zero
// findings" is an explicit, valid verdict. A security review that invents issues
// to look thorough is worse than useless.

import { ZEUS_PROFILE_NAMES, type ZeusProfileName } from "./profiles.ts";

// ── Vulnerability taxonomy ────────────────────────────────────────────────────

/** One class of vulnerability the review must consider against the diff. */
export interface VulnerabilityClass {
	id: string;
	label: string;
	probe: string;
}

/** The fixed taxonomy the review walks the diff against. OWASP-grounded; each
 * class states what to look for so the audit is concrete, not vibes. Exported so
 * tests can assert every class reaches the brief. */
export const VULNERABILITY_CLASSES: VulnerabilityClass[] = [
	{
		id: "injection",
		label: "Injection",
		probe:
			"Untrusted input reaching an interpreter: SQL/NoSQL queries, shell commands, " +
			"eval, template engines, or dynamic imports built by string concatenation.",
	},
	{
		id: "authz",
		label: "Broken auth / access control",
		probe:
			"Missing or bypassable authentication and authorization checks, privilege " +
			"escalation, insecure direct object references, trusting client-supplied identity.",
	},
	{
		id: "secrets",
		label: "Hardcoded secrets",
		probe:
			"Credentials, API keys, tokens, or private keys committed in source, and " +
			"secrets written to logs, errors, or responses.",
	},
	{
		id: "path-traversal",
		label: "Path traversal",
		probe:
			"Unsanitised paths reaching the filesystem or a process: '../' sequences, " +
			"absolute paths, or user-controlled filenames passed to fs / spawn.",
	},
	{
		id: "ssrf",
		label: "Server-side request forgery",
		probe:
			"User-controlled URLs or hosts reaching a server-side fetch / request, with " +
			"no allowlist, letting an attacker pivot to internal services.",
	},
	{
		id: "deserialization",
		label: "Unsafe deserialization / code exec",
		probe:
			"Deserialising or evaluating attacker-controlled data: eval, Function(), " +
			"unsafe JSON revivers, or loading untrusted modules / config.",
	},
	{
		id: "crypto",
		label: "Weak or misused cryptography",
		probe:
			"MD5/SHA1 for passwords, ECB mode, hardcoded IV/salt, Math.random for tokens " +
			"or IDs, or rolling custom crypto instead of a vetted library.",
	},
	{
		id: "input-validation",
		label: "Missing input validation",
		probe:
			"External input used without bounds, type, or format checks: unvalidated " +
			"sizes, indexes, or structures that flow into sensitive operations.",
	},
	{
		id: "exposure",
		label: "Sensitive data exposure",
		probe:
			"PII, secrets, or internal detail leaking through responses, verbose error " +
			"messages, stack traces, or debug logging.",
	},
	{
		id: "dos",
		label: "Denial of service",
		probe:
			"Unbounded loops, allocations, or recursion on attacker-controlled input, and " +
			"catastrophic-backtracking (ReDoS) regular expressions.",
	},
];

// ── Severity rubric ───────────────────────────────────────────────────────────

/** Severity definitions the Director must apply uniformly. */
export const SEVERITY_RUBRIC = [
	"CRITICAL: remotely exploitable with no auth, or direct secret/credential exposure. Blocks the change.",
	"HIGH: exploitable by an authenticated or local attacker with real impact (data loss, privilege escalation).",
	"MEDIUM: exploitable only under specific conditions, or with limited impact; fix before release.",
	"LOW: defence-in-depth gap or hardening opportunity with no direct exploit path.",
] as const;

// ── Review rules ──────────────────────────────────────────────────────────────

/** Rules the Director must follow when auditing and reporting. */
export const REVIEW_RULES = [
	"Audit only the PENDING CHANGES (the diff on the current branch) and the code paths they touch. Unchanged code is context, not a finding.",
	"Report a finding only if it is concretely exploitable: name the attacker, the input they control, and the impact. No theoretical 'could be unsafe' without a path.",
	"Every finding cites file:line, its vulnerability class, a severity from the rubric, and a concrete remediation.",
	"Never fabricate a vulnerability to look thorough. Zero findings is a valid, honest verdict.",
	"Rank findings by severity, highest first. A single CRITICAL means the verdict is BLOCKED.",
	"Do not modify code. This is a review: the remediation is advice, not an edit.",
] as const;

// ── Brief builder ─────────────────────────────────────────────────────────────

/** The Zeus profiles this review leans on. Validated against the real registry so
 * a rename in profiles.ts surfaces here instead of silently producing a dead brief. */
const REVIEW_PROFILES: ZeusProfileName[] = ["verifier", "scout", "reviewer"];

function scopeLine(rawArgs: string): string {
	const scope = rawArgs.trim();
	return scope.length > 0
		? `Scope: ${scope} (limit the review to this path or focus, within the pending changes).`
		: "Scope: the pending changes on the current branch (the full diff against its merge base).";
}

/** Build the full security-review brief. Pure and deterministic: the same input
 * always produces the same output. */
export function buildSecurityReviewPrompt(rawArgs: string): string {
	// Belt-and-suspenders: the taxonomy must have unique ids, and the profiles it
	// leans on must be real Zeus profiles. Catch drift at build time.
	const seen = new Set<string>();
	for (const v of VULNERABILITY_CLASSES) {
		if (seen.has(v.id)) {
			throw new Error(`security-review: duplicate vulnerability id "${v.id}"`);
		}
		seen.add(v.id);
	}
	const known = new Set(ZEUS_PROFILE_NAMES);
	for (const p of REVIEW_PROFILES) {
		if (!known.has(p)) {
			throw new Error(`security-review: unknown Zeus profile "${p}"`);
		}
	}

	const lines: string[] = [
		"You are operating in security-review mode: an adversarial audit of pending code changes.",
		"Think like an attacker. Your job is to find exploitable vulnerabilities in the changes below, not to praise the code.",
		"",
		scopeLine(rawArgs),
		"",
		"## Phase 1: gather the changes",
		"",
		"Capture exactly what changed and what it touches. Run `git diff` (and `git diff --stat`) for the scope above, or dispatch a `verifier` Zeus worker to do it. List the changed files and the functions/handlers the diff modifies. A change you do not read is a change you cannot clear.",
		"",
		"## Phase 2: audit against the taxonomy",
		"",
		"For every changed hunk, consider each vulnerability class below. Dispatch `scout` / `reviewer` Zeus workers in parallel to read the touched code and its callers where the diff alone is not enough:",
		"",
		...VULNERABILITY_CLASSES.map(
			(v, i) => `${i + 1}. **${v.label}** (\`${v.id}\`): ${v.probe}`,
		),
		"",
		"Severity rubric, apply it uniformly:",
		"",
		...SEVERITY_RUBRIC.map((r) => `- ${r}`),
		"",
		"## Phase 3: report",
		"",
		"Follow these rules without exception:",
		"",
		...REVIEW_RULES.map((r, i) => `${i + 1}. ${r}`),
		"",
		"## Output format",
		"",
		"```",
		"SECURITY REVIEW: <scope>",
		"Verdict: CLEAN | FINDINGS (<n>) | BLOCKED (critical)",
		"",
		"Findings (highest severity first):",
		"1. [SEVERITY] <class>, <file:line>, <what an attacker does>. Fix: <remediation>",
		"2. ...",
		"",
		"Summary: <one paragraph; if CLEAN, say what you audited and why it is clean>",
		"```",
		"",
		"Begin Phase 1 now by capturing the diff for the scope above.",
	];

	return lines.join("\n");
}
