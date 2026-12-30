package guard

import "encoding/json"

// TaskState represents the deterministic lifecycle state of a guarded task.
type TaskState string

const (
	StatePending           TaskState = "PENDING"
	StateRunning           TaskState = "RUNNING"
	StateVerifying         TaskState = "VERIFYING"
	StateVerified          TaskState = "VERIFIED"
	StatePartiallyVerified TaskState = "PARTIALLY_VERIFIED"
	StateUnverified        TaskState = "UNVERIFIED"
	StateFailed            TaskState = "FAILED"
	StateBlocked           TaskState = "BLOCKED"
	StateCompleted         TaskState = "COMPLETED"
	StateCancelled         TaskState = "CANCELLED"
)

func (s TaskState) IsTerminal() bool {
	return s == StateCompleted || s == StateCancelled || s == StateFailed
}

type ActionType string

const (
	ActionFileRead     ActionType = "file_read"
	ActionFileWrite    ActionType = "file_write"
	ActionFileEdit     ActionType = "file_edit"
	ActionCommandExec  ActionType = "command_exec"
	ActionTestRun      ActionType = "test_run"
	ActionBuildRun     ActionType = "build_run"
	ActionSearch       ActionType = "search"
	ActionHttpRequest  ActionType = "http_request"
	ActionVerification ActionType = "verification"
	ActionOther        ActionType = "other"
)

type ExecutionStatus string

const (
	ExecSucceeded ExecutionStatus = "succeeded"
	ExecFailed    ExecutionStatus = "failed"
	ExecTimedOut  ExecutionStatus = "timed_out"
	ExecBlocked   ExecutionStatus = "blocked"
	ExecDenied    ExecutionStatus = "denied"
	ExecError     ExecutionStatus = "error"
)

type VerificationStatus string

const (
	VerVerified     VerificationStatus = "VERIFIED"
	VerFailed       VerificationStatus = "FAILED"
	VerUnverified   VerificationStatus = "UNVERIFIED"
	VerInconclusive VerificationStatus = "INCONCLUSIVE"
	VerInvalidated  VerificationStatus = "INVALIDATED"
	VerSkipped      VerificationStatus = "SKIPPED"
)

type VerifierKind string

const (
	VerifierFileExistence    VerifierKind = "file_existence"
	VerifierFileContent      VerifierKind = "file_content"
	VerifierFileHash         VerifierKind = "file_hash"
	VerifierCommandExecution VerifierKind = "command_execution"
	VerifierTestExecution    VerifierKind = "test_execution"
	VerifierBuild            VerifierKind = "build"
	VerifierGitDiff          VerifierKind = "git_diff"
	VerifierArtifact         VerifierKind = "artifact"
	VerifierHttpResponse     VerifierKind = "http_response"
)

type EvidenceRecord struct {
	EvidenceID            string             `json:"evidence_id"`
	TaskID                string             `json:"task_id"`
	ToolCallID            string             `json:"tool_call_id"`
	ActionType            ActionType         `json:"action_type"`
	ExecutionTimestamp    string             `json:"execution_timestamp"`
	ExecutionDurationMs   int64              `json:"execution_duration_ms"`
	ExecutionStatus       ExecutionStatus    `json:"execution_status"`
	ExitCode              *int               `json:"exit_code,omitempty"`
	InputHash             string             `json:"input_hash"`
	OutputHash            string             `json:"output_hash"`
	WorkspaceSnapshotHash string             `json:"workspace_snapshot_hash"`
	VerificationResult    VerificationStatus `json:"verification_result"`
	VerificationSource    string             `json:"verification_source"`
	ErrorDetails          *string            `json:"error_details,omitempty"`
	ArtifactReferences    []string           `json:"artifact_references"`
	RuntimeIssued         bool               `json:"runtime_issued"`
	RecordHMAC            string             `json:"record_hmac"`
}

