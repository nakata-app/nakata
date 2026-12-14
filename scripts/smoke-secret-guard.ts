#!/usr/bin/env bun
// Unit smoke for redactSecrets (output credential guard, previously only
// exercised indirectly). Two failure modes matter: UNDER-redaction (a live
// credential the model echoed leaks into the answer/transcript) and
// OVER-redaction (a normal hash/UUID/base64 blob a coding agent legitimately
// prints gets mangled). Assert both: known secret shapes are redacted, benign
// high-entropy strings pass through byte-identical.

import { redactSecrets, SECRET_MARK } from "../src/agent/secret-guard.ts";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean) => {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
};
const redacts = (s: string) => redactSecrets(s).redacted && redactSecrets(s).text.includes(SECRET_MARK);
const passes = (s: string) => { const r = redactSecrets(s); return !r.redacted && r.text === s; };

// ── UNDER-redaction: real credential shapes MUST be redacted ────────────────
check("OpenAI sk- key redacted", redacts("key: sk-abcdefghijklmnopqrstuvwxyz012345"));
check("sk-ant- key redacted", redacts("sk-ant-api03-abcdefghijklmnopqrstuvwxyz01"));
check("AWS access key id redacted", redacts("AKIAIOSFODNN7EXAMPLE"));
// Real Google API key = "AIza" + exactly 35 chars.
check("Google API key redacted", redacts(`AIza${"A".repeat(35)}`));
check("GitHub ghp_ token redacted", redacts(`ghp_${"A".repeat(36)}`));
check("github_pat_ token redacted", redacts(`github_pat_${"A".repeat(60)}`));
check("Slack xoxb token redacted", redacts("xoxb-1234567890-abcdefghij"));
check("Stripe live key redacted", redacts(`sk_live_${"a".repeat(24)}`));
// Real JWT: eyJ + >=8 base64url, dot, >=8, dot, >=8.
check("JWT redacted", redacts("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N"));
check("Bearer credential redacted", redacts("Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345"));
{
	const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIabc123\nDEF456==\n-----END RSA PRIVATE KEY-----";
	check("PEM private key block redacted", redacts(pem));
	// The whole block collapses to one mark (no key bytes survive).
	check("PEM redaction leaves no key bytes", !redactSecrets(pem).text.includes("MIIabc123"));
}

// ── OVER-redaction: benign strings a coding agent prints MUST pass through ──
check("a UUID is not redacted", passes("id: 550e8400-e29b-41d4-a716-446655440000"));
check("a git sha is not redacted", passes("commit 9f2c1ab3de4567890abcdef1234567890abcdef1"));
check("a sha256 hash is not redacted", passes(`sha256: ${"a".repeat(64)}`));
check("a base64 blob is not redacted", passes(`data: ${Buffer.from("hello world hello world").toString("base64")}`));
check("plain prose is byte-identical", passes("The API key format starts with sk- followed by characters."));
check("a file path is not redacted", passes("/usr/local/bin/svelka-cli"));

// ── mechanics ────────────────────────────────────────────────────────────────
check("empty input passes through", passes(""));
{
	// Multiple secrets in one output: all redacted, benign text between kept.
	const mixed = "first sk-aaaaaaaaaaaaaaaaaaaaaaaa then keep-me then AKIAIOSFODNN7EXAMPLE";
	const r = redactSecrets(mixed);
	check("multiple secrets all redacted", r.redacted && !r.text.includes("sk-aaaa") && !r.text.includes("AKIA"));
	check("benign text between secrets is kept", r.text.includes("keep-me"));
}
{
	// Idempotence: re-redacting already-redacted text is a no-op.
	const once = redactSecrets("sk-abcdefghijklmnopqrstuvwxyz012345").text;
	check("redaction is idempotent", redactSecrets(once).text === once);
}

console.error(`\nsmoke-secret-guard: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
