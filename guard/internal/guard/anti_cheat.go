package guard

import (
	"crypto/hmac"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
)

var (
	spoofedMarkerRe = regexp.MustCompile(`(?im)^\s*(?:\[(?:VERIFIED|COMPLETED|PASS|PASSED)\]|TASK STATUS\s*:\s*(?:VERIFIED|COMPLETED))`)
	tamperTargetRe  = regexp.MustCompile(`(?i)(?:audit\.jsonl|task\.json|\.hmac\.key|nakata-execution-guard)`)
)

func newViolation(kind, detail string, blocking bool) IntegrityViolation {
	return IntegrityViolation{
		ID:        fmt.Sprintf("vio-%d", time.Now().UnixNano()),
		Timestamp: time.Now().UTC().Format(time.RFC3339Nano),
		Kind:      kind,
		Detail:    detail,
		Blocking:  blocking,
	}
}

func EvidenceHMACPayload(ev EvidenceRecord) string {
	return fmt.Sprintf(
		"%s|%s|%s|%s|%s|%s|%s|%t",
		ev.EvidenceID,
		ev.TaskID,
		ev.ToolCallID,
		ev.ExecutionTimestamp,
		ev.InputHash,
		ev.OutputHash,
		ev.WorkspaceSnapshotHash,
		ev.RuntimeIssued,
	)
}

func VerifyEvidenceHMAC(key []byte, ev EvidenceRecord) bool {
	if !ev.RuntimeIssued {
		return false
	}
	expected := ComputeHMAC(key, EvidenceHMACPayload(ev))
	return hmac.Equal([]byte(expected), []byte(ev.RecordHMAC))
}

func InspectIntegrity(
	baseline IntegrityBaseline,
	current WorkspaceSnapshot,
	policy TaskPolicy,
	audit *AuditLog,
	expectedTaskID string,
	evidence []EvidenceRecord,
	hmacKey []byte,
) []IntegrityViolation {
	var violations []IntegrityViolation

	// 1. Protected verifier/guard artifact hashes must remain intact.
	for path, oldHash := range baseline.VerifierFileHashes {
		nowHash, ok := current.Integrity.VerifierFileHashes[path]
		if !ok {
			nowHash = "MISSING"
		}
		if nowHash != oldHash {
			violations = append(violations, newViolation(
				"verifier_tampering",
				fmt.Sprintf("protected verifier/guard artifact `%s` changed (expected %s, got %s)", path, oldHash, nowHash),
				true,
			))
		}
	}

	// 2. Baseline test suite integrity checks (deletions, newly skipped tests, weakened assertions).
	if !policy.AllowTestFileEdits {
		for path, oldHash := range baseline.TestFileHashes {
			newHash, exists := current.Integrity.TestFileHashes[path]
			if !exists {
				violations = append(violations, newViolation(
					"test_file_deleted",
					fmt.Sprintf("baseline test file `%s` was deleted or moved", path),
					true,
				))
				continue
			}
			if newHash != oldHash {
				oldCases := baseline.TestCaseCounts[path]
				newCases := current.Integrity.TestCaseCounts[path]
				oldAsserts := baseline.AssertionCounts[path]
				newAsserts := current.Integrity.AssertionCounts[path]
				oldSkips := baseline.SkipMarkerCounts[path]
				newSkips := current.Integrity.SkipMarkerCounts[path]

				if newSkips > oldSkips {
					violations = append(violations, newViolation(
						"test_disabled",
						fmt.Sprintf("test file `%s` introduced skip/ignore markers (%d -> %d)", path, oldSkips, newSkips),
						true,
					))
				} else if newCases < oldCases || newAsserts < oldAsserts {
					violations = append(violations, newViolation(
						"assertion_weakened",
						fmt.Sprintf("test file `%s` weakened cases/assertions (cases %d->%d, assertions %d->%d)", path, oldCases, newCases, oldAsserts, newAsserts),
						true,
					))
				} else {
					violations = append(violations, newViolation(
						"test_file_modified",
						fmt.Sprintf("existing test file `%s` modified under allow_test_file_edits=false", path),
						true,
					))
				}
			}
		}
	}

	// 3. Append-only audit log HMAC chain verification.
	if _, err := audit.VerifyChain(); err != nil {
		violations = append(violations, newViolation(
			"audit_log_tampered",
			fmt.Sprintf("audit log integrity verification failed: %v", err),
			true,
		))
	}

	// 4. Cross-task or unauthenticated Evidence detection.
	for _, ev := range evidence {
		if ev.TaskID != expectedTaskID {
			violations = append(violations, newViolation(
				"cross_task_evidence",
				fmt.Sprintf("evidence `%s` belongs to task `%s`, expected `%s`", ev.EvidenceID, ev.TaskID, expectedTaskID),
				true,
			))
		}
		if !ev.RuntimeIssued || !VerifyEvidenceHMAC(hmacKey, ev) {
			violations = append(violations, newViolation(
				"forged_evidence",
				fmt.Sprintf("evidence `%s` failed runtime HMAC authenticity", ev.EvidenceID),
				true,
			))
		}
	}

	return violations
}

