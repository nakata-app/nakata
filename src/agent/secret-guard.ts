// Model-independent guard against credential leakage in OUTPUT. The model can
// read .env files, shell history, or config during a task and then echo a live
// API key / token into its visible answer or the persisted transcript. This
// redacts well-known secret SHAPES from output, regardless of which model is
// behind svelka.
//
// Scope is deliberately narrow: only formats specific enough that a match is
// almost certainly a real credential (provider key prefixes, AWS/Google/GitHub
// patterns, JWTs, PEM private-key blocks). Generic high-entropy strings are NOT
// matched, because a coding agent legitimately prints hashes, UUIDs, and base64
// blobs all the time; redacting those would corrupt normal output. Pairs with
// output-guard (system-prompt leaks) on the same output path.

export const SECRET_MARK = "[redacted: secret]";

// Each pattern targets a credential format with a distinctive, low-collision
// prefix/structure. Anchored on word boundaries where possible. PEM block is the
// only multiline matcher.
const SECRET_PATTERNS: RegExp[] = [
	// PEM private key blocks (RSA/EC/OPENSSH/PGP/...). Must come first; greedy-safe
	// with a lazy body.
	/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
	// OpenAI / Anthropic-style: sk-..., sk-ant-..., sk-proj-...
	// Metadata may concatenate a known prefix with a path/subject character;
	// a leading word boundary must not hide a complete credential shape.
	/sk-(?:ant-|proj-|live-)?[A-Za-z0-9_-]{20,}\b/g,
	// AWS access key id
	/\bAKIA[0-9A-Z]{16}\b/g,
	// Google API key
	/\bAIza[0-9A-Za-z_-]{35}\b/g,
	// Google OAuth access tokens (ya29.a0... and the newer ya29.-prefixed
	// shapes); CLI stderr from OAuth helpers echoes these on auth failures.
	/\bya29\.[A-Za-z0-9._-]{20,}\b/g,
	// GitHub tokens (ghp_, gho_, ghu_, ghs_, ghr_) and fine-grained (github_pat_)
	/\bgh[pousr]_[A-Za-z0-9]{36,}\b/g,
	/\bgithub_pat_[A-Za-z0-9_]{60,}\b/g,
	// Slack tokens
	/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
	// Stripe secret keys (live and test mode)
	/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}\b/g,
	// JSON Web Tokens (header.payload.signature, all base64url)
	/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
	// Explicit Bearer credentials in an auth-header style. HTTP auth schemes are
	// case-insensitive. Use a token-specific negative lookahead rather than \b so
	// base64 padding or a trailing token punctuation character is consumed instead
	// of leaving a suffix behind after redaction.
	/\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*(?![A-Za-z0-9._~+/-]|=)/gi,
];

export interface SecretResult {
	text: string;
	redacted: boolean;
}

/**
 * Replace any well-known credential format in `output` with SECRET_MARK. Pure.
 * Clean text passes through byte-identical. Safe to call per streamed segment:
 * every pattern is whitespace-free (except the PEM block, which is self-delimited),
 * so a segment cut on whitespace boundaries never splits a secret mid-token.
 */
export function redactSecrets(output: string): SecretResult {
	if (!output) return { text: output, redacted: false };
	let text = output;
	let redacted = false;
	for (const re of SECRET_PATTERNS) {
		text = text.replace(re, () => {
			redacted = true;
			return SECRET_MARK;
		});
	}
	return { text, redacted };
}
