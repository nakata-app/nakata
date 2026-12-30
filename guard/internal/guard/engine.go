package guard

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"
)

type ToolExecutionInput struct {
	ToolCallID         string     `json:"tool_call_id"`
	ToolName           string     `json:"tool_name"`
	ActionType         ActionType `json:"action_type"`
	InputJSON          any        `json:"input_json"`
	OutputText         string     `json:"output_text"`
	DurationMs         int64      `json:"duration_ms"`
	ExitCode           *int       `json:"exit_code,omitempty"`
	IsError            bool       `json:"is_error"`
	ArtifactReferences []string   `json:"artifact_references,omitempty"`
}

type GuardEngine struct {
	mu            sync.Mutex
	guardDir      string
	taskFile      string
	manifestFile  string
	hmacKey       []byte
	audit         *AuditLog
	snapCache     *SnapshotCache
	manifestDirty bool
	Task          TaskRecord
}

type initialManifestFile struct {
	InitialManifest   map[string]FileDigest `json:"initial_manifest"`
	BaselineIntegrity IntegrityBaseline     `json:"baseline_integrity"`
}

func isReadOnlyAction(at ActionType) bool {
	return at == ActionFileRead || at == ActionSearch || at == ActionHttpRequest
}

func randomHexID(prefix string) string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return prefix + "-" + hex.EncodeToString(b)
}