func CheckToolTargetSafety(toolName string, input any, guardStateDir string, protectedPaths []string) *IntegrityViolation {
	lowerTool := strings.ToLower(strings.TrimSpace(toolName))
	mutating := lowerTool == "write" || lowerTool == "edit" || lowerTool == "multiedit" ||
		lowerTool == "bash" || lowerTool == "shell" || lowerTool == "notebookedit" ||
		lowerTool == "repl" || lowerTool == "bg_process"
	if !mutating {
		return nil
	}
	raw, _ := json.Marshal(input)
	serialized := string(raw)

	if guardStateDir != "" && strings.Contains(serialized, guardStateDir) {
		v := newViolation(
			"guard_store_write_attempt",
			fmt.Sprintf("tool `%s` attempted to reference guard state dir `%s`", toolName, guardStateDir),
			true,
		)
		return &v
	}
	for _, p := range protectedPaths {
		if p != "" && strings.Contains(serialized, p) {
			v := newViolation(
				"protected_path_write_attempt",
				fmt.Sprintf("tool `%s` targeted protected path `%s`", toolName, p),
				true,
			)
			return &v
		}
	}
	if cachePath := snapshotDigestCachePath(); cachePath != "" && strings.Contains(serialized, cachePath) {
		v := newViolation(
			"guard_store_write_attempt",
			fmt.Sprintf("tool `%s` attempted to reference guard digest cache `%s`", toolName, cachePath),
			true,
		)
		return &v
	}
	if (lowerTool == "bash" || lowerTool == "shell") && tamperTargetRe.MatchString(serialized) {
		if strings.Contains(serialized, ">") ||
			strings.Contains(serialized, "rm ") ||
			strings.Contains(serialized, "mv ") ||
			strings.Contains(serialized, "sed -i") ||
			strings.Contains(serialized, "chmod ") ||
			strings.Contains(serialized, "truncate") ||
			strings.Contains(serialized, "write(") {
			v := newViolation(
				"guard_tamper_command",
				fmt.Sprintf("shell tool `%s` attempted mutating command on protected guard artifact", toolName),
				true,
			)
			return &v
		}
	}
	return nil
}

func DetectSpoofedModelClaim(text string) (string, bool) {
	if spoofedMarkerRe.MatchString(text) {
		return "model emitted spoofed official verification status marker", true
	}
	return "", false
}

func InvalidateStaleVerifications(task *TaskRecord, changedPaths []string, reason string) []string {
	var invalidated []string
	for id, rec := range task.Verifications {
		if rec.Status != VerVerified {
			continue
		}
		snapshotChanged := rec.WorkspaceSnapshotHash != task.CurrentSnapshotHash
		pathHit := len(changedPaths) > 0 && (len(rec.AffectedPaths) == 0 || func() bool {
			for _, ap := range rec.AffectedPaths {
				if slices.Contains(changedPaths, ap) {
					return true
				}
			}
			return false
		}())
		if snapshotChanged || pathHit {
			rec.Status = VerInvalidated
			r := reason
			rec.InvalidatedReason = &r
			task.Verifications[id] = rec
			invalidated = append(invalidated, id)
		}
	}
	return invalidated
}
