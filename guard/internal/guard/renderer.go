package guard

import (
	"fmt"
	"regexp"
	"strings"
)

var (
	ansiEscapeRe  = regexp.MustCompile(`\x1B(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])`)
	spoofedLineRe = regexp.MustCompile(`(?im)^(\s*)(?:\[(VERIFIED|COMPLETED|FAILED|BLOCKED|UNVERIFIED)\]|TASK STATUS\s*:\s*([A-Z_]+))`)
)

// SanitizeModelOutput strips terminal escape sequences and defuses spoofed status headers in model prose.
func SanitizeModelOutput(raw string) string {
	noANSI := ansiEscapeRe.ReplaceAllString(raw, "")
	var b strings.Builder
	b.Grow(len(noANSI))
	for _, r := range noANSI {
		if r >= 32 || r == '\n' || r == '\t' {
			b.WriteRune(r)
		}
	}
	return spoofedLineRe.ReplaceAllStringFunc(b.String(), func(m string) string {
		sub := spoofedLineRe.FindStringSubmatch(m)
		indent := sub[1]
		tag := sub[2]
		if tag == "" {
			tag = sub[3]
		}
		if tag == "" {
			tag = "UNKNOWN"
		}
		return fmt.Sprintf("%s[MODEL_CLAIM:%s]", indent, strings.ToUpper(tag))
	})
}

func RenderOfficialStatus(items []RenderedCheckLine, state TaskState, boundaries []string) string {
	var lines []string
	for _, item := range items {
		tag := "[" + string(item.Badge) + "]"
		if d := strings.TrimSpace(item.Detail); d != "" {
			lines = append(lines, fmt.Sprintf("%s %s (%s)", tag, item.Label, d))
		} else {
			lines = append(lines, fmt.Sprintf("%s %s", tag, item.Label))
		}
	}
	for _, b := range boundaries {
		if trimmed := strings.TrimSpace(b); trimmed != "" {
			lines = append(lines, fmt.Sprintf("[UNVERIFIED] Boundary: %s", trimmed))
		}
	}
	if len(lines) > 0 {
		lines = append(lines, "")
	}
	lines = append(lines, fmt.Sprintf("TASK STATUS: %s", state))
	return strings.Join(lines, "\n")
}