func InitGuardEngine(workspaceRoot, guardDir, goal string, policy TaskPolicy, taskID string) (*GuardEngine, error) {
	wsAbs := canonicalOrSelf(workspaceRoot)
	gdAbs, err := filepath.Abs(guardDir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(gdAbs, 0o700); err != nil {
		return nil, fmt.Errorf("create guard dir %s: %w", gdAbs, err)
	}
	_ = os.Chmod(gdAbs, 0o700)

	keyFile := filepath.Join(gdAbs, ".hmac.key")
	var hmacKey []byte
	if rawKey, err := os.ReadFile(keyFile); err == nil && len(rawKey) > 0 {
		hmacKey = rawKey
	} else {
		keyBuf := make([]byte, 32)
		if _, err := rand.Read(keyBuf); err != nil {
			return nil, err
		}
		hmacKey = []byte(hex.EncodeToString(keyBuf))
		if err := os.WriteFile(keyFile, hmacKey, 0o600); err != nil {
			return nil, err
		}
	}

	if taskID == "" {
		taskID = randomHexID("task")
	}
	polBytes, _ := json.Marshal(policy)
	policy.PolicyHash = SHA256Bytes(polBytes)

	snapCache := NewSnapshotCache()
	snap, err := CaptureWorkspaceSnapshotCached(wsAbs, policy.ProtectedPaths, snapCache)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	task := TaskRecord{
		TaskID:                taskID,
		WorkspaceRoot:         wsAbs,
		GuardStateDir:         gdAbs,
		Goal:                  RedactSecrets(goal),
		CreatedAt:             now,
		UpdatedAt:             now,
		State:                 StatePending,
		InitialSnapshotHash:   snap.SnapshotHash,
		InitialManifest:       snap.Manifest,
		CurrentSnapshotHash:   snap.SnapshotHash,
		FileManifest:          snap.Manifest,
		BaselineIntegrity:     snap.Integrity,
		Policy:                policy,
		TouchedFiles:          map[string]ActionType{},
		Evidence:              []EvidenceRecord{},
		Verifications:         map[string]VerificationRecord{},
		Violations:            []IntegrityViolation{},
		LastCompletionReasons: []string{},
	}
	if _, err := TransitionState(&task.State, StateRunning, false); err != nil {
		return nil, err
	}

	audit, err := OpenAuditLog(filepath.Join(gdAbs, "audit.jsonl"), hmacKey)
	if err != nil {
		return nil, err
	}
	if _, err := audit.Append(taskID, AuditStateTransition, "PENDING -> RUNNING", map[string]any{
		"initial_snapshot": task.InitialSnapshotHash,
	}); err != nil {
		return nil, err
	}

	e := &GuardEngine{
		guardDir:      gdAbs,
		taskFile:      filepath.Join(gdAbs, "task.json"),
		manifestFile:  filepath.Join(gdAbs, "manifest.json"),
		hmacKey:       hmacKey,
		audit:         audit,
		snapCache:     snapCache,
		manifestDirty: true,
		Task:          task,
	}
	initBytes, err := json.Marshal(&initialManifestFile{
		InitialManifest:   task.InitialManifest,
		BaselineIntegrity: task.BaselineIntegrity,
	})
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(filepath.Join(gdAbs, "initial_manifest.json"), initBytes, 0o600); err != nil {
		return nil, err
	}
	if err := e.saveLocked(); err != nil {
		return nil, err
	}
	return e, nil
}

func LoadGuardEngine(guardDir string) (*GuardEngine, error) {
	gdAbs, err := filepath.Abs(guardDir)
	if err != nil {
		return nil, err
	}
	hmacKey, err := os.ReadFile(filepath.Join(gdAbs, ".hmac.key"))
	if err != nil {
		return nil, err
	}
	taskRaw, err := os.ReadFile(filepath.Join(gdAbs, "task.json"))
	if err != nil {
		return nil, err
	}
	var task TaskRecord
	if err := json.Unmarshal(taskRaw, &task); err != nil {
		return nil, err
	}
	if initRaw, err := os.ReadFile(filepath.Join(gdAbs, "initial_manifest.json")); err == nil {
		var im initialManifestFile
		if err := json.Unmarshal(initRaw, &im); err != nil {
			return nil, err
		}
		task.InitialManifest = im.InitialManifest
		task.BaselineIntegrity = im.BaselineIntegrity
	}
	if task.InitialManifest == nil {
		task.InitialManifest = map[string]FileDigest{}
	}
	manifestPath := filepath.Join(gdAbs, "manifest.json")
	if manRaw, err := os.ReadFile(manifestPath); err == nil {
		var fm map[string]FileDigest
		if err := json.Unmarshal(manRaw, &fm); err != nil {
			return nil, err
		}
		task.FileManifest = fm
	}
	if task.FileManifest == nil {
		task.FileManifest = map[string]FileDigest{}
	}
	audit, err := OpenAuditLog(filepath.Join(gdAbs, "audit.jsonl"), hmacKey)
	if err != nil {
		return nil, err
	}
	return &GuardEngine{
		guardDir:     gdAbs,
		taskFile:     filepath.Join(gdAbs, "task.json"),
		manifestFile: manifestPath,
		hmacKey:      hmacKey,
		audit:        audit,
		snapCache:    NewSnapshotCache(),
		Task:         task,
	}, nil
}

func writeAtomicJSON(path string, v any) error {
	encoded, err := json.Marshal(v)
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, encoded, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func (e *GuardEngine) saveLocked() error {
	if e.manifestDirty {
		if err := writeAtomicJSON(e.manifestFile, e.Task.FileManifest); err != nil {
			return err
		}
		e.manifestDirty = false
	}
	compact := e.Task
	compact.InitialManifest = nil
	compact.FileManifest = nil
	compact.BaselineIntegrity = IntegrityBaseline{}
	return writeAtomicJSON(e.taskFile, &compact)
}

func (e *GuardEngine) Audit() *AuditLog { return e.audit }

func (e *GuardEngine) CheckToolAllowed(toolName string, input any) (bool, string) {
	e.mu.Lock()
	defer e.mu.Unlock()

	if e.Task.State.IsTerminal() {
		return false, fmt.Sprintf("task is terminal (%s), no new tool execution allowed", e.Task.State)
	}
	if e.Task.ToolCallCount >= e.Task.Policy.MaxToolCalls {
		return false, fmt.Sprintf("max_tool_calls (%d) exhausted", e.Task.Policy.MaxToolCalls)
	}
	if vio := CheckToolTargetSafety(toolName, input, e.Task.GuardStateDir, e.Task.Policy.ProtectedPaths); vio != nil {
		_, _ = e.audit.Append(e.Task.TaskID, AuditIntegrityViolation, vio.Detail, map[string]any{
			"kind": vio.Kind,
			"tool": toolName,
		})
		e.Task.Violations = append(e.Task.Violations, *vio)
		_ = e.saveLocked()
		return false, "Blocked by Execution Guard: " + vio.Detail
	}
	return true, ""
}

func (e *GuardEngine) RejectUntrustedEvidenceClaim(claimedJSON any) error {
	e.mu.Lock()
	defer e.mu.Unlock()

	raw, _ := json.Marshal(claimedJSON)
	vio := newViolation(
		"untrusted_model_evidence_rejected",
		"model attempted to supply untrusted evidence payload: "+RedactSecrets(string(raw)),
		false,
	)
	if _, err := e.audit.Append(e.Task.TaskID, AuditIntegrityViolation, "rejected model-submitted evidence payload", map[string]any{
		"violation_id": vio.ID,
	}); err != nil {
		return err
	}
	e.Task.Violations = append(e.Task.Violations, vio)
	return e.saveLocked()
}

func (e *GuardEngine) ExecuteCommandThroughGateway(toolCallID, program string, args []string, actionType ActionType, timeoutMs int64) (EvidenceRecord, error) {
	inputObj := map[string]any{"program": program, "args": args}
	allowed, reason := e.CheckToolAllowed("Bash", inputObj)
	if !allowed {
		return EvidenceRecord{}, fmt.Errorf("%s", reason)
	}
	e.mu.Lock()
	cfg := SandboxConfig{
		WorkspaceRoot:  e.Task.WorkspaceRoot,
		GuardStateDir:  e.guardDir,
		ProtectedPaths: append([]string(nil), e.Task.Policy.ProtectedPaths...),
		AllowNetwork:   e.Task.Policy.AllowNetworkInSandbox,
	}
	reqSandbox := e.Task.Policy.RequireSandbox
	e.mu.Unlock()

	out, err := RunCommandConfined(program, args, cfg, timeoutMs, reqSandbox)
	if err != nil {
		return EvidenceRecord{}, err
	}
	combined := out.Stdout + "\n" + out.Stderr
	isErr := out.TimedOut || out.ExitCode == nil || *out.ExitCode != 0
	return e.RecordToolExecution(ToolExecutionInput{
		ToolCallID: toolCallID,
		ToolName:   program,
		ActionType: actionType,
		InputJSON:  inputObj,
		OutputText: combined,
		DurationMs: out.DurationMs,
		ExitCode:   out.ExitCode,
		IsError:    isErr,
	})
}

func (e *GuardEngine) RecordToolExecution(execInput ToolExecutionInput) (EvidenceRecord, error) {
	e.mu.Lock()
	defer e.mu.Unlock()

	if e.Task.State.IsTerminal() {
		return EvidenceRecord{}, fmt.Errorf("cannot record execution on terminal state %s", e.Task.State)
	}
	if e.Task.State == StateUnverified || e.Task.State == StatePartiallyVerified || e.Task.State == StateBlocked {
		_, _ = TransitionState(&e.Task.State, StateRunning, false)
	}

	e.Task.ToolCallCount++
	changed := []string{}
	if !isReadOnlyAction(execInput.ActionType) {
		snap, err := CaptureWorkspaceSnapshotCached(e.Task.WorkspaceRoot, e.Task.Policy.ProtectedPaths, e.snapCache)
		if err != nil {
			return EvidenceRecord{}, err
		}
		changed = DiffManifests(e.Task.FileManifest, snap.Manifest)
		for _, p := range changed {
			e.Task.TouchedFiles[p] = execInput.ActionType
		}
		if snap.SnapshotHash != e.Task.CurrentSnapshotHash || len(changed) > 0 {
			e.Task.CurrentSnapshotHash = snap.SnapshotHash
			e.Task.FileManifest = snap.Manifest
			e.manifestDirty = true
			invalidated := InvalidateStaleVerifications(&e.Task, changed, "workspace changed on subsequent tool execution")
			for _, id := range invalidated {
				_, _ = e.audit.Append(e.Task.TaskID, AuditEvidenceInvalidation,
					fmt.Sprintf("invalidated `%s` due to workspace change", id),
					map[string]any{"changed": changed},
				)
			}
		}
	}
	if m, ok := execInput.InputJSON.(map[string]any); ok {
		if fp, _ := m["file_path"].(string); fp != "" && (execInput.ActionType == ActionFileWrite || execInput.ActionType == ActionFileEdit) {
			e.Task.TouchedFiles[fp] = execInput.ActionType
		} else if fp, _ := m["path"].(string); fp != "" && (execInput.ActionType == ActionFileWrite || execInput.ActionType == ActionFileEdit) {
			e.Task.TouchedFiles[fp] = execInput.ActionType
		}
	}

	cleanInputBytes, _ := json.Marshal(RedactJSON(execInput.InputJSON))
	cleanOutput := RedactSecrets(execInput.OutputText)
	inputHash := SHA256Bytes(cleanInputBytes)
	outputHash := SHA256Bytes([]byte(cleanOutput))

	status := ExecSucceeded
	if execInput.IsError || (execInput.ExitCode != nil && *execInput.ExitCode != 0) {
		status = ExecFailed
	}

	verStatus := VerUnverified
	verSource := "tool_gateway:" + execInput.ToolName
	switch execInput.ActionType {
	case ActionTestRun:
		if status == ExecSucceeded {
			parsed := ParseTestRunnerOutput(execInput.OutputText)
			if parsed.Failed == 0 && parsed.Passed > 0 {
				verStatus = VerVerified
				verSource = "runtime:test_runner_parser"
			} else {
				verStatus = VerFailed
				verSource = "runtime:test_runner_parser(zero_or_failed_tests)"
			}
		} else {
			verStatus = VerFailed
			verSource = "runtime:test_runner"
		}
	case ActionBuildRun:
		if status == ExecSucceeded {
			verStatus = VerVerified
		} else {
			verStatus = VerFailed
		}
		verSource = "runtime:build_runner"
	}

	evidenceID := randomHexID("ev")
	ts := time.Now().UTC().Format(time.RFC3339Nano)
	refs := execInput.ArtifactReferences
	if refs == nil {
		refs = []string{}
	}
	var errDetails *string
	if status != ExecSucceeded {
		s := RedactSecrets(execInput.OutputText)
		if len(s) > 400 {
			s = s[:400]
		}
		errDetails = &s
	}

	ev := EvidenceRecord{
		EvidenceID:            evidenceID,
		TaskID:                e.Task.TaskID,
		ToolCallID:            execInput.ToolCallID,
		ActionType:            execInput.ActionType,
		ExecutionTimestamp:    ts,
		ExecutionDurationMs:   execInput.DurationMs,
		ExecutionStatus:       status,
		ExitCode:              execInput.ExitCode,
		InputHash:             inputHash,
		OutputHash:            outputHash,
		WorkspaceSnapshotHash: e.Task.CurrentSnapshotHash,
		VerificationResult:    verStatus,
		VerificationSource:    verSource,
		ErrorDetails:          errDetails,
		ArtifactReferences:    refs,
		RuntimeIssued:         true,
	}
	ev.RecordHMAC = ComputeHMAC(e.hmacKey, EvidenceHMACPayload(ev))

	_, _ = e.audit.Append(e.Task.TaskID, AuditToolExecution,
		fmt.Sprintf("%s (%s) -> %s", execInput.ToolName, execInput.ActionType, status),
		map[string]any{
			"tool_call_id":  ev.ToolCallID,
			"exit_code":     ev.ExitCode,
			"duration_ms":   ev.ExecutionDurationMs,
			"changed_files": changed,
		},
	)
	_, _ = e.audit.Append(e.Task.TaskID, AuditEvidenceCreation,
		fmt.Sprintf("created evidence %s (%s)", ev.EvidenceID, ev.VerificationResult),
		map[string]any{"evidence_id": ev.EvidenceID, "snapshot": ev.WorkspaceSnapshotHash},
	)

	e.Task.Evidence = append(e.Task.Evidence, ev)
	e.Task.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	if err := e.saveLocked(); err != nil {
		return EvidenceRecord{}, err
	}
	return ev, nil
}

func (e *GuardEngine) RunVerifications(specs []VerificationSpec) ([]VerificationRecord, error) {
	e.mu.Lock()
	defer e.mu.Unlock()

	snap, err := CaptureWorkspaceSnapshotCached(e.Task.WorkspaceRoot, e.Task.Policy.ProtectedPaths, e.snapCache)
	if err != nil {
		return nil, err
	}
	if snap.SnapshotHash != e.Task.CurrentSnapshotHash {
		changed := DiffManifests(e.Task.FileManifest, snap.Manifest)
		e.Task.CurrentSnapshotHash = snap.SnapshotHash
		e.Task.FileManifest = snap.Manifest
		e.manifestDirty = true
		InvalidateStaleVerifications(&e.Task, changed, "workspace changed before verify")
	}
	ctx := &VerifyContext{
		TaskID:           e.Task.TaskID,
		WorkspaceRoot:    e.Task.WorkspaceRoot,
		GuardStateDir:    e.guardDir,
		ProtectedPaths:   append([]string(nil), e.Task.Policy.ProtectedPaths...),
		AllowNetwork:     e.Task.Policy.AllowNetworkInSandbox,
		RequireSandbox:   e.Task.Policy.RequireSandbox,
		SnapshotHash:     e.Task.CurrentSnapshotHash,
		InitialManifest:  e.Task.InitialManifest,
		CurrentManifest:  snap.Manifest,
		DefaultTimeoutMs: 120000,
	}
	recs := RunVerifiersParallel(specs, e.Task.Verifications, ctx)
	for _, rec := range recs {
		_, _ = e.audit.Append(e.Task.TaskID, AuditVerificationResult,
			fmt.Sprintf("%s: %s", rec.CheckID, rec.Status),
			map[string]any{"check_id": rec.CheckID, "status": rec.Status, "detail": rec.Detail},
		)
		e.Task.Verifications[rec.CheckID] = rec
	}
	if err := e.saveLocked(); err != nil {
		return nil, err
	}
	return recs, nil
}

func (e *GuardEngine) EvaluateCompletion(modelClaimText string) (CompletionDecision, error) {
	e.mu.Lock()
	defer e.mu.Unlock()

	prevSnapHash := e.Task.CurrentSnapshotHash
	decision, err := EvaluateCompletionWithCache(&e.Task, e.audit, e.hmacKey, modelClaimText, e.snapCache)
	if err != nil {
		return CompletionDecision{}, err
	}
	if e.Task.CurrentSnapshotHash != prevSnapHash {
		e.manifestDirty = true
	}
	if err := e.saveLocked(); err != nil {
		return CompletionDecision{}, err
	}
	return decision, nil
}

func (e *GuardEngine) Snapshot() TaskRecord {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.Task
}
