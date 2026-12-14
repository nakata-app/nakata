package guard

import (
	"regexp"
	"strings"
)

type secretRule struct {
	re          *regexp.Regexp
	replacement string
}

var secretRules = []secretRule{
	{
		re:          regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----`),
		replacement: "[REDACTED_PRIVATE_KEY]",
	},
	{
		re:          regexp.MustCompile(`(?i)(authorization\s*:\s*(?:bearer|basic|token)\s+)[^\s\r\n]+`),
		replacement: "${1}[REDACTED_SECRET]",
	},
	{
		re:          regexp.MustCompile(`(?i)\b(api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|password|passwd)\b(\s*[:=]\s*)(?:'[^']{4,}'|"[^"]{4,}"|[^\s,;]{4,})`),
		replacement: "${1}${2}[REDACTED_SECRET]",
	},
	{
		re:          regexp.MustCompile(`\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[0-9A-Za-z-]{12,})\b`),
		replacement: "[REDACTED_TOKEN]",
	},
}

// RedactSecrets scrubs credentials, tokens, and private keys before logging or persistence.
func RedactSecrets(input string) string {
	out := input
	for _, r := range secretRules {
		out = r.re.ReplaceAllString(out, r.replacement)
	}
	return out
}

// RedactJSON scrubs secret-shaped values recursively inside structured JSON payloads.
func RedactJSON(v any) any {
	switch val := v.(type) {
	case string:
		return RedactSecrets(val)
	case []any:
		out := make([]any, len(val))
		for i, item := range val {
			out[i] = RedactJSON(item)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(val))
		for k, item := range val {
			lower := strings.ToLower(k)
			if strings.Contains(lower, "api_key") ||
				strings.Contains(lower, "secret") ||
				strings.Contains(lower, "password") ||
				lower == "authorization" ||
				lower == "token" ||
				lower == "access_token" {
				out[k] = "[REDACTED_SECRET]"
			} else {
				out[k] = RedactJSON(item)
			}
		}
		return out
	default:
		return v
	}
}