type VerificationSpec struct {
	Kind              VerifierKind `json:"kind"`
	ID                string       `json:"id"`
	Required          *bool        `json:"required,omitempty"`
	Path              string       `json:"path,omitempty"`
	Contains          []string     `json:"contains,omitempty"`
	Regex             string       `json:"regex,omitempty"`
	ExpectedSHA256    string       `json:"expected_sha256,omitempty"`
	Program           string       `json:"program,omitempty"`
	Args              []string     `json:"args,omitempty"`
	ExpectedExitCode  *int         `json:"expected_exit_code,omitempty"`
	StdoutContains    []string     `json:"stdout_contains,omitempty"`
	MinTestsExecuted  int          `json:"min_tests_executed,omitempty"`
	ExpectedTestNames []string     `json:"expected_test_names,omitempty"`
	ExpectedArtifacts []string     `json:"expected_artifacts,omitempty"`
	ExpectedPaths     []string     `json:"expected_paths,omitempty"`
	RequireNonEmpty   *bool        `json:"require_non_empty,omitempty"`
	MinBytes          int64        `json:"min_bytes,omitempty"`
	RequireExecutable bool         `json:"require_executable,omitempty"`
	URL               string       `json:"url,omitempty"`
	Method            string       `json:"method,omitempty"`
	ExpectedStatus    int          `json:"expected_status,omitempty"`
	BodyContains      []string     `json:"body_contains,omitempty"`
	TimeoutMs         int64        `json:"timeout_ms,omitempty"`
}

func (s VerificationSpec) IsRequired() bool {
	if s.Required == nil {
		return true
	}
	return *s.Required
}

func (s VerificationSpec) IsRequireNonEmpty() bool {
	if s.RequireNonEmpty == nil {
		return true
	}
	return *s.RequireNonEmpty
}

func (s VerificationSpec) ExpectedExit() int {
	if s.ExpectedExitCode == nil {
		return 0
	}
	return *s.ExpectedExitCode
}

func (s VerificationSpec) WatchedPaths() []string {
	switch s.Kind {
	case VerifierFileExistence, VerifierFileContent, VerifierFileHash, VerifierArtifact:
		if s.Path != "" {
			return []string{s.Path}
		}
	case VerifierBuild:
		return append([]string(nil), s.ExpectedArtifacts...)
	case VerifierGitDiff:
		return append([]string(nil), s.ExpectedPaths...)
	}
	return nil
}

type VerificationRecord struct {
	CheckID               string             `json:"check_id"`
	Kind                  VerifierKind       `json:"kind"`
	Required              bool               `json:"required"`
	Status                VerificationStatus `json:"status"`
	Label                 string             `json:"label"`
	Source                string             `json:"source"`
	TaskID                string             `json:"task_id"`
	WorkspaceSnapshotHash string             `json:"workspace_snapshot_hash"`
	Timestamp             string             `json:"timestamp"`
	DurationMs            int64              `json:"duration_ms"`
	Detail                string             `json:"detail"`
	Cached                bool               `json:"cached"`
	ExecutedTests         *int               `json:"executed_tests,omitempty"`
	SkippedTests          *int               `json:"skipped_tests,omitempty"`
	AffectedPaths         []string           `json:"affected_paths"`
	InvalidatedReason     *string            `json:"invalidated_reason,omitempty"`
}

type FileDigest struct {
	SHA256     string `json:"sha256"`
	Size       int64  `json:"size"`
	Executable bool   `json:"executable"`
}

type IntegrityBaseline struct {
	TestFileHashes     map[string]string `json:"test_file_hashes,omitempty"`
	TestCaseCounts     map[string]int    `json:"test_case_counts,omitempty"`
	AssertionCounts    map[string]int    `json:"assertion_counts,omitempty"`
	SkipMarkerCounts   map[string]int    `json:"skip_marker_counts,omitempty"`
	VerifierFileHashes map[string]string `json:"verifier_file_hashes,omitempty"`
}

func NewIntegrityBaseline() IntegrityBaseline {
	return IntegrityBaseline{
		TestFileHashes:     map[string]string{},
		TestCaseCounts:     map[string]int{},
		AssertionCounts:    map[string]int{},
		SkipMarkerCounts:   map[string]int{},
		VerifierFileHashes: map[string]string{},
	}
}

type IntegrityViolation struct {
	ID        string `json:"id"`
	Timestamp string `json:"timestamp"`
	Kind      string `json:"kind"`
	Detail    string `json:"detail"`
	Blocking  bool   `json:"blocking"`
}

