/**
 * Risk classification for swarm writes: pure heuristic, no I/O.
 *
 * High-risk surfaces (auth, persistence, concurrency, recovery, sandboxing,
 * permissions, filesystem mutation, process execution, security boundaries)
 * earn a SECOND adversarial verifier behind the standard verification
 * barrier. Classification only ever ADDS scrutiny: unknown text is low
 * risk, and the standard single verifier still applies to every write.
 * Fail-open by design; this is triage, not a security boundary (the
 * permission engine and auditor patterns remain the enforcement points).
 */

const HIGH_RISK_PATTERNS: Array<{ signal: string; re: RegExp }> = [
	{ signal: "auth", re: /auth|login|logout|password|credential|oauth|jwt|user.?session/i },
	{ signal: "secrets", re: /secret|private.?key|\bssh\b|\.pem\b|\.key\b|secrets\.env|api.?token|refresh.?token|access.?token/i },
	{ signal: "permissions", re: /permission|allowlist|denylist|privilege|escalat|bypass/i },
	{ signal: "security", re: /vulnerab|exploit|adversar|injection|csrf|xss|sandbox/i },
	{ signal: "persistence", re: /migrat|database|schema.?change|persist/i },
	{ signal: "concurrency", re: /concurren|race.?condition|deadlock|thread.?safe|atomic/i },
	{ signal: "recovery", re: /recover|resume.?logic|backup.?restore|disaster/i },
	{ signal: "execution", re: /child.?process|\bspawn\b|shell.?exec|eval\(|command.?injection/i },
	{ signal: "filesystem", re: /filesystem|file.?system|\/\.ssh\/|rm +-rf|\bunlink\b/i },
];

/** True when a write task touches a high-risk surface and earns adversarial review. */
export function isHighRiskWrite(title: string, prompt: string, success: string): boolean {
	const text = `${title}\n${prompt}\n${success}`;
	if (!text.trim()) return false;
	return HIGH_RISK_PATTERNS.some(({ re }) => re.test(text));
}

/** Which risk signals fired, for inspector display and tests. */
export function highRiskSignals(title: string, prompt: string, success: string): string[] {
	const text = `${title}\n${prompt}\n${success}`;
	if (!text.trim()) return [];
	return HIGH_RISK_PATTERNS.filter(({ re }) => re.test(text)).map(({ signal }) => signal);
}
