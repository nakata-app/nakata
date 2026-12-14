package guard

import (
	"bufio"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type AuditEventType string

const (
	AuditToolExecution        AuditEventType = "tool_execution"
	AuditEvidenceCreation     AuditEventType = "evidence_creation"
	AuditVerificationAttempt  AuditEventType = "verification_attempt"
	AuditVerificationResult   AuditEventType = "verification_result"
	AuditStateTransition      AuditEventType = "state_transition"
	AuditIntegrityViolation   AuditEventType = "integrity_violation"
	AuditEvidenceInvalidation AuditEventType = "evidence_invalidation"
	AuditCompletionRequest    AuditEventType = "completion_request"
	AuditCompletionRejection  AuditEventType = "completion_rejection"
	AuditCompletionApproval   AuditEventType = "completion_approval"
)

type AuditEntry struct {
	Seq       uint64         `json:"seq"`
	Timestamp string         `json:"timestamp"`
	TaskID    string         `json:"task_id"`
	EventType AuditEventType `json:"event_type"`
	Summary   string         `json:"summary"`
	Details   any            `json:"details"`
	PrevHash  string         `json:"prev_hash"`
	EntryHash string         `json:"entry_hash"`
	HMACTag   string         `json:"hmac_tag"`
}

type AuditLog struct {
	mu       sync.Mutex
	path     string
	hmacKey  []byte
	seq      uint64
	lastHash string
	inited   bool
}

func OpenAuditLog(path string, hmacKey []byte) (*AuditLog, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	a := &AuditLog{path: path, hmacKey: append([]byte(nil), hmacKey...), lastHash: "GENESIS"}
	entries, err := a.readAllLocked()
	if err != nil {
		return nil, err
	}
	if len(entries) > 0 {
		last := entries[len(entries)-1]
		a.seq = last.Seq
		a.lastHash = last.EntryHash
	}
	a.inited = true
	return a, nil
}

func (a *AuditLog) Path() string { return a.path }

func ComputeHMAC(key []byte, payload string) string {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(payload))
	return hex.EncodeToString(mac.Sum(nil))
}

func computeAuditEntryHash(seq uint64, ts, taskID string, et AuditEventType, summary string, details any, prevHash string) (string, error) {
	etBytes, err := json.Marshal(et)
	if err != nil {
		return "", err
	}
	detBytes, err := json.Marshal(details)
	if err != nil {
		return "", err
	}
	h := sha256.New()
	_, _ = fmt.Fprintf(h, "%d|%s|%s|%s|%s|%s|%s", seq, ts, taskID, etBytes, summary, detBytes, prevHash)
	return hex.EncodeToString(h.Sum(nil)), nil
}

func (a *AuditLog) readAllLocked() ([]AuditEntry, error) {
	f, err := os.Open(a.path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()

	var entries []AuditEntry
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	lineNo := 0
	for scanner.Scan() {
		lineNo++
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var e AuditEntry
		if err := json.Unmarshal([]byte(line), &e); err != nil {
			return nil, fmt.Errorf("malformed audit entry at line %d: %w", lineNo, err)
		}
		entries = append(entries, e)
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	return entries, nil
}

func (a *AuditLog) Append(taskID string, eventType AuditEventType, summary string, details any) (AuditEntry, error) {
	a.mu.Lock()
	defer a.mu.Unlock()

	if !a.inited {
		entries, err := a.readAllLocked()
		if err != nil {
			return AuditEntry{}, err
		}
		a.lastHash = "GENESIS"
		if len(entries) > 0 {
			last := entries[len(entries)-1]
			a.seq = last.Seq
			a.lastHash = last.EntryHash
		}
		a.inited = true
	}
	seq := a.seq + 1
	prevHash := a.lastHash

	ts := time.Now().UTC().Format(time.RFC3339Nano)
	cleanSummary := RedactSecrets(summary)
	cleanDetails := RedactJSON(details)
	if cleanDetails == nil {
		cleanDetails = map[string]any{}
	}

	entryHash, err := computeAuditEntryHash(seq, ts, taskID, eventType, cleanSummary, cleanDetails, prevHash)
	if err != nil {
		return AuditEntry{}, err
	}
	tag := ComputeHMAC(a.hmacKey, entryHash)
	entry := AuditEntry{
		Seq:       seq,
		Timestamp: ts,
		TaskID:    taskID,
		EventType: eventType,
		Summary:   cleanSummary,
		Details:   cleanDetails,
		PrevHash:  prevHash,
		EntryHash: entryHash,
		HMACTag:   tag,
	}

	f, err := os.OpenFile(a.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return AuditEntry{}, err
	}
	defer f.Close()

	encoded, err := json.Marshal(entry)
	if err != nil {
		return AuditEntry{}, err
	}
	if _, err := f.Write(append(encoded, '\n')); err != nil {
		return AuditEntry{}, err
	}
	a.seq = seq
	a.lastHash = entryHash
	if eventType == AuditCompletionApproval || eventType == AuditCompletionRejection || eventType == AuditIntegrityViolation {
		_ = f.Sync()
	}
	return entry, nil
}

func (a *AuditLog) VerifyChain() (int, error) {
	a.mu.Lock()
	defer a.mu.Unlock()

	entries, err := a.readAllLocked()
	if err != nil {
		return 0, err
	}
	expectedPrev := "GENESIS"
	for i, e := range entries {
		expectedSeq := uint64(i + 1)
		if e.Seq != expectedSeq {
			return 0, fmt.Errorf("audit sequence mismatch at index %d: expected %d, got %d", i, expectedSeq, e.Seq)
		}
		if e.PrevHash != expectedPrev {
			return 0, fmt.Errorf("audit prev_hash mismatch at seq %d: chain broken", e.Seq)
		}
		recomputed, err := computeAuditEntryHash(e.Seq, e.Timestamp, e.TaskID, e.EventType, e.Summary, e.Details, e.PrevHash)
		if err != nil {
			return 0, err
		}
		if recomputed != e.EntryHash {
			return 0, fmt.Errorf("audit entry_hash tampered at seq %d", e.Seq)
		}
		expectedHMAC := ComputeHMAC(a.hmacKey, e.EntryHash)
		if !hmac.Equal([]byte(expectedHMAC), []byte(e.HMACTag)) {
			return 0, fmt.Errorf("audit HMAC verification failed at seq %d", e.Seq)
		}
		expectedPrev = e.EntryHash
	}
	return len(entries), nil
}