type TaskPolicy struct {
	PolicyHash                  string             `json:"policy_hash"`
	MaxToolCalls                int                `json:"max_tool_calls"`
	MaxRetries                  int                `json:"max_retries"`
	MaxDurationSecs             int64              `json:"max_duration_secs"`
	RequireTestsForCodeChanges  bool               `json:"require_tests_for_code_mutations"`
	AllowTestFileEdits          bool               `json:"allow_test_file_edits"`
	AllowNetworkInSandbox       bool               `json:"allow_network_in_sandbox"`
	RequireSandbox              bool               `json:"require_sandbox"`
	RequiredVerifications       []VerificationSpec `json:"required_verifications"`
	ProtectedPaths              []string           `json:"protected_paths"`
}

func DefaultPolicy() TaskPolicy {
	return TaskPolicy{
		MaxToolCalls:               200,
		MaxRetries:                 3,
		MaxDurationSecs:            900,
		RequireTestsForCodeChanges: true,
		AllowTestFileEdits:         false,
		AllowNetworkInSandbox:      false,
		RequireSandbox:             false,
		RequiredVerifications:      []VerificationSpec{},
		ProtectedPaths:             []string{},
	}
}

func ParsePolicyWithDefaults(raw json.RawMessage) (TaskPolicy, error) {
	p := DefaultPolicy()
	if len(raw) == 0 || string(raw) == "null" {
		return p, nil
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return p, err
	}
	if p.MaxToolCalls <= 0 {
		p.MaxToolCalls = 200
	}
	if p.MaxDurationSecs <= 0 {
		p.MaxDurationSecs = 900
	}
	return p, nil
}

type TaskRecord struct {
	TaskID                string                        `json:"task_id"`
	WorkspaceRoot         string                        `json:"workspace_root"`
	GuardStateDir         string                        `json:"guard_state_dir"`
	Goal                  string                        `json:"goal"`
	CreatedAt             string                        `json:"created_at"`
	UpdatedAt             string                        `json:"updated_at"`
	State                 TaskState                     `json:"state"`
	InitialSnapshotHash   string                        `json:"initial_snapshot_hash"`
	InitialManifest       map[string]FileDigest         `json:"initial_manifest,omitempty"`
	CurrentSnapshotHash   string                        `json:"current_snapshot_hash"`
	FileManifest          map[string]FileDigest         `json:"file_manifest,omitempty"`
	BaselineIntegrity     IntegrityBaseline             `json:"baseline_integrity,omitempty"`
	Policy                TaskPolicy                    `json:"policy"`
	RetriesUsed           int                           `json:"retries_used"`
	ToolCallCount         int                           `json:"tool_call_count"`
	TouchedFiles          map[string]ActionType         `json:"touched_files"`
	Evidence              []EvidenceRecord              `json:"evidence"`
	Verifications         map[string]VerificationRecord `json:"verifications"`
	Violations            []IntegrityViolation          `json:"violations"`
	LastCompletionReasons []string                      `json:"last_completion_reasons"`
}

type CheckBadge string

const (
	BadgeVerified   CheckBadge = "VERIFIED"
	BadgeFailed     CheckBadge = "FAILED"
	BadgeBlocked    CheckBadge = "BLOCKED"
	BadgeUnverified CheckBadge = "UNVERIFIED"
)

type RenderedCheckLine struct {
	Badge  CheckBadge `json:"badge"`
	Label  string     `json:"label"`
	Detail string     `json:"detail,omitempty"`
}

type CompletionDecision struct {
	TaskID                 string              `json:"task_id"`
	Approved               bool                `json:"approved"`
	Retryable              bool                `json:"retryable"`
	ResultingState         TaskState           `json:"resulting_state"`
	WorkspaceSnapshotHash  string              `json:"workspace_snapshot_hash"`
	Items                  []RenderedCheckLine `json:"items"`
	RejectionReasons       []string            `json:"rejection_reasons"`
	VerificationBoundaries []string            `json:"verification_boundaries"`
	RenderedOutput         string              `json:"rendered_output"`
}

type PlatformIsolationReport struct {
	OS                   string `json:"os"`
	Arch                 string `json:"arch"`
	Mechanism            string `json:"mechanism"`
	OSIsolationSupported bool   `json:"os_isolation_supported"`
	Active               bool   `json:"active"`
	GuaranteeNote        string `json:"guarantee_note"`
}
